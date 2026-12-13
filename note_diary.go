package main

import (
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
)

var timelinePrefix = regexp.MustCompile(`^(?:完成大计划|完成|更新进度|任务出现阻塞|受阻|固定安排)[:：]\s*`)

func timelineTitle(s string) string {
	s = strings.TrimSpace(timelinePrefix.ReplaceAllString(clean(s, 180), ""))
	if s == "Codex 在另一段对话中给出最终结果" {
		return ""
	}
	return s
}
func addUnique(a []string, s string) []string {
	if s != "" && !slices.Contains(a, s) {
		return append(a, s)
	}
	return a
}
func tail[T any](xs []T, n int) []T { return xs[max(0, len(xs)-n):] }
func head[T any](xs []T, n int) []T { return xs[:min(n, len(xs))] }
func titles(rs []row) string {
	v := []string{}
	for _, r := range rs {
		v = append(v, first(r["title"]))
	}
	return strings.Join(v, "、")
}

type diaryGroup struct {
	events          []row
	sessions, tasks []string
	start, end      int64
}

func kinds(rs []row) map[string][]row {
	out := map[string][]row{}
	for _, e := range rs {
		k := first(e["kind"])
		out[k] = append(out[k], e)
	}
	return out
}
func (n *noteChange) periods(date string, events []row, cs map[string]row) []row {
	sources := map[string][]string{}
	for _, l := range rows(n.state["sourceLinks"]) {
		if l["entityType"] == "timeline" {
			id := first(l["entityId"])
			sources[id] = addUnique(sources[id], first(l["captureId"]))
		}
	}
	rs := []row{}
	for _, e := range events {
		if !oneOf(first(e["kind"]), "capture", "note") {
			rs = append(rs, e)
		}
	}
	sort.SliceStable(rs, func(i, j int) bool { return millis(rs[i]["occurredAt"]) < millis(rs[j]["occurredAt"]) })
	eventSources := func(e row) []string {
		v := addUnique([]string{}, first(e["captureId"]))
		for _, c := range sources[rowID(e)] {
			v = addUnique(v, c)
		}
		return v
	}
	groups := []*diaryGroup{}
	var g *diaryGroup
	for _, e := range rs {
		at := millis(e["occurredAt"])
		ss := []string{}
		for _, cid := range eventSources(e) {
			ss = addUnique(ss, first(cs[cid]["sessionId"]))
		}
		together := false
		tid := first(e["taskId"])
		if g != nil {
			gap := float64(at-g.end) / 60000
			share := slices.ContainsFunc(ss, func(id string) bool { return slices.Contains(g.sessions, id) })
			together = gap >= 0 && at-g.start <= 150*60000 && (gap <= 35 || (share && gap <= 120) || (tid != "" && slices.Contains(g.tasks, tid) && gap <= 90))
		}
		if !together {
			g = &diaryGroup{start: at}
			groups = append(groups, g)
		}
		g.end = at
		g.events = append(g.events, e)
		g.tasks = addUnique(g.tasks, tid)
		for _, id := range ss {
			g.sessions = addUnique(g.sessions, id)
		}
	}
	tasks := byID(rows(n.state["tasks"]))
	out := []row{}
	for _, g := range groups {
		ks := kinds(g.events)
		primary := g.events[0]
		for _, k := range []string{"result", "progress", "decision", "blocker"} {
			if len(ks[k]) > 0 {
				primary = ks[k][0]
				break
			}
		}
		status := "in_progress"
		if len(ks["blocker"]) > 0 && len(ks["result"])+len(ks["progress"])+len(ks["decision"]) == 0 {
			status = "blocked"
		} else if len(ks["result"]) > 0 && len(ks["blocker"])+len(ks["progress"]) == 0 {
			status = "completed"
		}
		title := timelineTitle(first(primary["title"]))
		if status == "blocked" {
			title = "受阻：" + title
		}
		if title == "" {
			continue
		}
		outcomes, remaining, details, sourceIDs, eventIDs := []string{}, []string{}, []string{}, []string{}, []string{}
		for _, k := range []string{"result", "decision", "progress"} {
			for _, e := range ks[k] {
				outcomes = addUnique(outcomes, timelineTitle(first(e["title"])))
			}
		}
		for _, e := range ks["blocker"] {
			remaining = addUnique(remaining, timelineTitle(first(e["title"])))
		}
		for _, id := range g.tasks {
			t := tasks[id]
			if t != nil && !oneOf(first(t["status"]), "done", "archived") {
				remaining = addUnique(remaining, first(t["nextAction"], t["title"]))
			}
		}
		for _, e := range g.events {
			details = addUnique(details, first(e["detail"]))
			eventIDs = append(eventIDs, rowID(e))
			for _, id := range eventSources(e) {
				sourceIDs = addUnique(sourceIDs, id)
			}
		}
		units := utf16.Encode([]rune(strings.Join(eventIDs, "-")))
		key := string(utf16.Decode(tail(units, 80)))
		out = append(out, row{"id": "period-" + date + "-" + key, "date": date, "startTime": time.UnixMilli(g.start).Local().Format("15:04"), "endTime": time.UnixMilli(g.end).Local().Format("15:04"), "title": title, "summary": first(clean(strings.Join(head(details, 2), " "), 360), primary["title"]), "status": status, "outcomes": head(outcomes, 4), "remaining": head(remaining, 3), "sourceEventIds": eventIDs, "sourceCaptureIds": sourceIDs})
	}
	return tail(out, 8)
}
func normalizedInputs(v any, now string) []row {
	input := []row{}
	for _, r := range rows(v) {
		s := clean(r["content"], 6000)
		if s == "" {
			continue
		}
		at := first(clean(r["createdAt"], 40), now)
		id := first(clean(r["id"], 160), "diary-input-"+fingerprint(at+"|"+s))
		input = append(input, row{"id": id, "content": s, "createdAt": at, "source": enum(first(r["source"]), "desktop", "wechat", "mobile")})
	}
	return sortedTail(orderedMerge(input, rowID, func(a, b row) row {
		if millis(b["createdAt"]) >= millis(a["createdAt"]) {
			return b
		}
		return a
	}), 100)
}
func (n *noteChange) refreshDiary(date string) row {
	d := n.dayAt(date)
	inputs := normalizedInputs(d["manualInputs"], n.now)
	d["manualInputs"] = inputs
	cs := byID(rows(n.state["captures"]))
	all := byID(rows(n.state["timeline"]))
	events := []row{}
	latest := int64(0)
	observe := func(v any) { latest = max(latest, millis(v)) }
	for _, id := range stringsOf(d["eventIds"]) {
		e := all[id]
		if e == nil || first(e["supersededBy"]) != "" || cs[first(e["captureId"])]["actionable"] == false {
			continue
		}
		events = append(events, e)
		observe(first(e["at"], e["occurredAt"], e["updatedAt"], e["createdAt"]))
	}
	finished, proposed := []row{}, []row{}
	notes := 0
	noted := []string{}
	for _, t := range rows(n.state["dailyTasks"]) {
		if t["entryKind"] != "today_todo" || first(t["trashedAt"]) != "" {
			continue
		}
		if localDay(t["completedAt"]) == date {
			finished = append(finished, t)
			observe(t["completedAt"])
		}
		if t["source"] != "carry_over" && first(t["carriedFromId"]) == "" && (localDay(t["proposedAt"]) == date || localDay(t["createdAt"]) == date) {
			proposed = append(proposed, t)
			observe(first(t["proposedAt"], t["createdAt"]))
		}
		for _, c := range rows(t["comments"]) {
			if first(c["deletedAt"]) != "" || localDay(first(c["createdAt"], c["updatedAt"])) != date {
				continue
			}
			if clean(first(c["content"], c["rawContent"]), 600) == "" && !slices.ContainsFunc(rows(c["attachments"]), func(a row) bool { return first(a["deletedAt"]) == "" }) {
				continue
			}
			notes++
			noted = addUnique(noted, first(t["title"]))
			observe(first(c["updatedAt"], c["createdAt"]))
		}
	}
	ks := kinds(events)
	parts := []string{}
	if len(finished) > 0 {
		parts = append(parts, "完成了"+titles(tail(finished, 3)))
	}
	if rs := ks["result"]; len(rs) > 0 {
		titles := []string{}
		for _, e := range tail(rs, 2) {
			if s := timelineTitle(first(e["title"])); s != "" {
				titles = append(titles, s)
			}
		}
		parts = append(parts, "Codex 还形成了"+strings.Join(titles, "、"))
	}
	addLast := func(k, prefix string) {
		rs := ks[k]
		if len(rs) > 0 {
			parts = append(parts, prefix+timelineTitle(first(rs[len(rs)-1]["title"])))
		}
	}
	addLast("progress", "继续推进")
	addLast("decision", "确定了")
	if l := len(proposed); l > 0 {
		s := "新记下了" + titles(tail(proposed, 3))
		if l > 3 {
			s += fmt.Sprintf("等 %d 件事", l)
		}
		parts = append(parts, s)
	}
	if notes > 0 {
		parts = append(parts, fmt.Sprintf("给%s补充了 %d 条笔记", strings.Join(head(noted, 2), "、"), notes))
	}
	if l := len(inputs); l > 0 {
		ss := []string{}
		for _, r := range tail(inputs, 2) {
			ss = append(ss, clean(r["content"], 48))
		}
		s := "还直接记下了" + strings.Join(ss, "、")
		if l > 2 {
			s += fmt.Sprintf("等 %d 条内容", l)
		}
		parts = append(parts, s)
		for _, r := range inputs {
			observe(r["createdAt"])
		}
	}
	addLast("blocker", "仍需处理")
	hasCapture := false
	for _, c := range cs {
		if c["actionable"] != false && localDay(c["occurredAt"]) == date {
			hasCapture = true
			observe(first(c["occurredAt"], c["updatedAt"], c["createdAt"]))
		}
	}
	var top row
	for _, t := range rows(n.state["tasks"]) {
		if !oneOf(first(t["status"]), "done", "archived") && (top == nil || taskLess(t, top, n.today)) {
			top = t
		}
	}
	d["tomorrowNote"] = first(top["nextAction"], top["title"], "未完成部分会保留，等待下一次安排。")
	if d["synthesisSource"] == "llm" && trim(d["summary"]) != "" && (len(parts) == 0 || (millis(d["synthesisUpdatedAt"]) > 0 && latest <= millis(d["synthesisUpdatedAt"]))) {
		return d
	}
	if len(parts) == 0 && hasCapture {
		parts = append(parts, "整理了今天新出现的计划与讨论")
	}
	summary := "今天还没有形成可总结的进展。"
	if len(parts) > 0 {
		summary = clean(strings.Join(parts, "；")+"。", 420)
	}
	old := rows(d["periods"])
	ps := n.periods(date, events, cs)
	changed := d["summary"] != summary || d["synthesisSource"] != "rules"
	if len(ps) > 0 || len(old) == 0 {
		changed = changed || string(wire(old)) != string(wire(ps))
		d["periods"] = ps
	}
	d["summary"] = summary
	d["synthesisSource"] = "rules"
	if changed {
		d["synthesisUpdatedAt"] = n.now
		d["updatedAt"] = n.now
	}
	return d
}
