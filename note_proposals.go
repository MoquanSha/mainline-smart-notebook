package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

var personalAction = regexp.MustCompile(`(?:我|本人|自己)(?:今天|明天|这周|之后|接下来|最近)?(?:要|得|需要|计划|打算|准备|会|必须|应该)(?:亲自|自己)?|报名|提交|联系|发送|阅读|学习|核对|整理|完成|复习|练习|参加`)
var question = regexp.MustCompile(`[？?]|怎么|如何|为什么|是什么|能不能|可不可以|有没有|是否可以`)
var product = regexp.MustCompile(`(?i)网页|页面|网站|按钮|界面|UI|代码|接口|部署|版本|小程序|软件|提示词|时间线|排版|功能|测试|同步`)
var delegated = regexp.MustCompile(`(?i)(?:你|Codex|AI)(?:可以|能|先|继续|帮我|给我|去|来)?(?:改|做|加|写|实现|部署|检查|测试|隐藏|删除|更新)`)
var cancelled = regexp.MustCompile(`不用|不需要|取消|先不|暂时不|不要再|已经放弃|移除`)

func inferIntent(a row) string {
	if v := first(a["userIntent"]); oneOf(v, "explicit_action", "explicit_update", "fixed_event", "completed_result", "decision", "blocker", "background", "question", "product_instruction", "cancelled") {
		return v
	}
	s := clean(first(a["title"])+" "+first(a["detail"]), 5000)
	if cancelled.MatchString(s) {
		return "cancelled"
	}
	if !personalAction.MatchString(s) {
		if question.MatchString(s) {
			return "question"
		}
		if delegated.MatchString(s) && product.MatchString(s) {
			return "product_instruction"
		}
	}
	switch a["type"] {
	case "calendar_event":
		return "fixed_event"
	case "task_update":
		if number(a["progress"]) >= 100 {
			return "completed_result"
		}
		return "explicit_update"
	case "task_create":
		return "explicit_action"
	case "achievement":
		return "completed_result"
	case "decision", "blocker":
		return textOf(a["type"])
	}
	return "background"
}
func proposalFrom(a row, ids []string, now string) row {
	p := row{"id": makeID("proposal"), "type": a["type"], "owner": enum(first(a["owner"]), "me", "ai", "both"), "priority": enum(first(a["priority"]), "normal", "low", "high"), "importance": enum(first(a["importance"]), "important", "not_important"), "urgency": enum(first(a["urgency"]), "not_urgent", "urgent"), "status": "pending", "requiresConfirmation": a["needsConfirmation"] == true, "userIntent": inferIntent(a), "suggestedHandling": enum(first(a["suggestedHandling"]), "", "ask_user", "auto_apply", "record_only", "ignore"), "captureIds": ids, "createdAt": now, "promptVersion": "organizer-v6"}
	for k, limit := range map[string]int{"title": 180, "detail": 1200, "taskId": 160, "project": 80, "dueDate": 10, "startDate": 10, "nextAction": 240, "why": 500, "uncertaintyReason": 500, "confirmationQuestion": 240, "filterReason": 240, "eventDate": 10, "eventTime": 5, "eventEndTime": 5, "departureTime": 5} {
		p[k] = clean(a[k], limit)
	}
	for k, lim := range map[string]float64{"progress": 100, "confidence": 1, "preparationMinutes": 240, "eventDurationMinutes": 1440} {
		p[k] = max(0, min(lim, number(a[k])))
	}
	if a["usefulness"] != nil {
		p["usefulness"] = min(1, max(0, number(a["usefulness"])))
	}
	ss := []row{}
	for i, s := range rows(a["steps"]) {
		if i >= 8 {
			break
		}
		if v := clean(s["title"], 240); v != "" {
			ss = append(ss, row{"title": v, "owner": enum(first(s["owner"]), "me", "ai", "both"), "startDate": clean(s["startDate"], 10), "dueDate": clean(s["dueDate"], 10), "estimatedMinutes": min(1440, max(0, number(s["estimatedMinutes"])))})
		}
	}
	p["steps"] = ss
	return p
}
func needsDecision(p row) bool {
	if p["status"] != "pending" || first(p["supersededBy"]) != "" {
		return false
	}
	if s := first(p["suggestedHandling"]); s != "" {
		return s == "ask_user"
	}
	s := clean(first(p["title"])+" "+first(p["detail"]), 2000)
	if !personalAction.MatchString(s) && (question.MatchString(s) || (product.MatchString(s) && delegated.MatchString(s))) {
		return false
	}
	return oneOf(first(p["type"]), "task_create", "task_update", "calendar_event", "today_todo")
}
func cloneRow(v row) row { var out row; _ = json.Unmarshal(wire(v), &out); return out }
func involves(list []string, other any) bool {
	return slices.ContainsFunc(stringsOf(other), func(id string) bool { return slices.Contains(list, id) })
}
func sortSessions(rs []row) {
	sort.SliceStable(rs, func(i, j int) bool { return number(rs[i]["startMinutes"]) < number(rs[j]["startMinutes"]) })
}
func clockMinutes(v any) int {
	t, e := time.Parse("15:04", clean(v, 5))
	if e != nil || !clockPattern.MatchString(clean(v, 5)) {
		return -1
	}
	return t.Hour()*60 + t.Minute()
}
func clockValue(v float64) string { return fmt.Sprintf("%02d:%02d", int(v)/60, int(v)%60) }

