package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

func pick(r row, fields string) row {
	out := row{}
	for _, k := range strings.Fields(fields) {
		if v, ok := r[k]; ok {
			out[k] = v
		}
	}
	return out
}
func (n *noteChange) aiRun(kind, version string, count int) row {
	s := obj(n.state["settings"])
	provider := first(s["aiMode"])
	model := s["aiModel"]
	if provider == "deepseek" {
		model = s["deepseekModel"]
	}
	run := row{"id": makeID("ai-run"), "taskType": kind, "provider": provider, "model": model, "promptVersion": version, "startedAt": isoNow(), "finishedAt": "", "status": "running", "inputCount": count, "outputCount": 0, "retryCount": 0, "error": ""}
	n.state["aiRuns"] = head(append([]row{run}, rows(n.state["aiRuns"])...), 100)
	return run
}
func (n *noteChange) callProvider(params row) (string, error) {
	s := obj(n.state["settings"])
	params["provider"] = s["aiMode"]
	params["bin"] = n.extra["bin"]
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(min(600, max(10, minutesOr(s["timeoutSeconds"], 120))))*time.Second)
	defer cancel()
	content, e := providerResult(ctx, s, params)
	if ctx.Err() == context.DeadlineExceeded {
		return "", errors.New(first(params["timeoutMessage"], "整理超时，已保留原文"))
	}
	return content, e
}
func preferredTitle(c row) string {
	inferred := inferTitle(c)
	cur := titleCandidate(first(c["journalTitle"]))
	if !oneOf(cur, "", "标题", "新标题", "记录", "笔记", "想法", "随手记", "灵光一现", "未命名灵光") && titleScore(cur) >= titleScore(inferred)-4 {
		return cur
	}
	return inferred
}

var mdStart = regexp.MustCompile("(?m)^(?:#{1,6}\\s|[-*+]\\s|\\d+[.)、]\\s|>\\s|```|---$)|\\[[ xX]\\]\\s")
var bulletStart = regexp.MustCompile(`^(?:[-*•]\s*|\d+[.)、]\s*)`)
var noteClause = regexp.MustCompile(`[^。！？!?；;]+[。！？!?]?|[。！？!?]`)

func noteMarkdown(raw string) string {
	s := journalText(raw)
	if s == "" || mdStart.MatchString(s) {
		return s
	}
	lines := []string{}
	for _, line := range strings.Split(s, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, "- "+bulletStart.ReplaceAllString(line, ""))
		}
	}
	if len(lines) >= 2 {
		return strings.Join(lines, "\n")
	}
	lines = []string{}
	for _, part := range noteClause.FindAllString(s, -1) {
		if part = strings.TrimSpace(part); part != "" {
			lines = append(lines, "- "+part)
		}
	}
	if len(lines) >= 2 && (textLength(s) >= 60 || strings.ContainsAny(s, "；;")) {
		return strings.Join(lines, "\n")
	}
	return s
}

var markdownOpen = regexp.MustCompile("(?i)^```(?:markdown|md)\\s*\\n")

