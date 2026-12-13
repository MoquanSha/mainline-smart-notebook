package main

//go:generate go run github.com/akavel/rsrc@v0.10.2 -arch amd64 -ico assets/mainline-notes.ico -o icon_windows_amd64.syso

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
	webview "github.com/jchv/go-webview2"
	"golang.org/x/sys/windows"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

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
func killJob(pid int) (windows.Handle, error) {
	job, e := windows.CreateJobObject(nil, nil)
	if e != nil {
		return 0, e
	}
	var lim windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	lim.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, e = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&lim)), uint32(unsafe.Sizeof(lim)))
	if e == nil {
		var proc windows.Handle
		proc, e = windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
		if e == nil {
			e = windows.AssignProcessToJobObject(job, proc)
			windows.CloseHandle(proc)
		}
	}
	if e != nil {
		windows.CloseHandle(job)
		return 0, e
	}
	return job, nil
}
func quoted(v any) string { b, _ := json.Marshal(v); return string(b) }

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
		n, err := strconv.Atoi(string(raw))
		if err != nil || n < 1024 || n > 65535 {
			return nil, errors.New("窗口端口记录无效")
		}
		port = string(raw)
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	l, err := net.Listen("tcp4", "127.0.0.1:"+port)
	if err != nil {
		return nil, err
	}
	port = strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	if err = os.WriteFile(portFile, []byte(port), 0600); err != nil {
		l.Close()
		return nil, err
	}
	addr := scope + ".localhost:" + port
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
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go server.Serve(l)
	script := "(()=>{if(location.origin!==" + quoted(origin) + " || window.top!==window.self)return;const key=" + quoted(key) + ",account=" + quoted(account) + ";" + bridge + "})();"
	return &page{origin, script, server}, nil
}
func message(s string) {
	user := windows.NewLazySystemDLL("user32.dll")
	t, _ := windows.UTF16PtrFromString("主线笔记")
	m, _ := windows.UTF16PtrFromString(s)
	user.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 16)
}
func desktop() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	root := filepath.Join(dir, "runtime", "app")
	data := os.Getenv("MAINLINE_GO_DATA")
	if data == "" {
		data = filepath.Join(os.Getenv("APPDATA"), "mainline-smart-notebook-go")
	}
	// A development build must never share a writable store with Electron.
	data, err = filepath.Abs(data)
	if err != nil {
		return err
	}
	old := filepath.Join(os.Getenv("APPDATA"), "mainline-smart-notebook-multi-user")
	if strings.EqualFold(data, old) || strings.HasPrefix(strings.ToLower(data), strings.ToLower(old)+string(os.PathSeparator)) {
		return errors.New("Go 版需要单独的数据目录")
	}
	if err = os.MkdirAll(data, 0700); err != nil {
		return err
	}
	lockName, _ := windows.UTF16PtrFromString(fmt.Sprintf("Local\\Mainline-Go-%x", sha256.Sum256([]byte(strings.ToLower(data)))))
	lock, err := windows.CreateMutex(nil, false, lockName)
	if lock != 0 {
		defer windows.CloseHandle(lock)
	}
	if err != nil {
		return fmt.Errorf("此笔记目录已打开或无法锁定: %w", err)
	}
	view := webview.NewWithOptions(webview.WebViewOptions{DataPath: filepath.Join(data, "webview"), AutoFocus: true, WindowOptions: webview.WindowOptions{Title: "主线笔记 · 自跟随智能工作笔记本", Width: 1440, Height: 940, Center: true, IconId: 1}})
	if view == nil {
		return errors.New("无法创建 WebView2 桌面窗口")
	}
	defer view.Destroy()
	nodeBin := os.Getenv("MAINLINE_NODE")
	if nodeBin == "" {
		for _, candidate := range []string{
			filepath.Join(dir, "node", "node.exe"),
			filepath.Join(dir, ".toolchain", "node", "node.exe"),
		} {
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				nodeBin = candidate
				break
			}
		}
		if nodeBin == "" {
			if p, err := exec.LookPath("node.exe"); err == nil {
				nodeBin = p
			} else {
				nodeBin = "node.exe"
			}
		}
	}
	cmd := exec.Command(nodeBin, filepath.Join(dir, "desktop", "worker.cjs"))
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Env = append(os.Environ(), "MAINLINE_BASELINE="+root, "MAINLINE_HOST="+exe, "MAINLINE_RESOURCES="+filepath.Join(dir, "runtime"), "NODE_PATH="+filepath.Join(dir, "runtime", "node_modules"), "MAINLINE_MULTI_USER_DATA_ROOT="+data, "PORT=")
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
	job, err := killJob(cmd.Process.Pid)
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		return err
	}
	defer windows.CloseHandle(job)
	c := &client{cmd: cmd, input: input, pending: map[int64]chan event{}, done: make(chan struct{})}
	var current *page
	var stopped atomic.Bool
	go func() {
		c.read(out, func(e event) {
			view.Dispatch(func() {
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
						view.Terminate()
						return
					}
					current = p
					if e.Event == "account" {
						view.SetSize(760, 620, webview.HintMin)
						view.SetSize(920, 720, webview.HintNone)
					} else {
						view.SetSize(1024, 680, webview.HintMin)
						view.SetSize(1440, 940, webview.HintNone)
					}
					view.Init(p.script)
					view.Navigate(p.origin)
				case "reload":
					if current != nil {
						view.Navigate(current.origin)
					}
				case "remote":
					if current != nil {
						view.Eval("if(location.origin===" + quoted(current.origin) + ")dispatchEvent(new CustomEvent('notebook-remote',{detail:" + quoted(e.Value) + "}))")
					}
				case "error":
					message(e.Message)
					view.Terminate()
				}
			})
		})
		if !stopped.Load() {
			view.Dispatch(func() {
				if !stopped.Load() {
					view.Terminate()
				}
			})
		}
	}()
	view.Run()
	stopped.Store(true)
	if current != nil {
		current.server.Close()
	}
	input.Close()
	select {
	case <-c.done:
	case <-time.After(3 * time.Second):
		cmd.Process.Kill()
	}
	cmd.Wait()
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
