package main

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

var concisePrefixes = []*regexp.Regexp{regexp.MustCompile(`^(?:我(?:今天|最近|这周|之后)?(?:要|想|得|会|准备|需要)|就是|然后|还有|目前|大概|可能|应该|帮我|请你)\s*`), regexp.MustCompile(`^(?:今天|明天|下午|晚上|上午|这周)[^，。；;！!？?]{0,16}(?:要|得|会|安排|需要)\s*`), regexp.MustCompile(`[，。；;！!？?].*$`)}
var organizeChunks = regexp.MustCompile(`\r?\n+|[。！？；]+`)
var chunkPrefix = regexp.MustCompile(`^[-*\d.\s]+`)
var taskParts = regexp.MustCompile("[的与和]")
var doneText = regexp.MustCompile("已经完成|做完了|已完成|完成了")
var blockedText = regexp.MustCompile("卡住|阻塞|做不了|无法|失败")
var decisionText = regexp.MustCompile("决定|确定|改成|不再|采用")
var planText = regexp.MustCompile("我(?:今天|最近|这周|之后)?要|我得|我会|我们要|需要|准备|计划|打算|应该|接下来")
var aiOwner = regexp.MustCompile(`(?i)交给\s*AI|让\s*AI|AI\s*(准备|整理|搜索|生成)`)
var bothOwner = regexp.MustCompile(`(?i)AI.+(我|自己)|(我|自己).+AI`)
var percentText = regexp.MustCompile(`(\d{1,3})\s*%`)
var importantText = regexp.MustCompile("必须|重要|优先")