func (n *noteChange) organizeText(action string, entry row, raw string) row {
	provider := first(obj(n.state["settings"])["aiMode"])
	kind, version, fallback := "todo_comment_organize", "todo-comment-v1", raw
	options := row{"prompt": strings.NewReplacer("{{TITLE}}", clean(entry["title"], 200), "{{RAW}}", raw).Replace(commentPrompt), "system": "你只负责把用户的待办评论整理成忠实、清晰的 Markdown，不得增加任何事实或任务。", "timeoutMessage": "评论整理超时，已保留原文", "failureLabel": "评论整理", "missingMessage": "Codex 没有返回评论整理结果"}
	if action == "capture.annotationAdd" {
		kind, version, fallback = "journal_note_organize", "journal-note-v1", noteMarkdown(raw)
		options = row{"prompt": strings.NewReplacer("{{CONTEXT}}", first(clean(first(entry["organizedContent"], entry["content"]), 300), "无"), "{{RAW}}", raw).Replace(annotationPrompt), "system": "你只负责忠实地重新排版用户笔记为 Markdown。不得新增事实、任务、结论或用户没有表达的内容。", "failureLabel": "笔记排版", "timeoutMessage": "笔记排版超时，已保留原文并完成基础排版", "missingMessage": "Codex 没有返回笔记排版结果"}
	}
	if action == "capture.refreshTitle" {
		kind, version, fallback = "journal_title_organize", "journal-title-v1", preferredTitle(entry)
		notes := []row{}
		for i, a := range tail(rows(entry["annotations"]), 12) {
			notes = append(notes, row{"index": i + 1, "original": clean(first(a["rawContent"], a["content"]), 1800), "organized": clean(a["content"], 1800)})
		}
		options = row{"prompt": strings.NewReplacer("{{TITLE}}", first(clean(entry["journalTitle"], 80), "无"), "{{RAW}}", clean(entry["content"], 6000), "{{ORGANIZED}}", clean(entry["organizedContent"], 6000), "{{NOTES}}", string(wire(notes))).Replace(titlePrompt), "system": "你只生成一行准确、具体、便于检索的笔记标题。不得编造信息，不得输出解释或 Markdown。", "failureLabel": "标题更新", "timeoutMessage": "标题更新超时，已保留当前标题", "missingMessage": "Codex 没有返回标题"}
		raw = first(entry["content"])
	}
	result := row{"content": fallback, "title": fallback, "organizedBy": "rules", "organizationStatus": "fallback", "error": ""}
	if !oneOf(provider, "codex", "deepseek") {
		return result
	}
	run := n.aiRun(kind, version, 1)
	defer func() { run["finishedAt"] = isoNow() }()
	output, e := n.callProvider(options)
	if e != nil {
		run["status"] = "fallback"
		run["error"] = clean(e.Error(), 1000)
		result["error"] = run["error"]
		return result
	}
	content := clean(output, 5000)
	if markdownOpen.MatchString(content) && strings.HasSuffix(content, "\n```") {
		content = strings.TrimSpace(strings.TrimSuffix(markdownOpen.ReplaceAllString(content, ""), "\n```"))
	}
	content = first(content, raw)
	result["content"] = content
	if action == "capture.refreshTitle" {
		t := titleCandidate(content)
		if oneOf(t, "", "标题", "新标题", "记录", "笔记", "想法", "随手记", "灵光一现", "未命名灵光") {
			t = inferTitle(entry)
		}
		result["title"] = shortenTitle(t)
	}
	result["organizedBy"] = provider
	result["organizationStatus"] = "organized"
	run["status"] = "success"
	run["outputCount"] = 1
	return result
}
func (n *noteChange) organizerContext(captures []row) row {
	sessions := map[string]bool{}
	input := []row{}
	for _, c := range captures {
		if sid := first(c["sessionId"]); sid != "" {
			sessions[sid] = true
		}
		input = append(input, pick(c, "id source kind occurredAt content"))
	}
	evidence := []row{}
	for _, c := range rows(n.state["captures"]) {
		if oneOf(first(c["kind"]), "assistant_commentary", "assistant_result", "task_complete") && (len(sessions) == 0 || sessions[first(c["sessionId"])]) {
			evidence = append(evidence, pick(c, "id kind occurredAt content"))
		}
	}
	sort.SliceStable(evidence, func(i, j int) bool { return millis(evidence[i]["occurredAt"]) > millis(evidence[j]["occurredAt"]) })
	active := []row{}
	for _, t := range rows(n.state["tasks"]) {
		if t["status"] == "active" {
			v := pick(t, "id title project owner priority progress startDate dueDate nextAction currentStepId")
			ss := []row{}
			for _, s := range rows(t["steps"]) {
				ss = append(ss, pick(s, "id title owner status startDate dueDate"))
			}
			v["steps"] = ss
			active = append(active, v)
		}
	}
	return row{"today": n.today, "activeTasks": active, "captures": input, "assistantEvidence": head(evidence, 12)}
}
func (n *noteChange) dailyContext(date string) row {
	d := n.dayAt(date)
	cs := []row{}
	for _, c := range rows(n.state["captures"]) {
		if localDay(c["occurredAt"]) == date && first(c["hiddenAt"]) == "" && (c["actionable"] != false || oneOf(first(c["kind"]), "assistant_result", "task_complete")) {
			v := pick(c, "id kind source sessionId occurredAt")
			v["content"] = clean(c["content"], 1200)
			cs = append(cs, v)
		}
	}
	sort.SliceStable(cs, func(i, j int) bool { return millis(cs[i]["occurredAt"]) < millis(cs[j]["occurredAt"]) })
	ev := []row{}
	events := byID(rows(n.state["timeline"]))
	for _, id := range stringsOf(d["eventIds"]) {
		if e := events[id]; e != nil && first(e["supersededBy"]) == "" {
			ev = append(ev, pick(e, "id kind title detail occurredAt taskId captureId"))
		}
	}
	inputs := normalizedInputs(d["manualInputs"], n.now)
	for _, r := range inputs {
		r["content"] = clean(r["content"], 3000)
	}
	ss := []row{}
	for _, s := range rows(d["sessions"]) {
		r := pick(s, "id title status taskId")
		start := int(number(s["startMinutes"]))
		r["startTime"] = timeString(start)
		r["endTime"] = timeString(start + int(number(s["durationMinutes"])))
		r["fixed"] = s["fixed"] == true
		r["scheduleType"] = first(s["scheduleType"], "flexible")
		ss = append(ss, r)
	}
	todos, newTodos, completed, notes := []row{}, []row{}, []row{}, []row{}
	for _, t := range rows(n.state["dailyTasks"]) {
		if t["entryKind"] != "today_todo" || first(t["trashedAt"]) != "" {
			continue
		}
		created := localDay(t["createdAt"]) == date
		proposed := localDay(t["proposedAt"]) == date
		done := localDay(t["completedAt"]) == date
		if t["source"] != "carry_over" && first(t["carriedFromId"]) == "" && (created || proposed) {
			newTodos = append(newTodos, row{"id": t["id"], "title": t["title"], "proposedAt": first(t["proposedAt"], t["createdAt"])})
		}
		if done {
			completed = append(completed, pick(t, "id title completedAt"))
		}
		cn := []row{}
		for _, c := range rows(t["comments"]) {
			if localDay(c["createdAt"]) == date {
				v := pick(c, "createdAt")
				v["content"] = clean(c["content"], 600)
				v["organizationStatus"] = first(c["organizationStatus"])
				cn = append(cn, v)
			}
			if first(c["deletedAt"]) == "" && localDay(first(c["createdAt"], c["updatedAt"])) == date && (clean(first(c["content"], c["rawContent"]), 600) != "" || slices.ContainsFunc(rows(c["attachments"]), func(a row) bool { return first(a["deletedAt"]) == "" })) {
				notes = append(notes, row{"taskId": rowID(t), "taskTitle": t["title"], "createdAt": first(c["createdAt"], c["updatedAt"]), "content": clean(first(c["content"], c["rawContent"]), 300)})
			}
		}
		if t["date"] == date || created || proposed || done || len(cn) > 0 {
			v := pick(t, "id title date status tier source relatedTaskId")
			for _, k := range strings.Fields("carriedFromId proposedAt createdAt completedAt") {
				v[k] = first(t[k])
			}
			v["notes"] = tail(cn, 12)
			todos = append(todos, v)
		}
	}
	active := []row{}
	for _, t := range rows(n.state["tasks"]) {
		if !oneOf(first(t["status"]), "done", "archived") {
			active = append(active, t)
		}
	}
	sort.SliceStable(active, func(i, j int) bool { return taskLess(active[i], active[j], n.today) })
	active = head(active, 12)
	for i, v := range active {
		active[i] = pick(v, "id title status progress nextAction owner")
	}
	return row{"date": date, "now": n.now, "dailyFacts": row{"todayNewTodos": newTodos, "todayCompletedTodos": completed, "todayTodoNotes": notes}, "manualInputs": inputs, "captures": tail(cs, 80), "timelineEvents": ev, "sessions": ss, "dailyTasks": todos, "activeTasks": active, "existingPeriods": rows(d["periods"])}
}

