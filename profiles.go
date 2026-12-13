package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
)

// Server-issued user and workspace IDs own the notebook. A login identifier
// (WeChat, email, address, or display name) never selects a data directory.
type loginMethod string

const (
	wechat loginMethod = "wechat"
	email  loginMethod = "email"
)

func mergeMethods(previous, verified []loginMethod) []loginMethod {
	result := []loginMethod{}
	seen := map[loginMethod]bool{}
	for _, group := range [][]loginMethod{previous, verified} {
		for _, m := range group {
			if (m == wechat || m == email) && !seen[m] {
				result = append(result, m)
				seen[m] = true
			}
		}
	}
	if len(result) == 0 {
		return []loginMethod{wechat}
	}
	return result
}

type profile struct {
	LoginMethods []loginMethod `json:"loginMethods,omitempty"`

	Key       string `json:"profileKey"`
	User      string `json:"userId"`
	Workspace string `json:"workspaceId"`
	Name      string `json:"displayName"`
	Device    string `json:"deviceId"`
	Created   string `json:"createdAt"`
	Used      string `json:"lastUsedAt"`
}
type registry struct {
	Version  int       `json:"version"`
	Active   string    `json:"activeProfileKey"`
	Profiles []profile `json:"profiles"`
}

func validID(s string) bool {
	return s != "" && len(utf16.Encode([]rune(s))) <= 160 && strings.IndexFunc(s, func(r rune) bool { return r < 32 }) < 0
}
func short(s string, n int) string {
	units := utf16.Encode([]rune(strings.TrimSpace(s)))
	if len(units) > n {
		units = units[:n]
	}
	return string(utf16.Decode(units))
}
func (p *profile) normalize() bool {
	p.User = strings.TrimSpace(p.User)
	p.Workspace = strings.TrimSpace(p.Workspace)
	if !validID(p.User) || !validID(p.Workspace) {
		return false
	}
	sum := sha256.Sum256([]byte(p.User + "\n" + p.Workspace))
	p.Key = hex.EncodeToString(sum[:12])
	p.LoginMethods = mergeMethods(nil, p.LoginMethods)
	p.Name = short(strings.Map(func(r rune) rune {
		if r < 32 {
			return -1
		}
		return r
	}, p.Name), 60)
	if p.Name == "" {
		p.Name = "微信用户"
	}
	p.Device = short(p.Device, 160)
	return true
}
func profileOp(root, method string, raw []byte) (any, error) {
	if root == "" {
		return nil, errors.New("缺少账号目录")
	}
	dir := filepath.Join(root, "profiles")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	reg := registry{Version: 1, Profiles: []profile{}}
	path := filepath.Join(root, "profiles.json")
	data, err := os.ReadFile(path)
	if err == nil {
		if err = json.Unmarshal(data, &reg); err != nil {
			return nil, fmt.Errorf("账号清单损坏: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	seen := map[string]bool{}
	rows := []profile{}
	for _, p := range reg.Profiles {
		if p.normalize() && !seen[p.Key] {
			rows = append(rows, p)
			seen[p.Key] = true
		}
	}
	reg.Profiles = rows
	reg.Version = 1
	if !seen[reg.Active] {
		reg.Active = ""
	}
	write := func() error {
		f, err := os.CreateTemp(root, "profiles-*.tmp")
		if err != nil {
			return err
		}
		defer os.Remove(f.Name())
		enc := json.NewEncoder(f)
		enc.SetIndent("", "  ")
		err = enc.Encode(reg)
		if err == nil {
			err = f.Sync()
		}
		ce := f.Close()
		if err != nil {
			return err
		}
		if ce != nil {
			return ce
		}
		return os.Rename(f.Name(), path)
	}
	expanded := func(p profile) (map[string]any, error) {
		base := filepath.Join(dir, p.Key)
		rec := map[string]any{"profileKey": p.Key, "userId": p.User, "workspaceId": p.Workspace, "displayName": p.Name, "deviceId": p.Device, "createdAt": p.Created, "lastUsedAt": p.Used, "loginMethods": p.LoginMethods, "rootDir": base}
		for _, n := range []string{"data", "attachments", "queue", "backup"} {
			sub := filepath.Join(base, n)
			if err := os.MkdirAll(sub, 0700); err != nil {
				return nil, err
			}
			rec[n+"Dir"] = sub
		}
		return rec, nil
	}
	var key string
	_ = json.Unmarshal(raw, &key)
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	switch method {
	case "listProfiles":
		type entry struct {
			profile
			Active bool `json:"active"`
		}
		out := make([]entry, 0, len(rows))
		for _, p := range rows {
			out = append(out, entry{p, p.Key == reg.Active})
		}
		sort.SliceStable(out, func(i, j int) bool { return out[i].Used > out[j].Used })
		return out, nil
	case "clearActive":
		reg.Active = ""
		return nil, write()
	case "registerProfile":
		var p profile
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		name := p.Name
		if !p.normalize() {
			return nil, errors.New("用户或工作区标识无效")
		}
		p.Created = now
		p.Used = now
		for i, old := range rows {
			if old.Key == p.Key {
				p.LoginMethods = mergeMethods(old.LoginMethods, p.LoginMethods)
				if old.Created != "" {
					p.Created = old.Created
				}
				if name == "" {
					p.Name = old.Name
				}
				if p.Device == "" {
					p.Device = old.Device
				}
				reg.Profiles = append(rows[:i], rows[i+1:]...)
				break
			}
		}
		reg.Profiles = append(reg.Profiles, p)
		rec, err := expanded(p)
		if err != nil {
			return nil, err
		}
		return rec, write()
	case "getActive", "getProfile", "setActive":
		if method == "getActive" {
			key = reg.Active
		}
		for i, p := range rows {
			if p.Key == key {
				if method == "setActive" {
					p.Used = now
					reg.Profiles[i] = p
					reg.Active = key
				}
				rec, err := expanded(p)
				if err == nil && method == "setActive" {
					err = write()
				}
				return rec, err
			}
		}
		if method == "setActive" {
			return nil, errors.New("账号资料不存在")
		}
		return nil, nil
	}
	return nil, errors.New("未知账号操作")
}
func runProfile(method string) error {
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}
	v, err := profileOp(os.Getenv("MAINLINE_MULTI_USER_DATA_ROOT"), method, raw)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(v)
}
