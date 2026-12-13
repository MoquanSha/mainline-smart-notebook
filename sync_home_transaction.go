package main

import (
	"strings"
)

func homeIsRead(action string) bool {
	return oneOf(action, "bootstrap", "todayTodo.list", "todayTodo.completedByDate", "journal.overview", "journal.listArchive", "trash.list", "proposal.list", "task.list", "source.list", "device.status")
}
func (n *noteChange) homeResponse(a string, p row) row {
	switch {
	case a == "hybrid.mergeCloudRead":
		return row{"merged": true, "sourceAction": p["sourceAction"], "mergedAt": first(obj(n.state["meta"])["lastCloudWarmAt"], n.now)}
	case strings.HasPrefix(a, "todayTodo."):
		return n.homeRead("todayTodo.list", row{"historyDays": 14})
	case oneOf(a, "journal.create", "journal.toggleItem", "journal.append"):
		id := first(p["entryId"])
		if a == "journal.create" {
			at := ""
			for _, c := range rows(n.state["captures"]) {
				if c["content"] == p["content"] && first(c["occurredAt"]) > at {
					at = first(c["occurredAt"])
					id = rowID(c)
				}
			}
		}
		sources := rows(n.homeRead("source.list", row{"sourceIds": []string{id}})["sources"])
		if len(sources) > 0 {
			return sources[0]
		}
	case a == "trash.restore":
		return n.homeRead("trash.list", nil)
	case strings.HasPrefix(a, "proposal."):
		r := n.homeRead("proposal.list", nil)
		if a == "proposal.applyAll" {
			r["applied"] = number(p["__appliedCount"])
		}
		return r
	case strings.HasPrefix(a, "task."):
		return n.homeRead("task.list", nil)
	case strings.HasPrefix(a, "journal."), strings.HasPrefix(a, "capture."):
		return n.homeRead("journal.overview", row{"historyDays": 14})
	case a == "device.requestSync":
		return row{"requestedAt": n.now}
	}
	return row{}
}
func (n *noteChange) homeOperation(op row, batch bool) (row, row) {
	p := obj(op["payload"])
	if p == nil {
		p = row{}
	}
	a := first(op["action"])
	id := truncate(first(op["requestId"], p["requestId"]), 180)
	receipt := row{"requestId": id, "action": a, "ok": false}
	fail := func(code, msg string, status int) (row, row) {
		receipt["error"] = row{"code": code, "message": msg, "status": status}
		return receipt, nil
	}
	if a == "" || homeIsRead(a) {
		return fail("VALIDATION", "批量同步只接受数据修改操作", 400)
	}
	if !validHomePayload(p) {
		return fail("WORKSPACE_MISMATCH", "请求数据不属于当前工作区", 409)
	}
	meta := obj(n.state["meta"])
	history := rows(meta["homeSyncReceipts"])
	digest := sumText(wire(row{"action": a, "payload": p}))
	if prev := byID(history)[id]; id != "" && prev != nil {
		if prev["action"] != a || (first(prev["digest"]) != "" && prev["digest"] != digest) {
			return fail("CONFLICT", "这个补传编号已用于另一项修改", 409)
		}
		receipt["ok"], receipt["duplicate"], receipt["appliedAt"] = true, true, prev["appliedAt"]
		if batch {
			return receipt, nil
		}
		return receipt, n.homeResponse(a, p)
	}
	draft := *n
	draft.extra = copyRow(n.extra)
	if batch {
		draft.state = cloneRow(n.state)
	}
	draft.body = row{"method": a, "payload": p}
	draft.homePrepare()
	prepared := obj(draft.value)
	if e := obj(prepared["error"]); e != nil {
		receipt["error"] = e
		return receipt, nil
	}
	if change := obj(prepared["change"]); change != nil {
		if e := draft.desktopAction(change); e != nil {
			return fail("SERVER_ERROR", e.Error(), 500)
		}
	}
	draft.body = prepared
	draft.homeFinish()
	if v, ok := prepared["appliedCount"]; ok {
		p = overlay(p, row{"__appliedCount": v})
	}
	stamp := isoNow()
	meta = obj(draft.state["meta"])
	meta["lastHomeSyncAt"] = stamp
	if id != "" {
		meta["homeSyncReceipts"] = tail(append(history, row{"id": id, "action": a, "digest": digest, "appliedAt": stamp}), 800)
	}
	n.state = draft.state
	receipt["ok"], receipt["duplicate"], receipt["appliedAt"] = true, false, stamp
	if batch {
		return receipt, nil
	}
	return receipt, n.homeResponse(a, p)
}
func (n *noteChange) homeTransaction() {
	batch := n.body["batch"] == true
	ops := rows(n.body["operations"])
	results := []row{}
	applied := 0
	if len(ops) == 0 || len(ops) > 50 {
		n.value = row{"error": row{"message": "批量同步需要 1 至 50 条操作", "code": "VALIDATION", "status": 400}}
		return
	}
	for _, op := range ops {
		receipt, data := n.homeOperation(op, batch)
		if !batch {
			if err := obj(receipt["error"]); err != nil {
				n.value = row{"error": err}
				return
			}
			data["syncReceipt"] = pick(receipt, "requestId duplicate appliedAt")
			n.value = row{"data": data}
			return
		}
		if receipt["ok"] == true {
			applied++
		} else {
			delete(obj(receipt["error"]), "status")
		}
		results = append(results, receipt)
	}
	data := n.homeRead("todayTodo.list", row{"historyDays": 14})
	data["results"] = results
	data["syncReceipt"] = row{"batch": true, "applied": applied, "failed": len(ops) - applied}
	n.value = row{"data": data}
}
