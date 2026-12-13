package main

import (
	"fmt"
	"strings"
)

func homeTarget(state row, action string, p row) (string, string) {
	switch {
	case strings.HasPrefix(action, "todayTodo."):
		return "dailyTasks", first(p["todoId"])
	case strings.HasPrefix(action, "journal."), strings.HasPrefix(action, "capture."):
		return "captures", first(p["entryId"], p["id"], p["captureId"])
	case strings.HasPrefix(action, "proposal."):
		return "proposals", first(p["id"])
	case strings.HasPrefix(action, "task."):
		return "tasks", first(p["taskId"], p["id"])
	case action == "trash.restore":
		if p["entityType"] == "today_todo" {
			return "dailyTasks", first(p["id"])
		}
		return "captures", first(p["id"])
	}
	return "", ""
}
func (n *noteChange) touch(r row) {
	if r != nil {
		r["version"] = max(1, number(r["version"])) + 1
		r["updatedAt"] = n.now
	}
}
func (n *noteChange) homePrepare() {
	p := obj(n.body["payload"])
	a := first(n.body["method"])
	field, id := homeTarget(n.state, a, p)
	target := byID(rows(n.state[field]))[id]
	result := row{}
	n.value = result
	fail := func(code, message string, status int) {
		result["error"] = row{"code": code, "message": message, "status": status}
	}
	if !validHomePayload(p) {
		fail("WORKSPACE_MISMATCH", "请求数据不属于当前工作区", 409)
		return
	}
	if v := p["baseVersion"]; v != nil && v != "" && target != nil && number(v) != max(1, number(target["version"])) {
		fail("CONFLICT", "内容已在另一端更新，请重新同步后再操作", 409)
		obj(result["error"])["latest"] = versioned(target)
		return
	}
	set := func(action string, body row) { result["change"] = overlay(body, row{"action": action}) }
	touch := func() {
		if target != nil {
			result["touch"] = row{"field": field, "ids": []string{id}}
		}
	}
	switch {
	case a == "hybrid.mergeCloudRead":
		if err := n.homeMerge(p); err != nil {
			fail("VALIDATION", err.Error(), 400)
		}
	case a == "todayTodo.setPin":
		if target != nil && (target["pinned"] == true) != (p["pinned"] == true) {
			set("todayTodo.togglePin", row{"todoId": id})
			touch()
		}
	case strings.HasPrefix(a, "todayTodo."):
		body := copyRow(p)
		if a == "todayTodo.commentAdd" {
			ids := []string{}
			for _, v := range rows(p["attachments"]) {
				if k := first(v["id"], v["attachmentId"]); k != "" {
					ids = append(ids, k)
				}
			}
			body["attachmentIds"] = ids
		}
		set(a, body)
		if a == "todayTodo.reorder" {
			result["touch"] = row{"field": "dailyTasks", "ids": stringsOf(p["orderedIds"])}
		} else if target != nil {
			touch()
		} else {
			result["initializeTodos"] = true
		}
	case a == "journal.create":
		intent := "note"
		if p["favorite"] == true {
			intent = "favorite"
		}
		set("capture.add", row{"id": p["id"], "content": p["content"], "source": first(p["source"], "manual"), "intent": intent})
	case a == "journal.toggleItem":
		set("capture.toggleChecklistItem", row{"captureId": id, "itemId": p["itemId"], "checked": p["done"]})
	case a == "journal.append":
		set("capture.annotationAdd", row{"captureId": id, "content": p["content"]})
	case a == "journal.restore":
		if target != nil {
			remove(target, "archivedAt", "hiddenAt", "trashedAt", "purgeAt")
			n.touch(target)
		}
	case a == "journal.delete":
		set("capture.delete", row{"captureId": id})
	case oneOf(a, "capture.hide", "capture.setFavorite", "capture.restoreHidden"):
		set(a, overlay(p, row{"captureId": first(p["id"], p["captureId"])}))
	case a == "trash.restore":
		set(a, row{"entityId": id, "entityType": p["entityType"]})
		touch()
	case a == "proposal.refreshCodexCandidates":
		set("codex.scanRecent", nil)
	case a == "proposal.applyAll":
		count := 0
		for _, r := range rows(n.state["proposals"]) {
			if r["status"] == "pending" && first(r["deletedAt"]) == "" {
				count++
			}
		}
		result["appliedCount"] = count
		set(a, nil)
	case oneOf(a, "proposal.apply", "proposal.reject", "proposal.defer"):
		set(a, row{"proposalId": id})
		touch()
	case a == "proposal.restore":
		if target != nil && first(target["deletedAt"]) == "" && target["status"] == "deferred" {
			target["status"] = "pending"
			n.touch(target)
		}
	case a == "proposal.delete":
		if target != nil {
			target["status"] = "rejected"
			target["deletedAt"] = n.now
			n.touch(target)
		}
	case a == "proposal.update":
		if target != nil {
			for _, k := range strings.Fields("title detail nextAction eventDate eventTime eventEndTime") {
				if v, ok := obj(p["patch"])[k]; ok {
					target[k] = v
				}
			}
			n.touch(target)
		}
	case a == "task.update":
		set(a, row{"taskId": p["id"], "patch": p["patch"]})
	case a == "task.completeStep":
		set("task.stepComplete", row{"taskId": p["taskId"], "stepId": p["stepId"]})
		touch()
	case a == "task.reanalyze":
		set(a, row{"taskId": p["id"]})
	case a == "task.archive":
		if target != nil {
			target["status"] = "archived"
			target["archivedAt"] = n.now
			if p["deletePermanently"] == true {
				target["deletedAt"] = n.now
			}
			n.touch(target)
		}
	case a == "device.requestSync":
	default:
		fail("VALIDATION", fmt.Sprintf("家庭服务器版暂不支持操作 %s", a), 400)
	}
}
func (n *noteChange) homeFinish() {
	touch := obj(n.body["touch"])
	index := byID(rows(n.state[first(touch["field"])]))
	for _, id := range stringsOf(touch["ids"]) {
		n.touch(index[id])
	}
	if n.body["initializeTodos"] == true {
		for _, t := range rows(n.state["dailyTasks"]) {
			if homeTodo(t) && number(t["version"]) == 0 {
				t["version"] = 1
			}
		}
	}
}
