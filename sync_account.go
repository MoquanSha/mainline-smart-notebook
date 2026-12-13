package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type syncAccount struct{ dir string }

func openSyncAccount(dir string) (syncAccount, error) {
	a := syncAccount{dir}
	id := filepath.Base(dir)
	if len(id) != 24 || !strings.EqualFold(filepath.Clean(dir), filepath.Join(os.Getenv("MAINLINE_MULTI_USER_DATA_ROOT"), "profiles", id)) {
		return a, errors.New("同步账号目录无效")
	}
	return a, nil
}
func (a syncAccount) filename(s string) string { return filepath.Join(a.dir, s) }
func (a syncAccount) needsLogin() bool {
	_, e := os.Stat(a.filename("cloud-sync.reauth"))
	return e == nil
}
func (a syncAccount) revoke() error { return os.WriteFile(a.filename("cloud-sync.reauth"), nil, 0600) }
func (a syncAccount) scope(v row) ([]string, error) {
	uid, wid, device := textOf(v["userId"]), textOf(v["workspaceId"]), textOf(v["deviceId"])
	endpoint := strings.TrimRight(textOf(v["endpoint"]), "/")
	u, e := url.Parse(endpoint)
	if !validID(uid) || !validID(wid) || !validID(device) || uid != strings.TrimSpace(uid) || wid != strings.TrimSpace(wid) || sumText([]byte(uid + "\n" + wid))[:24] != filepath.Base(a.dir) || e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return nil, errors.New("凭据与本地账号或工作区不一致")
	}
	return []string{uid, wid, device, endpoint}, nil
}
func (a syncAccount) read() (row, error) {
	raw, e := os.ReadFile(a.filename("cloud-sync.json"))
	if os.IsNotExist(e) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	var cfg row
	if e = json.Unmarshal(raw, &cfg); e != nil {
		return nil, errors.New("同步配置无法读取")
	}
	expected, e := a.scope(cfg)
	if e != nil {
		return nil, e
	}
	b, e := base64.StdEncoding.DecodeString(textOf(cfg["encryptedToken"]))
	if e != nil {
		return nil, e
	}
	plain, e := transformSecret("unprotect", b)
	if e != nil {
		return nil, e
	}
	var saved struct {
		Scope []string
		Token string
	}
	if json.Unmarshal(plain, &saved) != nil || saved.Token == "" || !slices.Equal(expected, saved.Scope) {
		return nil, errors.New("已保存的凭据与当前账号不一致，请重新登录")
	}
	cfg["token"] = saved.Token
	return cfg, nil
}
func (a syncAccount) save(cfg row) error {
	scope, e := a.scope(cfg)
	if e != nil {
		return e
	}
	if textOf(cfg["token"]) == "" {
		return errors.New("缺少登录凭据")
	}
	cipher, e := transformSecret("protect", wire(row{"scope": scope, "token": cfg["token"]}))
	if e != nil {
		return e
	}
	v := copyRow(cfg)
	v["encryptedToken"] = base64.StdEncoding.EncodeToString(cipher)
	delete(v, "token")
	if e = os.MkdirAll(a.dir, 0700); e != nil {
		return e
	}
	tmp, e := os.CreateTemp(a.dir, "cloud-sync-*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	_, e = tmp.Write(wire(v))
	if e == nil {
		e = tmp.Sync()
	}
	ce := tmp.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	return os.Rename(tmp.Name(), a.filename("cloud-sync.json"))
}
func (a syncAccount) status() row {
	if a.needsLogin() {
		return row{"connected": false, "needsLogin": true}
	}
	cfg, e := a.read()
	if e != nil {
		a.revoke()
		return row{"connected": false, "needsLogin": true}
	}
	if cfg == nil {
		return row{"connected": false}
	}
	return row{"connected": true, "endpoint": cfg["endpoint"], "pairedAt": cfg["pairedAt"], "lastSyncAt": first(cfg["lastSyncAt"])}
}
func cloudRequest(client *http.Client, cfg row, action string, payload row) (row, error) {
	req, e := http.NewRequest("POST", textOf(cfg["endpoint"]), bytes.NewReader(wire(row{"action": action, "payload": payload})))
	if e != nil {
		return nil, e
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+textOf(cfg["token"]))
	resp, e := client.Do(req)
	if e != nil {
		return nil, syncError{"NETWORK", "无法连接同步服务，请检查网络"}
	}
	defer resp.Body.Close()
	var envelope row
	e = json.NewDecoder(resp.Body).Decode(&envelope)
	if e == nil && envelope["ok"] == nil && obj(envelope["result"]) != nil {
		envelope = obj(envelope["result"])
	}
	detail := obj(envelope["error"])
	if resp.StatusCode == 401 || detail["code"] == "UNAUTHORIZED" {
		return nil, syncError{"SESSION_REVOKED", "同步登录已失效，请重新连接账号"}
	}
	if e != nil || resp.StatusCode/100 != 2 || envelope["ok"] == false {
		return nil, syncError{first(detail["code"], fmt.Sprintf("HTTP_%d", resp.StatusCode)), first(detail["message"], "同步服务返回异常")}
	}
	result := obj(envelope["data"])
	if result == nil {
		return nil, errors.New("云端响应为空")
	}
	return result, nil
}
func privateHTTP(d time.Duration) *http.Client {
	return &http.Client{Timeout: d, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("同步地址不能重定向") }}
}
func runAccountSyncCommand(method string) error {
	var in struct {
		UserData, ServerURL string
		Pairing, Payload    row
		Action              string
	}
	if e := json.NewDecoder(os.Stdin).Decode(&in); e != nil {
		return e
	}
	a, e := openSyncAccount(in.UserData)
	if e != nil {
		return e
	}
	var value any
	switch method {
	case "status":
		value = a.status()
	case "disconnect":
		for _, f := range []string{"cloud-sync.json", "cloud-sync.reauth"} {
			if e = os.Remove(a.filename(f)); e != nil && !os.IsNotExist(e) {
				return e
			}
		}
		value = row{"connected": false}
	case "pair":
		cfg := row{}
		for _, k := range strings.Fields("userId workspaceId deviceId endpoint token pairedAt") {
			cfg[k] = in.Pairing[k]
		}
		cfg["pairedAt"] = first(cfg["pairedAt"], isoNow())
		cfg["taskScopeVersion"] = 1
		if e = a.save(cfg); e != nil {
			return e
		}
		if e = os.Remove(a.filename("cloud-sync.reauth")); e != nil && !os.IsNotExist(e) {
			return e
		}
		value = overlay(a.status(), row{"deviceId": cfg["deviceId"], "workspaceId": cfg["workspaceId"], "userId": cfg["userId"]})
	case "sync", "ticket", "bind":
		if a.needsLogin() {
			return syncError{"NEEDS_LOGIN", "同步登录已失效，请重新连接账号"}
		}
		cfg, err := a.read()
		if err != nil {
			return err
		}
		if cfg == nil {
			return syncError{"UNPAIRED", "电脑尚未完成微信扫码登录"}
		}
		client := privateHTTP(15 * time.Second)
		request := func(action string, payload row) (row, error) { return cloudRequest(client, cfg, action, payload) }
		if method == "sync" {
			u, err := url.Parse(in.ServerURL)
			if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" {
				return errors.New("本地服务地址无效")
			}
			s := syncRun{cfg: cfg, dir: a.dir, base: in.ServerURL, lease: os.Getenv("MAINLINE_VIEW_TOKEN"), client: privateHTTP(60 * time.Second), cloud: request}
			var update row
			value, update, e = s.run()
			if e == nil {
				e = a.save(overlay(cfg, update))
			}
		} else if method == "ticket" {
			var ticket row
			ticket, e = request("realtime.ticket", row{})
			if e == nil && ticket["available"] == true && ticket["workspaceId"] != cfg["workspaceId"] {
				e = errors.New("实时连接工作区不匹配")
			}
			value = overlay(ticket, row{"deviceId": cfg["deviceId"]})
		} else {
			value, e = request("realtime.bind", row{"uid": in.Payload["uid"]})
		}
		var se syncError
		if errors.As(e, &se) && se.code == "SESSION_REVOKED" {
			a.revoke()
		}
		if e != nil {
			return e
		}
	default:
		return errors.New("未知同步操作")
	}
	return json.NewEncoder(os.Stdout).Encode(value)
}
