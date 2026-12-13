package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
)

var secretPatterns = []struct {
	re    *regexp.Regexp
	value string
}{
	{regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}\b`), "[已遮盖的 OpenAI 密钥]"},
	{regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}\b`), "[已遮盖的 GitHub 令牌]"},
	{regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*`), "Bearer [已遮盖]"},
	{regexp.MustCompile(`(?i)((?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+`), "$1[已遮盖]"},
}

func redactContent(s string) string {
	s = clean(s, 20000)
	for _, rule := range secretPatterns {
		s = rule.re.ReplaceAllString(s, rule.value)
	}
	return s
}
func fingerprint(s string) string {
	hash := sha256.Sum256([]byte(white.ReplaceAllString(clean(s, 20000), " ")))
	return hex.EncodeToString(hash[:12])
}
func textLength(s string) int { return len(utf16.Encode([]rune(s))) }

var punctuation = regexp.MustCompile("[\\s\\p{Z}\\p{P}\\p{S}]+")

func bigrams(s string) map[[2]uint16]bool {
	units := utf16.Encode([]rune(punctuation.ReplaceAllString(strings.ToLower(clean(s, 300)), "")))
	grams := map[[2]uint16]bool{}
	if len(units) == 1 {
		grams[[2]uint16{units[0], 0}] = true
	}
	for i := 1; i < len(units); i++ {
		grams[[2]uint16{units[i-1], units[i]}] = true
	}
	return grams
}
func similarTask(tasks []row, title string) (row, float64) {
	target := bigrams(title)
	var best row
	var score float64
	for _, t := range tasks {
		if oneOf(textOf(t["status"]), "done", "archived") {
			continue
		}
		other := bigrams(textOf(t["title"]))
		overlap := 0
		for g := range target {
			if other[g] {
				overlap++
			}
		}
		if overlap == 0 {
			continue
		}
		s := 2 * float64(overlap) / float64(len(target)+len(other))
		if s >= 0.56 && s > score {
			best = t
			score = s
		}
	}
	return best, score
}
func (n *noteChange) addEvent(kind, title, detail, source, taskID, captureID string) row {
	ev := row{"id": makeID("event"), "kind": first(kind, "note"), "title": first(clean(title, 180), "新增一条工作记录"), "detail": clean(detail, 1600), "occurredAt": n.now, "source": first(source, "ai"), "taskId": taskID, "captureId": captureID}
	n.state["timeline"] = append(rows(n.state["timeline"]), ev)
	d := n.day()
	d["eventIds"] = append(stringsOf(d["eventIds"]), rowID(ev))
	return ev
}

var captureFirstSentence = regexp.MustCompile("[。！？\\n]")

func (n *noteChange) captureAdd() error {
	b := n.body
	source := enum(first(b["source"]), "manual", "import", "codex", "wechat_official", "wecom")
	content := clean(b["content"], 20000)
	if obj(n.state["settings"])["redactSecrets"] == true {
		content = redactContent(content)
	}
	id := clean(b["id"], 160)
	if id == "" {
		id = makeID("capture")
	}
	c := row{"id": id, "source": source, "kind": "note", "content": content, "occurredAt": n.now, "sessionId": "", "turnId": "", "cwd": n.extra["root"], "status": "unprocessed", "messageId": "", "contentHash": fingerprint(textOf(b["content"])), "actionable": true, "updatedAt": n.now, "version": 1}
	if source != "codex" {
		c["entryKind"] = "journal_entry"
		c["journalDate"] = n.now[:10]
	}
	if source == "import" {
		c["kind"] = "import"
	}
	initializeJournal(c)
	n.label = "新增一条原始记录"
	n.state["captures"] = append(rows(n.state["captures"]), c)
	ev := n.addEvent("capture", clean(content, 72), "原文已经保留，等待结合长期任务整理。", source, "", id)
	ids := []string{id}
	n.link("timeline", rowID(ev), ids)
	line := captureFirstSentence.Split(content, 2)[0]
	tasks := rows(n.state["tasks"])
	switch first(b["intent"], "note") {
	case "favorite":
		c["favoritedAt"] = n.now
		delete(c, "hiddenAt")
		c["status"] = "processed"
	case "note":
		c["status"] = "processed"
	case "update":
		if t := byID(tasks)[textOf(b["taskId"])]; t != nil {
			t["nextAction"] = content
			t["updatedAt"] = n.now
			t["lastActivityAt"] = n.now
			t["version"] = max(1, number(t["version"])) + 1
			s := stringsOf(t["sourceCaptureIds"])
			if !slices.Contains(s, id) {
				t["sourceCaptureIds"] = append(s, id)
			}
			n.link("task", rowID(t), ids)
			c["status"] = "processed"
		}
	case "today":
		d := row{"id": makeID("daily-task"), "date": n.today, "title": clean(line, 160), "description": content, "source": "manual", "relatedTaskId": "", "estimatedMinutes": max(15, min(480, minutesOr(b["estimatedMinutes"], 60))), "tier": "normal", "priority": "normal", "status": "planned", "completionCriteria": content, "suggestedStartTime": "", "requiresConfirmation": false, "sourceCaptureIds": ids}
		n.state["dailyTasks"] = append(rows(n.state["dailyTasks"]), d)
		n.link("daily_task", rowID(d), ids)
		c["status"] = "processed"
	case "long_term":
		title := first(clean(line, 120), "新的长期任务")
		if t, score := similarTask(tasks, title); t != nil {
			p := proposalFrom(row{"type": "task_update", "title": t["title"], "detail": content, "taskId": rowID(t), "project": t["project"], "owner": t["owner"], "priority": t["priority"], "importance": t["importance"], "urgency": t["urgency"], "progress": t["progress"], "nextAction": content, "why": "手动输入与已有任务相似，等待确认后更新。", "confidence": score, "needsConfirmation": true, "uncertaintyReason": "可能属于已有长期任务"}, ids, n.now)
			p["before"] = t
			n.state["proposals"] = append([]row{p}, rows(n.state["proposals"])...)
			n.link("proposal", rowID(p), ids)
		} else {
			st := step(row{"title": content, "owner": "me", "estimatedMinutes": 60}, 0, true)
			t := row{"id": makeID("task"), "title": title, "description": content, "project": "未分类", "owner": "me", "priority": "normal", "importance": "important", "urgency": "not_urgent", "status": "active", "progress": 0, "progressType": "checklist", "currentStage": "planning", "startDate": "", "dueDate": "", "estimatedMinutes": 60, "nextAction": st["title"], "steps": []row{st}, "currentStepId": rowID(st), "why": content, "completionCriteria": st["title"], "createdAt": n.now, "updatedAt": n.now, "lastActivityAt": n.now, "completedAt": "", "sourceCaptureIds": ids}
			n.state["tasks"] = append(tasks, normalizeTask(t, n.now))
			n.link("task", rowID(t), ids)
		}
		c["status"] = "processed"
	}
	return nil
}
func minutesOr(v any, fallback float64) float64 {
	n := number(v)
	if n == 0 {
		return fallback
	}
	return n
}
func (n *noteChange) importData() {
	b := n.body
	n.label = "导入：" + first(clean(b["filename"], 120), "外部内容")
	text := clean(b["text"], 1000000)
	var parsed row
	_ = json.Unmarshal([]byte(text), &parsed)
	if imported, ok := parsed["tasks"].([]any); ok {
		tasks := rows(n.state["tasks"])
		for _, r := range rows(imported) {
			if first(r["title"]) == "" || slices.ContainsFunc(tasks, func(t row) bool { return t["id"] == r["id"] || t["title"] == r["title"] }) {
				continue
			}
			t := row{"id": first(r["id"], makeID("task")), "title": clean(r["title"], 180), "project": first(clean(r["project"], 80), "导入内容"), "owner": enum(first(r["owner"]), "me", "ai", "both"), "priority": enum(first(r["priority"]), "normal", "high", "low"), "status": enum(first(r["status"]), "active", "done"), "progress": max(0, min(100, number(r["progress"]))), "startDate": clean(r["startDate"], 10), "dueDate": clean(r["dueDate"], 10), "estimatedMinutes": max(0, min(1440, minutesOr(r["estimatedMinutes"], 60))), "nextAction": clean(r["nextAction"], 240), "steps": rows(r["steps"]), "currentStepId": clean(r["currentStepId"], 160), "why": first(clean(r["why"], 500), "从旧版数据导入。"), "createdAt": first(r["createdAt"], n.now), "updatedAt": first(r["updatedAt"], n.now), "completedAt": first(r["completedAt"]), "sourceCaptureIds": []string{}}
			tasks = append(tasks, normalizeTask(t, n.now))
		}
		n.state["tasks"] = tasks
		n.addEvent("note", fmt.Sprintf("导入 %d 项旧版任务", len(imported)), "采用合并方式，没有覆盖当前数据。", "import", "", "")
	} else {
		if obj(n.state["settings"])["redactSecrets"] == true {
			text = redactContent(text)
		}
		c := row{"id": makeID("capture"), "entryKind": "journal_entry", "source": "import", "kind": "import", "content": text, "occurredAt": n.now, "sessionId": "", "turnId": "", "cwd": n.extra["root"], "status": "unprocessed"}
		n.state["captures"] = append(rows(n.state["captures"]), c)
		n.addEvent("capture", "导入："+first(clean(b["filename"], 80), "聊天记录"), "原始内容已保存，等待 AI 识别其中的计划和进展。", "import", "", rowID(c))
	}
}