var meetingPrefix = regexp.MustCompile(`^\d{2}:\d{2}\s*`)
var activityKeyword = regexp.MustCompile(`(?i)剧本杀|密室|桌游|吃饭|晚饭|午饭|KTV|唱K|唱歌|三四个小时|两三个小时`)

func (n *noteChange) applyCalendar(p row, automatic bool) {
	start := clockMinutes(p["eventTime"])
	if start < 0 {
		return
	}
	date := first(p["eventDate"], n.today)
	d := n.dayAt(date)
	depart := clockMinutes(p["departureTime"])
	prep := min(240, max(0, number(p["preparationMinutes"])))
	name := strings.TrimPrefix(meetingPrefix.ReplaceAllString(first(p["title"], "固定活动"), ""), "集合")
	ids := stringsOf(p["captureIds"])
	sessions := slices.DeleteFunc(rows(d["sessions"]), func(s row) bool { return s["fixed"] == true && involves(ids, s["sourceCaptureIds"]) })
	daily := slices.DeleteFunc(rows(n.state["dailyTasks"]), func(t row) bool {
		return t["date"] == date && first(t["fixedStartTime"]) != "" && involves(ids, t["sourceCaptureIds"])
	})
	stamp := first(p["eventTime"])
	type block struct {
		title, kind, criteria string
		start, duration       float64
	}
	blocks := []block{}
	if depart >= 0 && prep > 0 {
		blocks = append(blocks, block{"为" + name + "准备出发", "preparation", "随身物品和出行准备已经完成，可以按时出发。", max(0, float64(depart)-prep), prep})
	}
	if depart >= 0 && depart < start {
		blocks = append(blocks, block{"出发前往集合地点", "travel", "按计划在 " + stamp + " 前到达。", float64(depart), float64(start - depart)})
	}
	blocks = append(blocks, block{first(p["title"], stamp+" 固定活动"), "event", "在 " + stamp + " 按时开始。", float64(start), minutesOr(p["eventDurationMinutes"], 30)})
	created, createdDaily := []row{}, []row{}
	for _, b := range blocks {
		s := row{"id": makeID("session"), "taskId": "", "title": b.title, "startMinutes": b.start, "durationMinutes": b.duration, "owner": "me", "status": "planned", "fixed": true, "scheduleType": b.kind, "sourceCaptureIds": ids, "originalSuggestion": row{"startMinutes": b.start, "durationMinutes": b.duration, "title": b.title}}
		tier := "normal"
		if b.kind == "event" {
			tier = "core"
		}
		clock := clockValue(b.start)
		t := row{"id": makeID("daily-task"), "date": date, "title": b.title, "description": p["detail"], "source": "conversation", "relatedTaskId": "", "estimatedMinutes": b.duration, "tier": tier, "priority": "high", "status": "planned", "completionCriteria": b.criteria, "suggestedStartTime": clock, "fixedStartTime": clock, "scheduleType": b.kind, "requiresConfirmation": false, "sourceCaptureIds": ids}
		sessions = append(sessions, s)
		daily = append(daily, t)
		n.link("daily_task", rowID(t), ids)
		created = append(created, s)
		createdDaily = append(createdDaily, t)
	}
	sortSessions(sessions)
	d["sessions"] = sessions
	n.state["dailyTasks"] = daily
	detail := first(p["nextAction"], p["detail"])
	if automatic {
		detail += "（已根据明确时间自动加入）"
	}
	capID := ""
	if len(ids) > 0 {
		capID = ids[0]
	}
	ev := n.addEvent("plan", "固定安排："+first(p["title"]), detail, "ai", "", capID)
	for _, e := range rows(n.state["timeline"]) {
		if e["kind"] == "note" && first(e["captureId"]) != "" && slices.Contains(ids, first(e["captureId"])) {
			e["supersededBy"] = rowID(ev)
		}
	}
	for _, q := range rows(n.state["proposals"]) {
		if rowID(q) != rowID(p) && oneOf(first(q["type"]), "note", "calendar_event") && involves(ids, q["captureIds"]) {
			q["supersededBy"] = rowID(p)
		}
	}
	n.link("timeline", rowID(ev), ids)
	p["after"] = cloneRow(row{"date": date, "sessions": created, "dailyTasks": createdDaily, "timelineEvent": ev})
}
func (n *noteChange) applyProposal(p row, automatic bool) {
	ids := stringsOf(p["captureIds"])
	cid := ""
	if len(ids) > 0 {
		cid = ids[0]
	}
	tasks := rows(n.state["tasks"])
	kind := first(p["type"])
	switch kind {
	case "calendar_event":
		n.applyCalendar(p, automatic)
		if !automatic && strings.Contains(first(p["why"]), "连续活动") {
			for _, t := range tasks {
				if t["status"] == "active" && clean(t["createdAt"], 10) == first(p["eventDate"], n.today) && strings.Contains(first(t["description"]), "原文明确表达了接下来需要推进的事情") && activityKeyword.MatchString(first(t["title"])) {
					t["status"] = "archived"
					t["updatedAt"] = n.now
					t["lastActivityAt"] = n.now
				}
			}
		}
	case "task_create":
		if duplicate, _ := similarTask(tasks, first(p["title"])); duplicate == nil {
			ss := rows(p["steps"])
			if len(ss) == 0 {
				ss = []row{{"title": first(p["nextAction"], p["title"]), "owner": p["owner"], "startDate": p["startDate"], "dueDate": p["dueDate"], "estimatedMinutes": minutesOr(p["estimatedMinutes"], 60)}}
			}
			steps := []row{}
			for i, r := range ss {
				steps = append(steps, step(r, i, i == 0))
			}
			t := row{"id": makeID("task"), "title": first(p["title"], "新的长期任务"), "project": first(p["project"], "未分类"), "status": "active", "estimatedMinutes": minutesOr(p["estimatedMinutes"], 60), "nextAction": first(p["nextAction"], p["title"]), "steps": steps, "currentStepId": rowID(steps[0]), "createdAt": n.now, "updatedAt": n.now, "completedAt": "", "sourceCaptureIds": ids, "lastActivityAt": n.now, "completionCriteria": first(ss[len(ss)-1]["title"], p["nextAction"], p["title"])}
			for _, k := range strings.Fields("owner priority importance urgency progress startDate dueDate why") {
				if v, ok := p[k]; ok {
					t[k] = v
				}
			}
			normalizeTask(t, n.now)
			n.state["tasks"] = append(tasks, t)
			detail := first(t["why"])
			if automatic {
				detail += "（AI 已自动整理）"
			}
			ev := n.addEvent("plan", "加入长期任务："+first(t["title"]), detail, "ai", rowID(t), cid)
			n.link("task", rowID(t), ids)
			n.link("timeline", rowID(ev), ids)
			p["after"] = cloneRow(t)
		}
	case "task_update":
		if t := byID(tasks)[first(p["taskId"])]; t != nil {
			p["before"] = cloneRow(t)
			if number(p["progress"]) > 0 {
				t["progress"] = p["progress"]
			}
			for _, k := range strings.Fields("dueDate startDate nextAction importance urgency") {
				if first(p[k]) != "" {
					t[k] = p[k]
				}
			}
			if proposed := rows(p["steps"]); len(proposed) > 0 {
				ss := []row{}
				for i, r := range proposed {
					ss = append(ss, step(r, i, false))
				}
				current := max(0, slices.IndexFunc(ss, func(s row) bool { return s["title"] == p["nextAction"] }))
				for i, r := range ss {
					switch {
					case i < current:
						r["status"] = "done"
						r["completedAt"] = first(t["updatedAt"], n.now)
					case i == current:
						r["status"] = "current"
					default:
						r["status"] = "pending"
					}
				}
				t["steps"] = ss
				t["currentStepId"] = rowID(ss[current])
			}
			if number(t["progress"]) >= 100 {
				t["progress"] = 100
				t["status"] = "done"
				t["completedAt"] = n.now
			}
			t["updatedAt"] = n.now
			t["lastActivityAt"] = n.now
			t["version"] = max(1, number(t["version"])) + 1
			normalizeTask(t, n.now)
			k, title := "progress", "更新进度："
			if t["status"] == "done" {
				k, title = "result", "完成："
			}
			ev := n.addEvent(k, title+first(t["title"]), first(p["detail"]), "ai", rowID(t), cid)
			n.link("task", rowID(t), ids)
			n.link("timeline", rowID(ev), ids)
			p["after"] = cloneRow(t)
		}
	default:
		if kind == "achievement" {
			kind = "result"
		}
		ev := n.addEvent(kind, first(p["title"]), first(p["detail"], p["why"]), "ai", first(p["taskId"]), cid)
		n.link("timeline", rowID(ev), ids)
		p["after"] = cloneRow(ev)
	}
	p["status"] = "applied"
}
func (n *noteChange) acceptProposals() {
	a := first(n.body["action"])
	rs := rows(n.state["proposals"])
	target := byID(rs)[first(n.body["proposalId"])]
	apply := []row{}
	switch a {
	case "proposal.applyAll":
		for _, p := range rs {
			if needsDecision(p) {
				apply = append(apply, p)
			}
		}
		if len(apply) > 0 {
			n.label = fmt.Sprintf("全部采用 %d 条 AI 建议", len(apply))
		}
	case "proposal.apply":
		if needsDecision(target) {
			apply = append(apply, target)
			n.label = "采用 AI 建议：" + first(target["title"])
		}
	case "proposal.editApply":
		if oneOf(first(target["status"]), "pending", "deferred") {
			n.label = "修改后采用 AI 建议：" + first(target["title"])
			patch := obj(n.body["patch"])
			for _, k := range strings.Fields("title detail project owner priority progress dueDate startDate nextAction why") {
				if x, ok := patch[k]; ok {
					target[k] = x
				}
			}
			apply = append(apply, target)
		}
	case "organizer.apply", "calendar.apply":
		if target != nil {
			apply = append(apply, target)
		}
	}
	if len(apply) == 0 {
		n.refresh = false
		return
	}
	for _, p := range apply {
		n.applyProposal(p, a == "organizer.apply")
		if oneOf(a, "proposal.applyAll", "proposal.apply") && oneOf(first(p["type"]), "task_create", "task_update", "calendar_event") {
			n.previewReason = "已采用新的任务或时间安排，请确认下面这版今日排期。"
		}
	}
}

