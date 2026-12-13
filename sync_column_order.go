package main

import (
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf8"
)

func (s *syncRun) columnScope() row {
	return row{"expectedUser": s.cfg["userId"], "expectedWorkspace": s.cfg["workspaceId"]}
}

func (s *syncRun) verifyOrderScope(scope row) error {
	if first(scope["userId"]) == "" || scope["userId"] != s.cfg["userId"] ||
		first(scope["workspaceId"]) == "" || scope["workspaceId"] != s.cfg["workspaceId"] {
		return errors.New("云端分栏与当前账号或工作区不匹配，已保留本地顺序")
	}
	return nil
}

func (s *syncRun) validateOrder(order row) error {
	if err := s.verifyOrderScope(order); err != nil {
		return err
	}
	version := number(order["version"])
	columns := rows(order["columns"])
	if order["columns"] == nil || order["version"] == nil || math.Trunc(version) != version || version < 0 ||
		(version == 0) != (len(columns) == 0) {
		return errors.New("云端分栏版本无效")
	}
	seen := map[string]bool{}
	for _, c := range columns {
		id, name := rowID(c), strings.TrimSpace(first(c["name"]))
		_, err := time.Parse(time.RFC3339Nano, first(c["updatedAt"]))
		if !strings.HasPrefix(id, "todo-column-") || len(id) > 120 || seen[id] || name == "" ||
			utf8.RuneCountInString(name) > 32 || !columnColorPattern.MatchString(first(c["color"])) || err != nil {
			return errors.New("云端分栏内容无效")
		}
		seen[id] = true
	}
	return nil
}

// The regular head request discovers order changes even when the business
// cursor is unchanged. An older server leaves offline edits queued locally.
func (s *syncRun) syncColumnOrder(state, head, result row) error {
	pending := obj(state["pendingColumnOrder"])
	result["columnOrderPending"] = pending != nil
	if number(head["columnOrderProtocol"]) != 1 {
		return nil
	}
	if err := s.verifyOrderScope(obj(head["columnOrderScope"])); err != nil {
		return err
	}
	order := obj(head["columnOrder"])
	version := head["columnOrderVersion"]
	local := obj(state["columnOrder"])
	if version == nil || (order == nil && (local == nil || number(local["version"]) != number(version))) || (order != nil && number(order["version"]) != number(version)) {
		return errors.New("分栏同步缺少账号顺序")
	}
	if order != nil {
		if err := s.validateOrder(order); err != nil {
			return err
		}
	}
	if pending != nil {
		payload := s.columnScope()
		payload["edit"] = pending
		var err error
		order, err = s.cloud("sync.columnOrder", payload)
		if err != nil {
			return err
		}
		if err = s.validateOrder(order); err != nil {
			return err
		}
		if number(order["version"]) < 1 {
			return errors.New("云端尚未保存分栏顺序")
		}
		result["columnOrderUploaded"] = true
	}
	if order != nil && (pending != nil || state["columnOrder"] == nil || number(order["version"]) > number(obj(state["columnOrder"])["version"])) {
		applied, err := s.local("/api/action", row{"action": "cloud.applyColumnOrder", "order": order, "receipt": pick(pending, "writer sequence")})
		if err != nil {
			return err
		}
		result["columnOrderPending"] = applied["pendingColumnOrder"] != nil
	}
	result["columnOrderSupported"] = true
	return nil
}