func conciseTitle(s string) string {
	s = clean(s, 300)
	for _, re := range concisePrefixes {
		s = re.ReplaceAllString(s, "")
	}
	return first(clean(white.ReplaceAllString(s, " "), 32), "新的待办")
}
func calendarAction(e row, chain bool) row {
	a := overlay(e, row{"type": "calendar_event", "taskId": "", "project": "个人安排", "owner": "me", "priority": "high", "importance": "important", "urgency": "urgent", "progress": 0, "dueDate": e["eventDate"], "startDate": e["eventDate"], "estimatedMinutes": number(e["leadMinutes"]) + number(e["preparationMinutes"]), "steps": []row{}, "why": "原文包含明确活动时间和提前出发要求，应直接进入当天时间线，而不是只保存成普通工作记录。", "confidence": 0.98, "needsConfirmation": e["needsConfirmation"] == true, "uncertaintyReason": first(e["uncertaintyReason"])})
	if e["needsConfirmation"] == true {
		a["confidence"] = .78
	}
	if chain {
		a["why"] = "这是用户按先后关系说明的连续活动，应保留为连续时间块，而不是拆成数条普通待办。"
		remove(a, "leadMinutes")
		a["estimatedMinutes"] = 0
	} else if first(a["uncertaintyReason"]) == "" && number(e["eventDurationMinutes"]) == 0 {
		a["uncertaintyReason"] = "活动结束时间未提供，只把开始时间作为固定时间点。"
	}
	return a
}
func (n *noteChange) localOrganizer(captures []row) row {
	actions := []row{}
	for _, c := range captures {
		base, _ := time.Parse(time.RFC3339Nano, first(c["occurredAt"], n.now))
		base = base.Local()
		content := first(c["content"])
		if events := temporalEvents(content, base); len(events) > 0 {
			for _, e := range events {
				actions = append(actions, calendarAction(e, false))
			}
			continue
		}
		count := 0
		for _, chunk := range organizeChunks.Split(content, -1) {
			chunk = strings.TrimSpace(chunkPrefix.ReplaceAllString(chunk, ""))
			if textLength(chunk) < 4 {
				continue
			}
			count++
			if count > 6 {
				break
			}
			var matched row
			for _, t := range rows(n.state["tasks"]) {
				if t["status"] != "active" {
					continue
				}
				title := first(t["title"])
				if strings.Contains(chunk, truncate(title, 6)) || slices.ContainsFunc(taskParts.Split(title, -1), func(p string) bool { return textLength(p) >= 4 && strings.Contains(chunk, p) }) {
					matched = t
					break
				}
			}
			due := dateIn(chunk, base)
			done, blocked := doneText.MatchString(chunk), blockedText.MatchString(chunk)
			m := percentText.FindStringSubmatch(chunk)
			a := row{"detail": chunk, "taskId": rowID(matched), "project": first(matched["project"]), "owner": first(matched["owner"], "me"), "priority": first(matched["priority"], "normal"), "progress": 0, "dueDate": "", "startDate": "", "estimatedMinutes": 0, "nextAction": "", "steps": []row{}, "needsConfirmation": false}
			switch {
			case matched != nil && (done || blocked || m != nil):
				a["type"] = "task_update"
				a["title"] = matched["title"]
				a["nextAction"] = matched["nextAction"]
				if blocked {
					a["type"] = "blocker"
					a["title"] = "任务出现阻塞：" + first(matched["title"])
					a["nextAction"] = "先明确卡住的具体一步，再决定继续方式"
				}
				if m != nil {
					a["progress"] = min(100, number(m[1]))
				} else if done {
					a["progress"] = 100
				}
				a["estimatedMinutes"] = matched["estimatedMinutes"]
				a["dueDate"] = due
				a["why"] = "这段内容明确更新了已有任务的状态。"
				a["confidence"] = .9
				a["needsConfirmation"] = done || due != ""
			case planText.MatchString(chunk):
				title := conciseTitle(chunk)
				owner := "me"
				if bothOwner.MatchString(chunk) {
					owner = "both"
				} else if aiOwner.MatchString(chunk) {
					owner = "ai"
				}
				a["type"] = "task_create"
				a["taskId"] = ""
				a["title"] = title
				a["project"] = "未分类"
				a["owner"] = owner
				a["priority"] = "normal"
				if importantText.MatchString(chunk) {
					a["priority"] = "high"
				}
				a["dueDate"] = due
				a["estimatedMinutes"] = 60
				a["nextAction"] = title
				a["steps"] = []row{{"title": title, "owner": owner, "startDate": "", "dueDate": due, "estimatedMinutes": 60}}
				a["why"] = "原文明确表达了接下来需要推进的事情。"
				a["confidence"] = .88
				if due != "" {
					a["confidence"] = .84
				}
				a["needsConfirmation"] = due != ""
			default:
				a["type"] = "note"
				a["title"] = truncate(chunk, 68)
				a["why"] = "保留为可追溯的工作记录。"
				a["confidence"] = .8
				if decisionText.MatchString(chunk) {
					a["type"] = "decision"
					a["why"] = "这段内容记录了一个明确决定。"
					a["confidence"] = .86
				}
			}
			actions = append(actions, a)
		}
	}
	events, tasks, progress := 0, 0, 0
	clock := ""
	for _, a := range actions {
		switch a["type"] {
		case "calendar_event":
			if events == 0 {
				clock = first(a["eventTime"])
			}
			events++
		case "task_create", "task_update":
			tasks++
		case "achievement", "decision", "blocker":
			progress++
		}
	}
	parts := []string{}
	if events > 0 {
		s := fmt.Sprintf("已识别 %d 项时间安排", events)
		if clock != "" {
			s += "，最早从 " + clock + " 开始"
		}
		parts = append(parts, s)
	}
	if tasks > 0 {
		parts = append(parts, fmt.Sprintf("整理出 %d 条需要推进的事项", tasks))
	}
	if progress > 0 {
		parts = append(parts, fmt.Sprintf("保留了 %d 条进展或决定", progress))
	}
	summary := "已保留原文，暂未识别出需要排期的事项。"
	if len(parts) > 0 {
		summary = clean(strings.Join(parts, "；")+"。", 240)
	}
	return row{"summary": summary, "actions": head(actions, 10)}
}
func reviewAction(a row, captures []row) row {
	content := []string{first(a["title"]), first(a["detail"])}
	onlyCodex := len(captures) > 0
	for _, c := range captures {
		content = append(content, first(c["content"]))
		onlyCodex = onlyCodex && c["source"] == "codex"
	}
	text := clean(strings.Join(content, " "), 5000)
	intent := first(a["userIntent"])
	if intent == "" {
		intent = inferIntent(overlay(a, row{"detail": strings.Join(content[1:], " ")}))
	}
	k := first(a["type"])
	score := .55
	if oneOf(k, "task_create", "task_update") {
		score = .72
	} else if k == "calendar_event" {
		score = .82
	}
	if v, ok := a["usefulness"]; ok {
		score = max(0, min(1, number(v)))
	}
	human := personalAction.MatchString(text)
	if human {
		score += .12
	}
	if first(a["dueDate"], a["eventDate"], a["eventTime"]) != "" {
		score += .08
	}
	if textLength(clean(a["nextAction"], 20000)) >= 6 {
		score += .05
	}
	if question.MatchString(text) && !human {
		score -= .45
	}
	if onlyCodex && product.MatchString(text) && delegated.MatchString(text) && !human {
		score -= .6
	}
	score = min(1, max(0, score))
	handling, reason := "ignore", ""
	switch {
	case intent == "question":
		reason = "这是问题，不是用户承诺执行的任务"
	case intent == "product_instruction":
		reason = "这是给 AI 或产品的工作指令，不是个人任务"
	case intent == "cancelled":
		reason = "原文表达了取消或暂不处理"
	case oneOf(k, "decision", "achievement", "blocker", "note"):
		reason = "记录价值不足，原文已保留"
		if score >= .4 {
			handling, reason = "record_only", "明确事实自动进入历史，不需要审批"
		}
	case k == "calendar_event":
		if first(a["eventDate"]) != "" && first(a["eventTime"]) != "" && a["needsConfirmation"] != true && number(a["confidence"]) >= .88 {
			handling = "auto_apply"
		} else if score >= .65 {
			handling = "ask_user"
		} else {
			reason = "活动信息不足以形成可靠安排"
		}
	case oneOf(k, "task_create", "task_update"):
		if score >= .65 && number(a["confidence"]) >= .5 {
			handling = "ask_user"
		} else {
			reason = "不像值得写入正式任务系统的明确行动"
		}
	default:
		reason = "未识别为可用的工作信息"
	}
	ask := ""
	if handling == "ask_user" {
		ask = first(clean(a["confirmationQuestion"], 240), clean(a["uncertaintyReason"], 240), "是否把这项高价值变化写入正式任务？")
	}
	return row{"userIntent": intent, "suggestedHandling": handling, "usefulness": score, "confirmationQuestion": ask, "filterReason": reason}
}
func (n *noteChange) organizeResult() {
	ids := stringsOf(n.body["ids"])
	captures := []row{}
	lookup := byID(rows(n.state["captures"]))
	for _, id := range ids {
		if c := lookup[id]; c != nil {
			captures = append(captures, c)
		}
	}
	result := obj(n.body["result"])
	actions := rows(result["actions"])
	if len(captures) == 1 && first(captures[0]["journalTitleUpdatedAt"]) == "" {
		best, score := "", -101
		for _, a := range actions {
			if v := titleCandidate(first(a["title"])); v != "" && titleScore(v) > score {
				best = v
				score = titleScore(v)
			}
		}
		if best != "" {
			c := captures[0]
			if oneOf(best, "标题", "新标题", "记录", "笔记", "想法", "随手记", "灵光一现", "未命名灵光") {
				best = inferTitle(c)
			}
			c["journalTitle"] = shortenTitle(best)
			c["journalTitleSource"] = enum(first(obj(n.state["settings"])["aiMode"]), "rules", "codex", "deepseek")
			c["updatedAt"] = n.now
			c["version"] = number(c["version"]) + 1
		}
	}
	tasks := rows(n.state["tasks"])
	prepared, review := []row{}, []row{}
	for _, a := range actions {
		p := proposalFrom(a, ids, n.now)
		p["estimatedMinutes"] = max(0, min(1440, number(a["estimatedMinutes"])))
		if p["type"] == "task_create" {
			if t, score := similarTask(tasks, first(p["title"])); t != nil {
				p["type"] = "task_update"
				p["taskId"] = rowID(t)
				p["title"] = t["title"]
				p["before"] = cloneRow(t)
				p["requiresConfirmation"] = true
				p["uncertaintyReason"] = fmt.Sprintf("与已有任务相似度 %.0f%%，建议更新已有任务而不是重复创建", math.Round(score*100))
			}
		} else if t := byID(tasks)[first(p["taskId"])]; t != nil {
			p["before"] = cloneRow(t)
		}
		p = overlay(p, reviewAction(p, captures))
		p["requiresConfirmation"] = p["suggestedHandling"] == "ask_user"
		prepared = append(prepared, p)
		if p["requiresConfirmation"] == true {
			review = append(review, p)
		}
	}
	sort.SliceStable(review, func(i, j int) bool {
		l, r := review[i], review[j]
		if number(l["usefulness"]) != number(r["usefulness"]) {
			return number(l["usefulness"]) > number(r["usefulness"])
		}
		return number(l["confidence"]) > number(r["confidence"])
	})
	for _, p := range review[min(3, len(review)):] {
		p["suggestedHandling"] = "ignore"
		p["requiresConfirmation"] = false
		p["filterReason"] = "同一次整理只保留最值得决策的三条建议"
	}
	nr, na := 0, 0
	for _, p := range prepared {
		if p["suggestedHandling"] == "ignore" {
			p["status"] = "filtered"
		}
		n.state["proposals"] = append([]row{p}, rows(n.state["proposals"])...)
		n.link("proposal", rowID(p), ids)
		if oneOf(first(p["suggestedHandling"]), "auto_apply", "record_only") {
			n.applyProposal(p, true)
			na++
			if p["type"] == "calendar_event" {
				n.previewReason = "检测到明确时间的活动，已为你生成一份避开该活动的新版今日安排。"
			}
		}
		if p["suggestedHandling"] == "ask_user" && p["status"] == "pending" {
			nr++
		}
	}
	for _, c := range captures {
		c["status"] = "processed"
	}
	parts := []string{}
	if first(result["summary"]) != "" {
		parts = append(parts, first(result["summary"]))
	}
	if nr > 0 {
		parts = append(parts, fmt.Sprintf("%d 条重要变化待确认。", nr))
	}
	if na > 0 {
		parts = append(parts, fmt.Sprintf("%d 条明确记录已自动归档。", na))
	}
	d := n.day()
	d["summary"] = first(clean(strings.Join(parts, " "), 240), d["summary"])
}
