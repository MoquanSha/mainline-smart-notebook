//go:build darwin && !js

package main

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc -Wno-deprecated-declarations
#cgo darwin LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>
#include "webview_darwin.h"
*/
import "C"

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

func init() {
	// Pin the initial OS thread (M0) so Cocoa/NSApplication always runs on macOS main thread.
	if len(os.Args) == 1 {
		runtime.LockOSThread()
	}
}

//go:embed desktop/bridge.js
var bridge string

type event struct {
	Event, URL, Error, Message, ProfileKey, Lease string
	ID, Generation                                int64
	Value                                         json.RawMessage
}

type client struct {
	cmd     *exec.Cmd
	input   io.WriteCloser
	lock    sync.Mutex
	pending map[int64]chan event
	seq     atomic.Int64
	done    chan struct{}
}

func (c *client) call(ctx context.Context, gen int64, method string, args json.RawMessage) (event, error) {
	id := c.seq.Add(1)
	ch := make(chan event, 1)
	c.lock.Lock()
	c.pending[id] = ch
	err := json.NewEncoder(c.input).Encode(map[string]any{"id": id, "generation": gen, "method": method, "args": args})
	c.lock.Unlock()
	defer func() { c.lock.Lock(); delete(c.pending, id); c.lock.Unlock() }()
	if err != nil {
		return event{}, err
	}
	select {
	case reply := <-ch:
		if reply.Error != "" {
			return reply, errors.New(reply.Error)
		}
		return reply, nil
	case <-ctx.Done():
		return event{}, ctx.Err()
	case <-c.done:
		return event{}, errors.New("桌面服务已关闭")
	}
}

func (c *client) read(r io.Reader, notify func(event)) {
	defer close(c.done)
	s := bufio.NewScanner(r)
	s.Buffer(make([]byte, 8192), 8<<20)
	for s.Scan() {
		var e event
		if json.Unmarshal(s.Bytes(), &e) != nil {
			continue
		}
		if e.Event != "" {
			notify(e)
			continue
		}
		c.lock.Lock()
		if ch := c.pending[e.ID]; ch != nil {
			ch <- e
		}
		c.lock.Unlock()
	}
}

func quoted(v any) string { b, _ := json.Marshal(v); return string(b) }

// Fixed-size buffer pool for loopback reverse proxy to minimize heap churn.
type proxyBufPool struct{ pool sync.Pool }

func (p *proxyBufPool) Get() []byte {
	if v := p.pool.Get(); v != nil {
		return *(v.(*[]byte))
	}
	b := make([]byte, 16*1024)
	return b
}

func (p *proxyBufPool) Put(b []byte) {
	if cap(b) == 16*1024 {
		b = b[:16*1024]
		p.pool.Put(&b)
	}
}

var (
	sharedProxyPool      = &proxyBufPool{}
	sharedProxyTransport = &http.Transport{
		Proxy:               nil,
		DisableCompression:  true,
		MaxIdleConns:        4,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     30 * time.Second,
	}
)

type page struct {
	origin, script string
	server         *http.Server
}

