package main

import (
	"fmt"
	"math"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
)

var shanghai = time.FixedZone("Asia/Shanghai", 8*60*60)

func homeDate(v any) string {
	m := millis(v)
	if m == 0 {
		m = time.Now().UnixMilli()
	}
	return time.UnixMilli(m).In(shanghai).Format("2006-01-02")
}
func homeTodo(t row) bool {
	return t["entryKind"] == "today_todo" || strings.HasPrefix(rowID(t), "today-todo-")
}
func versioned(t row) row { return overlay(t, row{"version": max(1, number(t["version"]))}) }
func presentCapture(c row) row {
	r := versioned(c)
	raw := first(c["content"], c["rawContent"])
	r["rawContent"] = raw
	r["entryKind"] = "journal_entry"
	r["journalDate"] = first(c["journalDate"], homeDate(first(c["occurredAt"], c["createdAt"])))
	r["journalSummary"] = first(c["journalSummary"], c["organizedContent"], c["organizationSummary"], raw)
	ls := []row{}
	for _, it := range rows(c["checklistItems"]) {
		done := it["done"]
		if done == nil {
			done = it["checked"]
		}
		ls = append(ls, overlay(it, row{"done": done == true}))
	}
	r["checklistItems"] = ls
	subs := c["journalSupplements"]
	if subs == nil {
		subs = c["annotations"]
	}
	r["journalSupplements"] = rows(subs)
	return r
}
func homeHistory(group map[string][]row, end time.Time, days any, field string, sortTodos bool) []row {
	history := []row{}
	for i := 1; i <= int(max(1, min(60, minutesOr(days, 14)))); i++ {
		date := end.AddDate(0, 0, -i).Format("2006-01-02")
		if rs := group[date]; len(rs) > 0 {
			if sortTodos {
				sort.SliceStable(rs, func(i, j int) bool { return todoLess(rs[i], rs[j]) })
			}
			history = append(history, row{"date": date, field: rs})
		}
	}
	return history
}
func (n *noteChange) homeRead(action string, p row) row {
	state := n.state
	now, _ := time.Parse(time.RFC3339Nano, n.now)
	now = now.In(shanghai)
	today := now.Format("2006-01-02")
	switch action {
	case "todayTodo.list", "todayTodo.completedByDate":
		date := first(p["date"], today)
		todos, scheduled, completed := []row{}, []row{}, []row{}
		group := map[string][]row{}
		for _, t := range rows(state["dailyTasks"]) {
			if !homeTodo(t) || first(t["trashedAt"]) != "" {
				continue
			}
			v := versioned(t)
			day := first(t["date"])
			group[day] = append(group[day], v)
			if day == today && oneOf(first(t["status"]), "done", "planned") {
				todos = append(todos, v)
			}
			if day > today && t["status"] == "planned" {
				scheduled = append(scheduled, v)
			}
			if t["status"] == "done" && first(t["completedAt"]) != "" && (action == "todayTodo.list" || homeDate(t["completedAt"]) == date) {
				completed = append(completed, v)
			}
		}
		sort.SliceStable(completed, func(i, j int) bool { return first(completed[i]["completedAt"]) > first(completed[j]["completedAt"]) })
		if action == "todayTodo.completedByDate" {
			return row{"todos": completed, "date": date}
		}
		sort.SliceStable(todos, func(i, j int) bool { return todoLess(todos[i], todos[j]) })
		sort.SliceStable(scheduled, func(i, j int) bool {
			a, b := scheduled[i], scheduled[j]
			if a["date"] != b["date"] {
				return first(a["date"]) < first(b["date"])
			}
			return todoLess(a, b)
		})
		return row{"date": today, "todos": todos, "scheduled": scheduled, "completedHistory": completed, "history": homeHistory(group, now, p["historyDays"], "todos", true)}
	case "journal.overview", "journal.listArchive":
		entries, favorites, hidden := []row{}, []row{}, []row{}
		group := map[string][]row{}
		for _, c := range rows(state["captures"]) {
			if first(c["trashedAt"]) != "" {
				continue
			}
			if action == "journal.listArchive" {
				if first(c["archivedAt"]) != "" {
					entries = append(entries, presentCapture(c))
				}
				continue
			}
			if rowID(c) == "" || c["status"] == "ignored" {
				continue
			}
			if c["entryKind"] != "journal_entry" && (!oneOf(strings.ToLower(first(c["source"])), "manual", "import", "wechat_official", "wecom", "wechat", "mobile", "home") || !oneOf(first(c["kind"]), "note", "import", "journal_entry")) {
				continue
			}
			v := presentCapture(c)
			if first(c["hiddenAt"]) != "" {
				hidden = append(hidden, v)
				continue
			}
			date := homeDate(first(c["occurredAt"], c["createdAt"]))
			if date == today {
				entries = append(entries, v)
			}
			group[date] = append(group[date], v)
			if first(c["favoritedAt"]) != "" {
				favorites = append(favorites, v)
			}
		}
		if action == "journal.listArchive" {
			sort.SliceStable(entries, func(i, j int) bool { return first(entries[i]["archivedAt"]) > first(entries[j]["archivedAt"]) })
			return row{"entries": entries}
		}
		for _, rs := range [][]row{entries, hidden, favorites} {
			sort.SliceStable(rs, func(i, j int) bool {
				return first(rs[i]["occurredAt"], rs[i]["createdAt"]) > first(rs[j]["occurredAt"], rs[j]["createdAt"])
			})
		}
		return row{"entries": entries, "favorites": favorites, "hidden": hidden, "history": homeHistory(group, now, p["historyDays"], "entries", false)}
	case "trash.list":
		result := []row{}
		for _, k := range []string{"captures", "dailyTasks"} {
			for _, t := range rows(state[k]) {
				if first(t["trashedAt"]) == "" {
					continue
				}
				var v row
				if k == "captures" {
					v = presentCapture(t)
					v["entityType"] = "capture"
					v["displayTitle"] = first(t["journalTitle"], truncate(first(t["content"]), 48), "灵光一现")
				} else {
					if !homeTodo(t) {
						continue
					}
					v = versioned(t)
					v["entityType"] = "today_todo"
					v["displayTitle"] = first(t["title"], "今日待办")
				}
				v["remainingDays"] = 15
				if at := millis(t["purgeAt"]); at > 0 {
					v["remainingDays"] = max(1, math.Ceil(float64(at-now.UnixMilli())/86400000))
				}
				result = append(result, v)
			}
		}
		sort.SliceStable(result, func(i, j int) bool { return first(result[i]["trashedAt"]) > first(result[j]["trashedAt"]) })
		return row{"items": result}
	case "task.list", "proposal.list":
		field := "tasks"
		if action == "proposal.list" {
			field = "proposals"
		}
		rs := []row{}
		for _, r := range rows(state[field]) {
			if first(r["deletedAt"]) == "" && (field == "tasks" || oneOf(first(r["status"]), "pending", "deferred")) {
				rs = append(rs, versioned(r))
			}
		}
		return row{field: rs}
	case "source.list":
		ids := stringsOf(p["sourceIds"])
		t := byID(rows(state["tasks"]))[first(p["taskId"])]
		more := t["sourceCaptureIds"]
		if more == nil {
			more = t["sourceIds"]
		}
		ids = append(ids, stringsOf(more)...)
		rs := []row{}
		for _, c := range rows(state["captures"]) {
			if slices.Contains(ids, rowID(c)) {
				rs = append(rs, presentCapture(c))
			}
		}
		return row{"sources": rs}
	case "bootstrap":
		pending := 0
		for _, p := range rows(state["proposals"]) {
			if p["status"] == "pending" && first(p["deletedAt"]) == "" {
				pending++
			}
		}
		return row{"onboardingRequired": false, "mode": "home-server", "counts": row{"tasks": len(rows(n.homeRead("task.list", nil)["tasks"])), "proposals": pending}, "storagePrefix": "", "account": row{"user": row{"id": "home-owner", "displayName": "家庭服务器"}, "role": "owner", "workspaces": []row{{"id": "home", "name": "家庭服务器版", "role": "owner", "plan": "本地", "active": true}}}}
	case "device.status":
		at := first(obj(state["meta"])["lastHomeSyncAt"])
		return row{"paired": true, "connected": true, "deviceCount": 1, "lastSyncStatus": "applied", "lastSyncAt": at, "desktopAppliedAt": at}
	}
	return nil
}
func nestedMerge(local, remote []row) []row {
	ordered := append([]row{}, local...)
	index := byID(ordered)
	for _, v := range remote {
		id := rowID(v)
		if id == "" {
			continue
		}
		old := index[id]
		r := overlay(old, v)
		for _, k := range []string{"comments", "attachments", "journalSupplements", "checklistItems"} {
			if x, ok := v[k].([]any); ok {
				r[k] = nestedMerge(rows(old[k]), rows(x))
			}
		}
		if old == nil {
			ordered = append(ordered, r)
		}
		index[id] = r
	}
	out := []row{}
	for _, r := range ordered {
		id := rowID(r)
		if id != "" && index[id] != nil {
			out = append(out, index[id])
			delete(index, id)
		}
	}
	return out
}
func validHomePayload(p row) bool { return checkHomeScope(p, os.Getenv("SMART_NOTEBOOK_WORKSPACE_ID")) }
func checkHomeScope(v any, wid string) bool {
	switch m := v.(type) {
	case []row:
		for _, r := range m {
			if !checkHomeScope(r, wid) {
				return false
			}
		}
	case []any:
		for _, e := range m {
			if !checkHomeScope(e, wid) {
				return false
			}
		}
	case row:
		if w := first(m["workspaceId"]); wid != "" && w != "" && w != wid {
			return false
		}
		for _, child := range m {
			if !checkHomeScope(child, wid) {
				return false
			}
		}
	}
	return true
}
func (n *noteChange) homeMerge(p row) error {
	if !validHomePayload(p) {
		return fmt.Errorf("云端快照不属于当前工作区")
	}
	data := obj(p["data"])
	action := first(p["sourceAction"])
	merge := func(key string, in []row) { n.state[key] = nestedMerge(rows(n.state[key]), in) }
	gather := func(keys ...string) []row {
		out := []row{}
		for _, k := range keys {
			out = append(out, rows(data[k])...)
		}
		return out
	}
	withHistory := func(rs []row, key string) []row {
		for _, v := range rows(data["history"]) {
			rs = append(rs, rows(v[key])...)
		}
		return rs
	}
	switch action {
	case "todayTodo.list", "todayTodo.history":
		incoming := withHistory(gather("todos"), "todos")
		local := byID(rows(n.state["dailyTasks"]))
		for _, item := range incoming {
			mergeTodoColumn(item, local[rowID(item)], item)
		}
		merge("dailyTasks", incoming)
	case "journal.overview":
		merge("captures", withHistory(gather("entries", "favorites", "hidden"), "entries"))
	case "journal.listArchive":
		merge("captures", gather("entries"))
	case "proposal.list":
		merge("proposals", gather("proposals"))
	case "task.list":
		merge("tasks", gather("tasks"))
	case "trash.list":
		ts, cs := []row{}, []row{}
		for _, t := range rows(data["items"]) {
			switch t["entityType"] {
			case "today_todo":
				ts = append(ts, t)
			case "capture":
				cs = append(cs, t)
			}
		}
		merge("dailyTasks", ts)
		merge("captures", cs)
	default:
		return fmt.Errorf("家庭服务器无法接收云端快照 %s", action)
	}
	meta := obj(n.state["meta"])
	if meta == nil {
		meta = row{}
		n.state["meta"] = meta
	}
	meta["lastCloudWarmAt"] = n.now
	meta["lastCloudWarmAction"] = action
	return nil
}