func (n *noteChange) addCalendar() error {
	b := n.body
	at, _ := time.Parse(time.RFC3339Nano, n.now)
	parsed := temporalEvent(first(b["content"], b["detail"]), at.Local())
	if parsed == nil && (first(b["eventDate"]) == "" || first(b["eventTime"]) == "" || first(b["title"]) == "") {
		return fmt.Errorf("没有识别到明确的活动时间")
	}
	a := row{"type": "calendar_event", "taskId": "", "project": "个人安排", "owner": "me", "priority": "high", "importance": "important", "urgency": "urgent", "progress": 0, "steps": []row{}, "why": "明确时间的活动需要锁定在时间线上，并反推准备与出发时间。", "confidence": 1, "needsConfirmation": false, "uncertaintyReason": ""}
	for k, lim := range map[string]int{"title": 180, "detail": 1200, "eventDate": 10, "eventTime": 5, "eventEndTime": 5, "departureTime": 5, "nextAction": 240} {
		a[k] = first(clean(b[k], lim), parsed[k])
	}
	a["dueDate"] = a["eventDate"]
	a["startDate"] = a["eventDate"]
	for _, k := range []string{"preparationMinutes", "eventDurationMinutes"} {
		a[k] = number(parsed[k])
		if x := b[k]; x != nil {
			a[k] = number(x)
		}
	}
	ids := stringsOf(b["captureIds"])
	rs := rows(n.state["proposals"])
	p := proposalFrom(a, ids, n.now)
	found := false
	for _, r := range rs {
		if r["type"] == "calendar_event" && r["eventDate"] == a["eventDate"] && r["eventTime"] == a["eventTime"] && involves(ids, r["captureIds"]) {
			p["id"] = r["id"]
			p["createdAt"] = r["createdAt"]
			for k, v := range p {
				r[k] = v
			}
			p = r
			found = true
			break
		}
	}
	if !found {
		n.state["proposals"] = append([]row{p}, rs...)
	}
	n.label = "加入固定活动：" + first(b["title"], parsed["title"])
	n.link("proposal", rowID(p), ids)
	n.applyProposal(p, false)
	return nil
}