func openPage(root, data string, c *client, e event) (*page, error) {
	scope := "account"
	if e.Event == "notebook" {
		if b, err := hex.DecodeString(e.ProfileKey); err != nil || len(b) != 12 {
			return nil, errors.New("窗口缺少有效账号标识")
		}
		scope = e.ProfileKey
	}
	portFile := filepath.Join(data, "window-port-"+scope)
	port := "0"
	if raw, err := os.ReadFile(portFile); err == nil {
		trimmed := strings.TrimSpace(string(raw))
		n, err := strconv.Atoi(trimmed)
		if err != nil || n < 1024 || n > 65535 {
			return nil, errors.New("窗口端口记录无效")
		}
		port = trimmed
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	l, err := net.Listen("tcp4", "127.0.0.1:"+port)
	if err != nil && port != "0" {
		// Fall back to a fresh OS-assigned port if the saved port is occupied by another local process.
		l, err = net.Listen("tcp4", "127.0.0.1:0")
	}
	if err != nil {
		return nil, err
	}
	port = strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	if err = os.WriteFile(portFile, []byte(port), 0600); err != nil {
		l.Close()
		return nil, err
	}
	// Use literal 127.0.0.1 instead of <scope>.localhost so macOS WKWebView bypasses
	// system HTTP proxies (e.g., Clash/Mihomo) and IPv6 ::1 resolution traps.
	// Per-profile storage is already isolated via WKWebsiteDataStore UUID + per-profile port.
	addr := "127.0.0.1:" + port
	origin := "http://" + addr
	secret := make([]byte, 32)
	if _, err = rand.Read(secret); err != nil {
		l.Close()
		return nil, err
	}
	key := hex.EncodeToString(secret)
	account := e.Event == "account"
	var proxy *httputil.ReverseProxy
	if !account {
		target, err := url.Parse(e.URL)
		if err != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" || target.Port() == "" {
			l.Close()
			return nil, errors.New("本地服务地址无效")
		}
		proxy = httputil.NewSingleHostReverseProxy(target)
		proxy.BufferPool = sharedProxyPool
		proxy.Transport = sharedProxyTransport
	}
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != addr || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != origin) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			http.Error(w, "forbidden", 403)
			return
		}
		if r.URL.Path == "/__desktop" {
			w.Header().Set("Content-Type", "application/json")
			if r.Method != "POST" || r.Header.Get("X-Notebook-Window") != key {
				http.Error(w, "{}", 403)
				return
			}
			var req struct {
				Method string
				Args   json.RawMessage
			}
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req) != nil {
				http.Error(w, "{}", 400)
				return
			}
			result, err := c.call(r.Context(), e.Generation, req.Method, req.Args)
			if err != nil {
				w.WriteHeader(409)
				json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"value": result.Value})
			return
		}
		if account {
			files := map[string]string{"/": "account.html", "/account.css": "account.css", "/account.js": "account.js"}
			f, ok := files[r.URL.Path]
			if !ok {
				http.NotFound(w, r)
				return
			}
			http.ServeFile(w, r, filepath.Join(root, "electron", f))
			return
		}
		r.Header.Del("X-Mainline-Sync")
		r.Header.Set("X-Mainline-View", e.Lease)
		proxy.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second}
	go server.Serve(l)
	script := "(()=>{if(location.origin!==" + quoted(origin) + " || window.top!==window.self)return;const key=" + quoted(key) + ",account=" + quoted(account) + ";" + bridge + "})();"
	return &page{origin, script, server}, nil
}

var (
	dispatchMu  sync.Mutex
	dispatchSeq uint64
	dispatchMap = map[uint64]func(){}
)

//export goRunDispatched
func goRunDispatched(id C.uint64_t) {
	dispatchMu.Lock()
	fn := dispatchMap[uint64(id)]
	delete(dispatchMap, uint64(id))
	dispatchMu.Unlock()
	if fn != nil {
		fn()
	}
}

//export goOnMemoryTrim
func goOnMemoryTrim() {
	go debug.FreeOSMemory()
}

func dispatchMain(fn func()) {
	dispatchMu.Lock()
	dispatchSeq++
	id := dispatchSeq
	dispatchMap[id] = fn
	dispatchMu.Unlock()
	C.ml_webview_dispatch(C.uint64_t(id))
}

func message(s string) {
	if os.Getenv("MAINLINE_HEADLESS_SMOKE") != "" {
		fmt.Fprintln(os.Stderr, s)
		return
	}
	ct := C.CString("主线笔记")
	cm := C.CString(s)
	defer C.free(unsafe.Pointer(ct))
	defer C.free(unsafe.Pointer(cm))
	C.ml_show_error_alert(ct, cm)
}

func resolveBundleRoot(exeDir string) (string, error) {
	for _, candidate := range []string{
		exeDir,
		filepath.Clean(filepath.Join(exeDir, "..", "Resources")),
	} {
		if st, err := os.Stat(filepath.Join(candidate, "runtime", "app")); err == nil && st.IsDir() {
			return candidate, nil
		}
	}
	return "", errors.New("未找到主线笔记运行时目录 (runtime/app)")
}

func resolveNodeExecutable(bundleRoot, exeDir string) (string, error) {
	for _, candidate := range []string{
		os.Getenv("MAINLINE_NODE"),
		filepath.Join(bundleRoot, "node", "bin", "node"),
		filepath.Join(bundleRoot, ".toolchain", "node", "bin", "node"),
		filepath.Join(exeDir, ".toolchain", "node", "bin", "node"),
		"/opt/homebrew/bin/node",
		"/usr/local/bin/node",
	} {
		if candidate == "" {
			continue
		}
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate, nil
		}
	}
	if p, err := exec.LookPath("node"); err == nil {
		return p, nil
	}
	return "", errors.New("未找到 Node.js 运行时")
}

