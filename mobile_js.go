//go:build js && wasm

package main

import (
	"context"
	"encoding/json"
	"errors"
	"syscall/js"
	"time"
)

var errOffline = errors.New("安卓离线预览未接入在线服务")

func (*noteChange) provider() error                            { return errOffline }
func providerResult(context.Context, row, row) (string, error) { return "", errOffline }
func resolveProviderAPIKey() string                            { return "" }
func transformSecret(string, []byte) ([]byte, error)           { return nil, errOffline }

// Each invocation receives the snapshot read within the current IndexedDB
// transaction. Only a successful action produces a replacement snapshot.
func mobileAction(_ js.Value, args []js.Value) (result any) {
	defer func() {
		if recover() != nil {
			result = string(wire(row{"error": "笔记操作未完成，原记录已保留"}))
		}
	}()
	var state, body row
	var images []row
	if len(args) != 3 || json.Unmarshal([]byte(args[0].String()), &state) != nil ||
		json.Unmarshal([]byte(args[1].String()), &body) != nil || json.Unmarshal([]byte(args[2].String()), &images) != nil {
		return string(wire(row{"error": "无法读取本地笔记"}))
	}
	t := time.Now()
	n := noteChange{state: state, body: body, extra: row{"cloudMode": true}, now: isoNow(),
		today: t.Format("2006-01-02"), tomorrow: t.AddDate(0, 0, 1).Format("2006-01-02"), refresh: true}
	n.resolveImages = func(ids []string) ([]row, error) {
		resolved := []row{}
		available := byID(images)
		if len(ids) > 6 {
			return nil, errors.New("每条笔记最多添加 6 张图片")
		}
		for _, id := range ids {
			if !attachmentID.MatchString(id) || available[id] == nil {
				return nil, errors.New("请重新选择图片")
			}
			resolved = append(resolved, available[id])
		}
		return resolved, nil
	}
	var err error
	switch first(body["action"]) {
	case "mobile.open":
		if n.state == nil {
			n.state = row{"meta": row{"createdAt": n.now}, "settings": row{"aiMode": "rules", "autoScanCodexHistory": false, "autoUpdateEnabled": false}}
		}
		n.normalize()
		n.rollover(n.today)
		n.dayAt(n.today)
		obj(n.state["meta"])["lastOpenedDate"] = n.today
	case "mobile.organize":
		err = n.organize(stringsOf(body["ids"]))
	case "cloud.merge", "codex.scanRecent", "settings.update":
		err = errOffline
	default:
		err = n.desktopAction(body)
	}
	if err != nil {
		return string(wire(row{"error": err.Error()}))
	}
	return string(wire(row{"state": n.state}))
}

func main() {
	js.Global().Set("mainlineNoteAction", js.FuncOf(mobileAction))
	select {}
}
