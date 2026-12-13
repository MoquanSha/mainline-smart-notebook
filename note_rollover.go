package main

import (
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

func deletedTodo(t row) bool {
	return first(t["trashedAt"], t["deletedAt"]) != "" || t["status"] == "removed"
}
func sortRank(r row) float64 {
	if n := number(r["sortRank"]); n > 0 {
		return n
	}
	return float64(millis(r["createdAt"]))
}
func todoLess(a, b row) bool {
	if (a["status"] == "planned") != (b["status"] == "planned") {
		return a["status"] == "planned"
	}
	if x, y := pinTier(a), pinTier(b); x != y {
		return x < y
	}
	if x, y := sortRank(a), sortRank(b); x != y {
		return x > y
	}
	if x, y := first(a["createdAt"]), first(b["createdAt"]); x != y {
		return x > y
	}
	return rowID(a) < rowID(b)
}
func (n *noteChange) legacyTodos() int {
	total := 0
	for _, r := range rows(n.state["dailyTasks"]) {
		if first(r["entryKind"]) == "" && strings.HasPrefix(rowID(r), "today-todo-") && first(r["carriedFromId"]) != "" {
			r["entryKind"] = "today_todo"
			r["source"] = first(r["source"], "carry_over")
			r["comments"] = rows(r["comments"])
			total++
		}
	}
	return total
}
func (n *noteChange) dedupeTodos(date string) int {
	rs := rows(n.state["dailyTasks"])
	groups := map[string][]row{}
	for _, t := range rs {
		if t["entryKind"] == "today_todo" && t["status"] == "planned" && t["date"] == date && t["source"] == "carry_over" && first(t["carriedFromId"]) != "" && !deletedTodo(t) {
			if root := todoLineage(t, rs); root != "" {
				groups[root] = append(groups[root], t)
			}
		}
	}
	total := 0
	for _, g := range groups {
		if len(g) < 2 {
			continue
		}
		sort.SliceStable(g, func(i, j int) bool {
			a, b := millis(g[i]["createdAt"]), millis(g[j]["createdAt"])
			if a == 0 {
				a = 1<<53 - 1
			}
			if b == 0 {
				b = 1<<53 - 1
			}
			if a != b {
				return a < b
			}
			return rowID(g[i]) < rowID(g[j])
		})
		for _, t := range g[1:] {
			continuity(t, g[0], n.now)
			t["status"] = "postponed"
			t["deferredTo"] = "duplicate_merged"
			t["deduplicatedIntoId"] = rowID(g[0])
			t["updatedAt"] = n.now
			unpin(t)
			total++
		}
	}
	return total
}
func (n *noteChange) rollover(date string) int {
	rs := rows(n.state["dailyTasks"])
	overdue := []row{}
	groups := map[string][]row{}
	for _, t := range rs {
		if t["entryKind"] != "today_todo" || t["deferredTo"] == "duplicate_merged" {
			continue
		}
		root := todoLineage(t, rs)
		groups[root] = append(groups[root], t)
		if !deletedTodo(t) && t["status"] == "planned" && first(t["date"]) < date {
			overdue = append(overdue, t)
		}
	}
	sort.SliceStable(overdue, func(i, j int) bool { return todoLess(overdue[i], overdue[j]) })
	roots := []string{}
	seen := map[string]bool{}
	for _, t := range overdue {
		r := todoLineage(t, rs)
		if !seen[r] {
			roots = append(roots, r)
			seen[r] = true
		}
	}
	rank := nextRank(rs, date) + float64(max(0, len(roots)-1))
	count := 0
	index := byID(rs)
	for _, root := range roots {
		family := groups[root]
		item := family[0]
		for _, r := range family[1:] {
			later := first(r["date"]) > first(item["date"])
			if r["date"] == item["date"] {
				rt, it := deletedTodo(r) || r["status"] == "done", deletedTodo(item) || item["status"] == "done"
				later = (rt && !it) || (rt == it && rowID(r) < rowID(item))
			}
			if later {
				item = r
			}
		}
		id := "today-todo-carry-" + sumText([]byte(root + "|" + date))[:24]
		target := index[id]
		if target == nil {
			for _, r := range family {
				if first(r["date"]) >= date {
					target = r
					break
				}
			}
		}
		if target == nil && first(item["date"]) < date && item["status"] == "planned" && !deletedTodo(item) {
			target = overlay(cloneRow(item), row{"id": id, "lineageId": root, "date": date, "source": "carry_over", "status": "planned", "carriedFromId": rowID(item), "rawInput": first(item["rawInput"], item["title"]), "planRationale": "从 " + first(item["date"]) + " 顺延", "createdAt": n.now, "updatedAt": n.now, "sortRank": rank, "version": 1})
			remove(target, "cloudVersion", "deferredTo", "completedAt")
			unpin(target)
			if item["pinned"] == true {
				target["pinned"] = true
				target["pinnedAt"] = first(item["pinnedAt"], n.now)
				if item["priorityPinned"] == true {
					target["priorityPinned"] = true
				}
			}
			unpin(item)
			rs = append(rs, target)
			index[id] = target
			rank--
			count++
		}
		for _, r := range family {
			if first(r["date"]) >= date || r["status"] != "planned" || deletedTodo(r) {
				continue
			}
			if target != nil && !deletedTodo(target) {
				continuity(r, target, n.now)
			}
			r["lineageId"] = root
			r["status"] = "postponed"
			r["deferredTo"] = "lineage_superseded"
			if target != nil {
				r["deferredTo"] = "tomorrow"
			}
			r["updatedAt"] = n.now
			unpin(r)
		}
	}
	n.state["dailyTasks"] = rs
	return count
}

var ignoredSuggestion = regexp.MustCompile(`继续|^(?:好|好的|确认|允许|可以)$|You are|system prompt|<INSTRUCTIONS>|# Files mentioned|[？?]|怎么|如何|为什么|能不能|可不可以|是什么|有没有|已经完成|已完成|完成了|做完了|不需要|不用|先不|网页|页面|网站|功能|按钮|UI|软件|版本|\.exe|代码|接口|部署`)
var assistantInstruction = regexp.MustCompile(`(?i)(?:你|Codex|AI).{0,10}(?:帮我|给我|修改|制作|更新|生成|检查)|(?:帮我|给我).{0,8}(?:做|改|更新|制作)|我(?:想|要|要求).{0,6}(?:你|Codex|AI)`)
var soon = regexp.MustCompile("今天|今日|今晚|现在|待会|一会")
var personalTodo = regexp.MustCompile(`我(?:今天|现在|待会|一会)?(?:要|得|需要|打算|计划|准备|必须)|今天.{0,12}(?:要|得|需要|准备|完成|必须)|记得|别忘了`)
var todoVerb = regexp.MustCompile("发送|联系|回复|报名|提交|检查|核对|整理|阅读|学习|复习|准备|购买|预约|填写|完成|写|看|找|去|打电话|发邮件")
var pressing = regexp.MustCompile("必须|截止|紧急|尽快|马上")

func suggestionScore(s string) int {
	s = clean(s, 500)
	l := textLength(s)
	if l < 5 || l > 220 || ignoredSuggestion.MatchString(s) || assistantInstruction.MatchString(s) {
		return 0
	}
	isSoon := soon.MatchString(s)
	if (strings.Contains(s, "明天") || strings.Contains(s, "后天")) && !isSoon {
		return 0
	}
	score := 0
	if isSoon || strings.Contains(s, "今早") {
		score += 3
	}
	if personalTodo.MatchString(s) {
		score += 3
	}
	if todoVerb.MatchString(s) {
		score += 2
	}
	if pressing.MatchString(s) {
		score++
	}
	return score
}
func localDay(v any) string {
	m := millis(v)
	if m == 0 {
		return ""
	}
	return time.UnixMilli(m).Local().Format("2006-01-02")
}
func (n *noteChange) suggestions() []row {
	dismissed := stringsOf(obj(n.state["meta"])["dismissedTodayTodoSuggestionIds"])
	used := map[string]bool{}
	for _, t := range rows(n.state["dailyTasks"]) {
		if t["entryKind"] == "today_todo" {
			used[first(t["sourceSuggestionId"])] = true
		}
	}
	captures := []row{}
	for _, c := range rows(n.state["captures"]) {
		if c["source"] == "codex" && c["kind"] == "user_prompt" && c["actionable"] != false && localDay(c["occurredAt"]) == n.today {
			captures = append(captures, c)
		}
	}
	sort.SliceStable(captures, func(i, j int) bool { return millis(captures[i]["occurredAt"]) > millis(captures[j]["occurredAt"]) })
	seen := map[string]bool{}
	out := []row{}
	for _, c := range captures {
		for _, t := range splitTodos(first(c["content"])) {
			score := suggestionScore(first(t["raw"]))
			if score < 7 {
				continue
			}
			title := first(t["title"])
			id := "todo-suggestion-" + fingerprint(rowID(c) + "|" + title)[:16]
			key := strings.ToLower(white.ReplaceAllString(title, ""))
			if seen[key] || used[id] || slices.Contains(dismissed, id) {
				continue
			}
			seen[key] = true
			out = append(out, row{"id": id, "captureId": rowID(c), "title": title, "evidence": clean(t["raw"], 240), "occurredAt": c["occurredAt"], "reason": "用户原话明确提到今天，并包含本人要执行的具体动作。", "score": score})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if number(a["score"]) != number(b["score"]) {
			return number(a["score"]) > number(b["score"])
		}
		return millis(a["occurredAt"]) > millis(b["occurredAt"])
	})
	out = out[:min(len(out), 3)]
	for _, r := range out {
		delete(r, "score")
	}
	return out
}