func resolveCodexExecutable(home string) string {
	if v := os.Getenv("CODEX_CLI_PATH"); v != "" {
		return v
	}
	for _, candidate := range []string{
		filepath.Join(home, ".local", "bin", "codex"),
		"/opt/homebrew/bin/codex",
		"/usr/local/bin/codex",
		"/Applications/Codex.app/Contents/Resources/codex",
	} {
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate
		}
	}
	if p, err := exec.LookPath("codex"); err == nil {
		return p
	}
	return ""
}

func resolveIconPath(bundleRoot string) string {
	for _, candidate := range []string{
		filepath.Join(bundleRoot, "AppIcon.icns"),
		filepath.Join(bundleRoot, "assets", "mainline-notes.png"),
	} {
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate
		}
	}
	return ""
}

func webviewLoad(script, targetURL string) {
	cs := C.CString(script)
	cu := C.CString(targetURL)
	defer C.free(unsafe.Pointer(cs))
	defer C.free(unsafe.Pointer(cu))
	C.ml_webview_load(cs, cu)
}

func webviewNavigate(targetURL string) {
	cu := C.CString(targetURL)
	defer C.free(unsafe.Pointer(cu))
	C.ml_webview_navigate(cu)
}

func webviewEval(js string) {
	cj := C.CString(js)
	defer C.free(unsafe.Pointer(cj))
	C.ml_webview_eval(cj)
}