var jsonFence = regexp.MustCompile("(?i)^```(?:json)?\\s*")

func unwrapAI(raw any, key string) row {
	q := []any{raw}
	for len(q) > 0 {
		v := q[0]
		q = q[1:]
		switch t := v.(type) {
		case row:
			if _, ok := t[key]; ok {
				return t
			}
			for _, k := range strings.Fields("result output data response content message") {
				if t[k] != nil {
					q = append(q, t[k])
				}
			}
		case string:
			var inner any
			s := strings.TrimSpace(strings.TrimSuffix(jsonFence.ReplaceAllString(strings.TrimSpace(t), ""), "```"))
			if strings.HasPrefix(s, "{") && json.Unmarshal([]byte(s), &inner) == nil {
				q = append(q, inner)
			}
		}
	}
	return obj(raw)
}
func (n *noteChange) structuredAI(kind string, ctx row) (row, error) {
	org := kind == "organizer"
	stem, key := "daily-synthesis", "periods"
	if org {
		stem, key = "organizer", "summary"
	}
	dir := filepath.Join(first(n.extra["root"]), "ai")
	schema := filepath.Join(dir, stem+"-schema.json")
	sys, e := os.ReadFile(filepath.Join(dir, stem+"-prompt.md"))
	if e != nil {
		return nil, e
	}
	sch, e := os.ReadFile(schema)
	if e != nil {
		return nil, e
	}
	params := row{"system": string(sys), "schema": schema, "json": true, "timeoutMessage": "每日总结超过两分钟，已经安全停止", "failureLabel": "每日总结"}
	if org {
		params["timeoutMessage"] = "Codex 整理超过两分钟，已经安全停止"
		params["failureLabel"] = "请求"
	}
	compact := wire(ctx)
	if obj(n.state["settings"])["aiMode"] == "codex" {
		var pretty bytes.Buffer
		_ = json.Indent(&pretty, compact, "", "  ")
		if org {
			params["prompt"] = string(sys) + "\n\n下面是本次上下文 JSON。请重点处理 captures 数组中的每一条 content：\n" + pretty.String() + "\n\n现在请整理 captures，输出符合 Schema 的 JSON。"
		} else {
			params["prompt"] = string(sys) + "\n\n下面是当天完整上下文 JSON：\n" + pretty.String() + "\n\n请返回当天的非流水账时间段总结。"
		}
	} else {
		intro := "请把下面当天完整上下文整理成非流水账的时间段总结。"
		if org {
			intro = "请整理下面 captures 中的可见工作内容。"
		}
		var spec bytes.Buffer
		if err := json.Compact(&spec, sch); err != nil {
			return nil, err
		}
		params["prompt"] = intro + "必须只返回一个 JSON 对象，字段、枚举值、必填项和嵌套结构严格遵循下面的 JSON Schema；不要输出 explanation、thinking、Markdown 或额外包装层。\n\nJSON Schema:\n" + spec.String() + "\n\n上下文：\n" + string(compact)
	}
	data, e := n.callProvider(params)
	if e != nil {
		return nil, e
	}
	if obj(n.state["settings"])["aiMode"] == "deepseek" {
		data = strings.TrimSpace(strings.TrimSuffix(jsonFence.ReplaceAllString(clean(data, 100000), ""), "```"))
	}
	var raw any
	if e = json.Unmarshal([]byte(data), &raw); e != nil {
		return nil, e
	}
	return unwrapAI(raw, key), nil
}
func finiteField(r row, k string) (float64, bool) {
	v, ok := r[k]
	if !ok {
		return 0, false
	}
	switch x := v.(type) {
	case nil:
		return 0, true
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	case string:
		x = strings.TrimSpace(x)
		if x == "" {
			return 0, true
		}
		f, e := strconv.ParseFloat(x, 64)
		return f, e == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case float64, int, int64:
		f := number(x)
		return f, !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}
func validateActions(r row) error {
	if _, ok := r["summary"].(string); !ok {
		return errors.New("AI 返回格式不符合任务整理要求，缺少 summary")
	}
	if _, ok := r["actions"].([]any); !ok {
		if _, ok = r["actions"].([]row); !ok {
			return errors.New("AI 返回缺少 actions 数组")
		}
	}
	if a, ok := r["actions"].([]any); ok && len(a) != len(rows(a)) {
		return errors.New("AI 返回了未知动作类型")
	}
	for _, a := range rows(r["actions"]) {
		if !oneOf(first(a["type"]), "task_create", "task_update", "decision", "achievement", "blocker", "note", "calendar_event") {
			return errors.New("AI 返回了未知动作类型")
		}
		if clean(a["title"], 20000) == "" {
			return errors.New("AI 动作缺少标题")
		}
		if _, ok := finiteField(a, "confidence"); !ok {
			return errors.New("AI 动作缺少置信度")
		}
		if _, ok := a["needsConfirmation"].(bool); !ok {
			return errors.New("AI 动作缺少确认标记")
		}
		a["userIntent"] = inferIntent(a)
		a["suggestedHandling"] = enum(first(a["suggestedHandling"]), "", "ask_user", "auto_apply", "record_only", "ignore")
		if v, ok := finiteField(a, "usefulness"); ok {
			a["usefulness"] = max(0, min(1, v))
		} else {
			delete(a, "usefulness")
		}
		a["confirmationQuestion"] = clean(a["confirmationQuestion"], 240)
		a["importance"] = enum(first(a["importance"]), "important", "not_important")
		a["urgency"] = enum(first(a["urgency"]), "not_urgent", "urgent")
		a["uncertaintyReason"] = clean(a["uncertaintyReason"], 500)
		if number(a["confidence"]) < .86 && a["uncertaintyReason"] == "" {
			a["uncertaintyReason"] = "AI 对该判断把握不足，需要用户确认"
		}
		if a["suggestedHandling"] != "" {
			a["needsConfirmation"] = a["suggestedHandling"] == "ask_user"
		}
		if a["type"] == "calendar_event" && clockMinutes(a["eventTime"]) < 0 {
			return errors.New("固定活动缺少有效的 eventTime")
		}
	}
	return nil
}

var socialChain = regexp.MustCompile("(?i)剧本杀|密室|桌游|吃饭|晚饭|午饭|KTV|唱K|唱歌|持续|吃完|之后|然后")

func reconcileChains(r row, cs []row) {
	for _, c := range cs {
		at, _ := time.Parse(time.RFC3339Nano, first(c["occurredAt"], isoNow()))
		es := chainEvents(first(c["content"]), at.Local())
		if len(es) == 0 {
			continue
		}
		actions := slices.DeleteFunc(rows(r["actions"]), func(a row) bool {
			return oneOf(first(a["type"]), "calendar_event", "task_create", "note") && socialChain.MatchString(first(a["title"])+" "+first(a["detail"])+" "+first(a["nextAction"]))
		})
		ss := []string{}
		for _, e := range es {
			actions = append(actions, calendarAction(e, true))
			ss = append(ss, first(e["eventTime"])+" "+meetingPrefix.ReplaceAllString(first(e["title"]), ""))
		}
		r["actions"] = actions
		r["summary"] = clean("已按连续活动整理："+strings.Join(ss, " → ")+"。"+first(r["summary"]), 500)
	}
}

var groundedSentences = regexp.MustCompile(`[^。！？!?；;]+[。！？!?；;]?`)
var ungrounded = regexp.MustCompile(`(?:新增|新记下|添加|记下|录入)[^。！？!?；;]{0,100}(?:待办|件事)|(?:给|为)[^。！？!?；;]{0,80}(?:补充|新增)[^。！？!?；;]{0,30}(?:待办)?笔记`)

func groundedSummary(value any, facts row) string {
	a := []string{}
	for _, s := range groundedSentences.FindAllString(clean(value, 1200), -1) {
		if s = strings.TrimSpace(s); s != "" && !ungrounded.MatchString(s) {
			a = append(a, s)
		}
	}
	for _, spec := range [][3]string{{"todayCompletedTodos", "今天实际完成的待办包括", "项"}, {"todayNewTodos", "今天新记下了", "件事"}} {
		rs := rows(facts[spec[0]])
		if len(rs) > 0 {
			s := spec[1] + titles(tail(rs, 3))
			if len(rs) > 3 {
				s += fmt.Sprintf("等 %d %s", len(rs), spec[2])
			}
			a = append(a, s+"。")
		}
	}
	rs := rows(facts["todayTodoNotes"])
	if len(rs) > 0 {
		ts := []string{}
		for _, r := range rs {
			ts = addUnique(ts, first(r["taskTitle"]))
		}
		a = append(a, fmt.Sprintf("今天还给%s补充了 %d 条待办笔记。", strings.Join(head(ts, 2), "、"), len(rs)))
	}
	return clean(strings.Join(a, ""), 420)
}
func jsString(r row, k string) string {
	v, ok := r[k]
	if !ok {
		return "undefined"
	}
	if v == nil {
		return "null"
	}
	return fmt.Sprint(v)
}
func parsePeriods(r row, date string, prior []row) ([]row, error) {
	if _, ok := r["periods"].([]any); !ok {
		return nil, errors.New("每日总结缺少 periods")
	}
	ps := []row{}
	for i, p := range head(rows(r["periods"]), 6) {
		var saved row
		if i < len(prior) {
			saved = prior[i]
		}
		clock := func(a, b any, def string) string {
			for _, v := range []any{a, b} {
				if clockPattern.MatchString(clean(v, 5)) {
					return clean(v, 5)
				}
			}
			return def
		}
		start := clock(p["startTime"], saved["startTime"], "00:00")
		end := clock(p["endTime"], saved["endTime"], start)
		if !oneOf(first(p["status"]), "completed", "in_progress", "blocked") {
			return nil, errors.New("每日总结包含未知状态")
		}
		v := row{"id": "period-" + date + "-llm-" + strconv.Itoa(i) + "-" + fingerprint(jsString(p, "startTime") + "|" + jsString(p, "title"))[:10], "date": date, "startTime": start, "endTime": end, "title": clean(p["title"], 120), "summary": clean(p["summary"], 420), "status": p["status"], "sourceEventIds": stringsOf(p["sourceEventIds"]), "sourceCaptureIds": stringsOf(p["sourceCaptureIds"])}
		for k, lim := range map[string]int{"outcomes": 5, "remaining": 4} {
			ls := []string{}
			for _, item := range stringsOf(p[k]) {
				if s := clean(item, 180); s != "" {
					ls = append(ls, s)
				}
			}
			v[k] = head(ls, lim)
		}
		if v["title"] != "" && v["summary"] != "" {
			ps = append(ps, v)
		}
	}
	return ps, nil
}
func (n *noteChange) synthesize(date string) row {
	d := n.refreshDiary(date)
	if obj(n.state["settings"])["aiMode"] == "rules" {
		return d
	}
	count := 0
	for _, c := range rows(n.state["captures"]) {
		if localDay(c["occurredAt"]) == date {
			count++
		}
	}
	run := n.aiRun("daily_timeline_synthesis", "daily-synthesis-v2", count)
	defer func() { run["finishedAt"] = isoNow() }()
	ctx := n.dailyContext(date)
	r, e := n.structuredAI("daily-synthesis", ctx)
	var ps []row
	if e == nil {
		ps, e = parsePeriods(r, date, rows(d["periods"]))
	}
	if e != nil {
		run["status"] = "fallback"
		run["error"] = clean(e.Error(), 1000)
		return d
	}
	d["summary"] = first(groundedSummary(r["daySummary"], obj(ctx["dailyFacts"])), d["summary"])
	d["periods"] = ps
	d["synthesisSource"] = "llm"
	d["synthesisUpdatedAt"] = isoNow()
	d["updatedAt"] = d["synthesisUpdatedAt"]
	run["status"] = "success"
	run["outputCount"] = len(ps)
	return d
}