func killWorkerGroup(pid int) {
	if pid <= 0 {
		return
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	deadline := time.Now().Add(800 * time.Millisecond)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(-pid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(40 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

func desktop() error {
	// Aggressive GC & soft memory cap for the Go UI host process.
	debug.SetGCPercent(50)
	debug.SetMemoryLimit(40 << 20)

	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	exeDir := filepath.Dir(exe)
	dir, err := resolveBundleRoot(exeDir)
	if err != nil {
		return err
	}
	root := filepath.Join(dir, "runtime", "app")

	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	appSupport := filepath.Join(home, "Library", "Application Support")
	data := os.Getenv("MAINLINE_GO_DATA")
	if data == "" {
		data = filepath.Join(appSupport, "mainline-smart-notebook-go")
	}
	data, err = filepath.Abs(data)
	if err != nil {
		return err
	}
	old := filepath.Join(appSupport, "mainline-smart-notebook-multi-user")
	if strings.EqualFold(data, old) || strings.HasPrefix(strings.ToLower(data), strings.ToLower(old)+string(os.PathSeparator)) {
		return errors.New("Go 版需要单独的数据目录")
	}
	if err = os.MkdirAll(data, 0700); err != nil {
		return err
	}
	instanceLock, err := acquireInstanceLock(data)
	if err != nil {
		return fmt.Errorf("此笔记目录已在另一个窗口中打开: %w", err)
	}
	defer func() {
		_ = syscall.Flock(int(instanceLock.Fd()), syscall.LOCK_UN)
		_ = instanceLock.Close()
	}()

	nodeBin, err := resolveNodeExecutable(dir, exeDir)
	if err != nil {
		return err
	}

	sum := sha256.Sum256([]byte(data))
	var storeUUID [16]byte
	copy(storeUUID[:], sum[:16])
	storeUUID[6] = (storeUUID[6] & 0x0f) | 0x50
	storeUUID[8] = (storeUUID[8] & 0x3f) | 0x80

	cTitle := C.CString("主线笔记 · 自跟随智能工作笔记本")
	cIcon := C.CString(resolveIconPath(dir))
	ok := C.ml_webview_create(cTitle, 1100, 712, (*C.uchar)(unsafe.Pointer(&storeUUID[0])), cIcon)
	C.free(unsafe.Pointer(cTitle))
	C.free(unsafe.Pointer(cIcon))
	if ok == 0 {
		return errors.New("无法创建 macOS WKWebView 桌面窗口")
	}
	defer C.ml_webview_destroy()

	// Compact V8 heap settings for the background worker process.
	cmd := exec.Command(
		nodeBin,
		"--max-old-space-size=96",
		"--max-semi-space-size=2",
		filepath.Join(dir, "desktop", "worker.cjs"),
	)
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	env := append(
		os.Environ(),
		"APPDATA="+appSupport,
		"MAINLINE_BASELINE="+root,
		"MAINLINE_HOST="+exe,
		"MAINLINE_RESOURCES="+filepath.Join(dir, "runtime"),
		"NODE_PATH="+filepath.Join(dir, "runtime", "node_modules"),
		"MAINLINE_MULTI_USER_DATA_ROOT="+data,
		"MAINLINE_TODO_RECOMMEND_MODEL=1",
		"MAINLINE_SERVER_NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=2",
		"PORT=",
	)
	if codexBin := resolveCodexExecutable(home); codexBin != "" {
		env = append(env, "CODEX_CLI_PATH="+codexBin)
	}
	cmd.Env = env

	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		return err
	}
	workerPid := cmd.Process.Pid
	defer killWorkerGroup(workerPid)

	c := &client{cmd: cmd, input: input, pending: map[int64]chan event{}, done: make(chan struct{})}
	var current *page
	var stopped atomic.Bool

	if smoke := os.Getenv("MAINLINE_HEADLESS_SMOKE"); smoke != "" {
		if ms, err := strconv.Atoi(smoke); err == nil && ms > 0 {
			go func() {
				time.Sleep(time.Duration(ms) * time.Millisecond)
				C.ml_webview_terminate()
			}()
		}
	}

	go func() {
		c.read(out, func(e event) {
			dispatchMain(func() {
				if stopped.Load() {
					return
				}
				switch e.Event {
				case "notebook", "account":
					if current != nil {
						current.server.Close()
					}
					p, err := openPage(root, data, c, e)
					if err != nil {
						message(err.Error())
						C.ml_webview_terminate()
						return
					}
					current = p
					if e.Event == "account" {
						C.ml_webview_set_size(920, 680, 760, 540)
					} else {
						C.ml_webview_set_size(1100, 712, 820, 540)
					}
					webviewLoad(p.script, p.origin)
				case "reload":
					if current != nil {
						webviewNavigate(current.origin)
					}
				case "remote":
					if current != nil {
						webviewEval("if(location.origin===" + quoted(current.origin) + ")dispatchEvent(new CustomEvent('notebook-remote',{detail:" + quoted(e.Value) + "}))")
					}
				case "error":
					message(e.Message)
					C.ml_webview_terminate()
				}
			})
		})
		if !stopped.Load() {
			dispatchMain(func() {
				if !stopped.Load() {
					C.ml_webview_terminate()
				}
			})
		}
	}()

	C.ml_webview_run()
	stopped.Store(true)
	if current != nil {
		current.server.Close()
	}
	_ = input.Close()
	select {
	case <-c.done:
	case <-time.After(2 * time.Second):
		_ = cmd.Process.Kill()
	}
	_ = cmd.Wait()
	return nil
}

func main() {
	var err error
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "note":
			err = runNote()
		case "watch":
			err = watchCommand()
		case "cloud":
			if len(os.Args) != 3 {
				os.Exit(2)
			}
			err = runAccountSyncCommand(os.Args[2])
			if err != nil {
				var typed syncError
				code := "SYNC_ERROR"
				if errors.As(err, &typed) {
					code = typed.code
				}
				json.NewEncoder(os.Stderr).Encode(row{"code": code, "message": err.Error()})
				os.Exit(1)
			}
		case "save":
			if len(os.Args) != 3 {
				os.Exit(2)
			}
			err = runSave(os.Args[2])
		case "qr":
			if len(os.Args) != 3 {
				os.Exit(2)
			}
			err = runQR(os.Args[2])
		case "protect", "unprotect":
			err = runSecret(os.Args[1])
		case "apikey":
			if len(os.Args) != 3 {
				os.Exit(2)
			}
			err = runAPIKey(os.Args[2])
		case "profile":
			if len(os.Args) != 3 {
				os.Exit(2)
			}
			err = runProfile(os.Args[2])
		default:
			err = errors.New("未知命令")
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if err = desktop(); err != nil {
		message(err.Error())
		os.Exit(1)
	}
}
