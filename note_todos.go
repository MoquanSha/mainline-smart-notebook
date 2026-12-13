package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

func makeID(prefix string) string {
	suffix, err := rand.Int(rand.Reader, big.NewInt(2176782336)) // 36^6, as in 1.1.61's six-character IDs.
	if err != nil {
		panic(err)
	}
	return fmt.Sprintf("%s-%d-%06s", prefix, time.Now().UnixMilli(), strconv.FormatInt(suffix.Int64(), 36))
}
func clean(v any, n int) string {
	return truncate(strings.TrimSpace(strings.ReplaceAll(textOf(v), "\x00", "")), n)
}

var titleRules = []*regexp.Regexp{
	regexp.MustCompile(`^[\s\p{Z}•*#-]+`), regexp.MustCompile(`^我\s*(?:今天|今日|现在|待会|一会)\s*(?:要|得|需要|想|打算|计划|准备|必须)?\s*`),
	regexp.MustCompile(`^(?:今天|今日)\s*(?:我\s*)?(?:要|得|需要|想|必须)?\s*`), regexp.MustCompile(`^(?:然后|接着|另外|还有|其次)\s*`),
	regexp.MustCompile(`^(?:我\s*)?(?:还?要|得|需要|想|打算|计划|准备|必须)\s*`), regexp.MustCompile(`[。！!；;]+$`)}
var white = regexp.MustCompile(`[\s\p{Z}]+`)

func polishTitle(s string) string {
	raw := clean(s, 240)
	s = raw
	for _, r := range titleRules {
		s = r.ReplaceAllString(s, "")
	}
	return first(strings.TrimSpace(white.ReplaceAllString(s, " ")), raw)
}

var sentenceEnd = regexp.MustCompile(`([。！？；;])\s*`)
var clauses = regexp.MustCompile(`\n+|(?:，|,)?\s*(?:另外|还有|其次|接着|然后|我还要)\s*`)
var titleKey = regexp.MustCompile(`[\s\p{Z}，,。.!！]+`)
var urgentPattern = regexp.MustCompile(`紧急|尽快|今天必须|今日必须|截止|马上|优先处理|优先完成|第一时间|最重要|务必`)
var unhurried = regexp.MustCompile(`不急|不着急|不用急|不紧急|无需优先|不用优先`)

var multiOrdinal = regexp.MustCompile(`(?:^|[\s\p{Z}，,。！？；;])(?:第[一二三四五六七八九十\d]+(?:件事|件|个|条|步|点)(?:是)?[：:、，,\s]*|(?:第[一二三四五六七八九十\d]+|首先|其次|最后)(?:是)?[：:、，,\s]+)`)
var multiClauses = regexp.MustCompile(`\n+|(?:，|,|、)?\s*(?:另外|还有|其次|接着|然后|我还要|还要|顺便|同时|以及|并且|最后再)\s*`)
var multiZaiSplit = regexp.MustCompile(`(?:，|,|[\s\p{Z}]+)再(去|把|给|帮|看|查|检查|写|改|发|买|约|整理|联系|提交|处理|确认|拿|取|做|修|补|问|打|洗|收)`)
var multiTimeBlock = regexp.MustCompile(`(?:^|[\s\p{Z}，,]+)((?:今天|明天|后天)?(?:早上|早晨|上午|中午|下午|傍晚|晚上|今晚|明早|待会|一会儿))`)
var multiCommaSplit = regexp.MustCompile(`\s*[，,]\s*`)
var multiEnumSplit = regexp.MustCompile(`\s*、\s*`)
var multiActionVerb = regexp.MustCompile(`(?i)买|取|拿|寄|写|改|修|补|发|回|看|查|测|跑|做|约|洗|打扫|收拾|整理|联系|提交|确认|准备|检查|复现|更新|部署|打包|上传|下载|备份|核对|报销|缴费|理发|剪发|锻炼|健身|跑步|开会|讨论|同步|沟通|安排|处理|跟进|完成|推进|复习|刷题|投递|面试|套磁|导出|打印|预约|订|退|换|还|交|填|学|背|读|听|练|画|剪|拍|录|删|清|问|告诉|通知|提醒|去|到|fix|update|send|buy|check|write|review|build|deploy|test|call|email|read|clean`)
var multiSpokenHint = regexp.MustCompile(`顺便|以及|并且|同时|还要|然后|还有|另外|其次|接着|上午|下午|晚上|中午|今晚|明早|，|,|、|；|;|。|！|？|\n`)

// insertLineBeforeListNumbers inserts a newline before list item markers like "1. ", "2、", "3)", "(1)"
// while leaving decimal/version numbers like "2.1" or "v1.1.63" untouched.
func insertLineBeforeListNumbers(input string) string {
	runes := []rune(input)
	n := len(runes)
	var b strings.Builder
	b.Grow(len(input) + 16)
	isBoundary := func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune("，,；;。！？!?：:", r)
	}
	for i := 0; i < n; {
		atStart := i == 0 || isBoundary(runes[i-1])
		if atStart {
			// Match "(1)" or "（1）"
			if (runes[i] == '(' || runes[i] == '（') && i+2 < n && runes[i+1] >= '0' && runes[i+1] <= '9' {
				j := i + 1
				for j < n && j-i <= 2 && runes[j] >= '0' && runes[j] <= '9' {
					j++
				}
				if j < n && (runes[j] == ')' || runes[j] == '）') {
					if i > 0 {
						b.WriteRune('\n')
					}
					j++
					for j < n && (runes[j] == ' ' || runes[j] == '\t' || runes[j] == '\u3000') {
						j++
					}
					i = j
					continue
				}
			}
			// Match "1." / "1、" / "1)" / "1）" (1-2 digits), skipping decimals like "2.1"
			if runes[i] >= '0' && runes[i] <= '9' {
				j := i
				for j < n && j-i < 2 && runes[j] >= '0' && runes[j] <= '9' {
					j++
				}
				if j < n && strings.ContainsRune(".、)）", runes[j]) {
					isDecimal := runes[j] == '.' && j+1 < n && runes[j+1] >= '0' && runes[j+1] <= '9'
					if !isDecimal {
						if i > 0 {
							b.WriteRune('\n')
						}
						j++
						for j < n && (runes[j] == ' ' || runes[j] == '\t' || runes[j] == '\u3000') {
							j++
						}
						i = j
						continue
					}
				}
			}
		}
		b.WriteRune(runes[i])
		i++
	}
	return b.String()
}

func splitTodos(input string) []row {
	input = strings.ReplaceAll(strings.ReplaceAll(clean(input, 4000), "\r\n", "\n"), "\r", "\n")
	input = insertLineBeforeListNumbers(input)
	input = sentenceEnd.ReplaceAllString(input, "${1}\n")
	out := []row{}
	seen := map[string]bool{}
	count := 0
	for _, s := range clauses.Split(input, -1) {
		s = strings.TrimSpace(titleRules[5].ReplaceAllString(titleRules[0].ReplaceAllString(s, ""), ""))
		if len(utf16.Encode([]rune(s))) < 2 {
			continue
		}
		count++
		if count > 20 {
			break
		}
		title := polishTitle(s)
		key := strings.ToLower(titleKey.ReplaceAllString(title, ""))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, row{"raw": s, "title": title})
		if len(out) == 12 {
			break
		}
	}
	return out
}

func splitTodoSingle(input string) []row {
	raw := strings.ReplaceAll(strings.ReplaceAll(clean(input, 4000), "\r\n", "\n"), "\r", "\n")
	if raw == "" {
		return []row{}
	}
	lines := []string{}
	for _, line := range strings.Split(raw, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			lines = append(lines, t)
		}
	}
	if len(lines) == 0 {
		return []row{}
	}
	joined := strings.Join(lines, " ")
	title := polishTitle(joined)
	if title == "" {
		title = clean(joined, 240)
	}
	return []row{{"raw": raw, "title": title}}
}

func splitSegmentOnTimeBlocks(seg string) []string {
	locs := multiTimeBlock.FindAllStringSubmatchIndex(seg, -1)
	if len(locs) < 2 {
		return []string{seg}
	}
	parts := []string{}
	prev := 0
	for idx, loc := range locs {
		start := loc[2] // start of the time phrase group
		if idx == 0 {
			if prefix := strings.TrimSpace(strings.TrimRight(seg[:loc[0]], "，, ")); utf8.RuneCountInString(prefix) >= 3 {
				parts = append(parts, prefix)
			}
			prev = start
			continue
		}
		if piece := strings.TrimSpace(strings.TrimRight(seg[prev:loc[0]], "，, ")); piece != "" {
			parts = append(parts, piece)
		}
		prev = start
	}
	if tail := strings.TrimSpace(seg[prev:]); tail != "" {
		parts = append(parts, tail)
	}
	if len(parts) < 2 {
		return []string{seg}
	}
	return parts
}

func splitSegmentOnCommasOrEnum(seg string) []string {
	commaParts := []string{}
	for _, p := range multiCommaSplit.Split(seg, -1) {
		if t := strings.TrimSpace(p); t != "" {
			commaParts = append(commaParts, t)
		}
	}
	if len(commaParts) >= 2 {
		verbHits := 0
		allValid := true
		for _, p := range commaParts {
			rc := utf8.RuneCountInString(p)
			if rc < 2 {
				allValid = false
				break
			}
			if multiActionVerb.MatchString(p) {
				verbHits++
			}
		}
		if allValid && (verbHits >= 2 || (len(commaParts) >= 3 && verbHits >= 1)) {
			out := []string{}
			for _, p := range commaParts {
				out = append(out, splitSegmentOnEnum(p)...)
			}
			return out
		}
	}
	return splitSegmentOnEnum(seg)
}

func splitSegmentOnEnum(seg string) []string {
	enumParts := []string{}
	for _, p := range multiEnumSplit.Split(seg, -1) {
		if t := strings.TrimSpace(p); t != "" {
			enumParts = append(enumParts, t)
		}
	}
	if len(enumParts) < 2 {
		return []string{seg}
	}
	verbHits := 0
	for _, p := range enumParts {
		if utf8.RuneCountInString(p) < 3 {
			return []string{seg}
		}
		if multiActionVerb.MatchString(p) {
			verbHits++
		}
	}
	if verbHits >= 2 {
		return enumParts
	}
	return []string{seg}
}

func splitTodosMultiRules(input string) []row {
	raw := strings.ReplaceAll(strings.ReplaceAll(clean(input, 4000), "\r\n", "\n"), "\r", "\n")
	if raw == "" {
		return []row{}
	}
	s := insertLineBeforeListNumbers(raw)
	s = multiOrdinal.ReplaceAllString(s, "\n")
	s = sentenceEnd.ReplaceAllString(s, "${1}\n")
	s = multiZaiSplit.ReplaceAllString(s, "\n$1")
	out := []row{}
	seen := map[string]bool{}
	count := 0
	for _, base := range multiClauses.Split(s, -1) {
		base = strings.TrimSpace(base)
		if base == "" {
			continue
		}
		for _, tb := range splitSegmentOnTimeBlocks(base) {
			for _, part := range splitSegmentOnCommasOrEnum(tb) {
				part = strings.TrimSpace(titleRules[5].ReplaceAllString(titleRules[0].ReplaceAllString(part, ""), ""))
				part = strings.Trim(part, "，,、 ")
				if len(utf16.Encode([]rune(part))) < 2 {
					continue
				}
				count++
				if count > 24 {
					break
				}
				title := polishTitle(part)
				key := strings.ToLower(titleKey.ReplaceAllString(title, ""))
				if key == "" || seen[key] {
					continue
				}
				seen[key] = true
				out = append(out, row{"raw": part, "title": title})
				if len(out) == 12 {
					return out
				}
			}
		}
	}
	if len(out) == 0 {
		return splitTodoSingle(raw)
	}
	return out
}

func shouldUseAISplit(input string, ruleItems []row) bool {
	trimmed := strings.TrimSpace(input)
	totalRunes := utf8.RuneCountInString(trimmed)
	if totalRunes < 10 {
		return false
	}
	lines := []string{}
	maxLineRunes := 0
	for _, line := range strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n") {
		if t := strings.TrimSpace(line); t != "" {
			lines = append(lines, t)
			if rc := utf8.RuneCountInString(t); rc > maxLineRunes {
				maxLineRunes = rc
			}
		}
	}
	// If already a neat multi-line list of short standalone lines, local split is instant and accurate.
	if len(lines) >= 2 && maxLineRunes <= 20 && len(ruleItems) == len(lines) {
		return false
	}
	// Continuous spoken text, long single line, or unresolved multi-task input benefits from AI splitting.
	return len(ruleItems) <= 1 || len(lines) == 1 || maxLineRunes >= 22 || multiSpokenHint.MatchString(trimmed)
}

func splitTodosMultiWithAI(state row, input string) ([]row, bool) {
	settings := obj(state["settings"])
	if settings == nil || first(settings["aiMode"]) != "deepseek" || resolveProviderAPIKey() == "" {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4000*time.Millisecond)
	defer cancel()
	rawJSON, err := providerResult(ctx, settings, row{
		"provider":     "deepseek",
		"json":         true,
		"failureLabel": "多条待办拆分",
		"system": `你是待办事项拆分助手。用户明确选择了“多条拆分”模式，说明输入里包含多个要做的事情。请把用户输入拆分成独立、清晰的待办标题列表。
规则：
1. 忠实保留原文中的所有事项、时间、对象和关键细节，不编造、不遗漏。
2. 同一件事的补充条件或修饰留在同一条里，不要把一件事强行拆碎；不同的独立事项拆成不同条。
3. 去掉多余口头前缀（如“帮我记一下”“我今天要”“然后”“顺便”），保留核心动作和对象。
4. 最多输出 12 条；只输出 JSON：{"items":["待办1","待办2"]}。`,
		"prompt": clean(input, 4000),
	})
	if err != nil || strings.TrimSpace(rawJSON) == "" {
		return nil, false
	}
	cleaned := strings.TrimSpace(strings.TrimSuffix(jsonFence.ReplaceAllString(strings.TrimSpace(rawJSON), ""), "```"))
	var parsed struct {
		Items []string `json:"items"`
	}
	if json.Unmarshal([]byte(cleaned), &parsed) != nil || len(parsed.Items) == 0 {
		return nil, false
	}
	out := []row{}
	seen := map[string]bool{}
	for _, s := range parsed.Items {
		s = strings.TrimSpace(s)
		if len(utf16.Encode([]rune(s))) < 2 {
			continue
		}
		title := polishTitle(s)
		key := strings.ToLower(titleKey.ReplaceAllString(title, ""))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, row{"raw": s, "title": title})
		if len(out) == 12 {
			break
		}
	}
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

func splitTodosWithMode(state row, input, mode string) []row {
	switch mode {
	case "single":
		return splitTodoSingle(input)
	case "multi":
		ruleItems := splitTodosMultiRules(input)
		if shouldUseAISplit(input, ruleItems) {
			if aiItems, ok := splitTodosMultiWithAI(state, input); ok {
				return aiItems
			}
		}
		return ruleItems
	default:
		return splitTodos(input)
	}
}
func nextRank(rs []row, date string) float64 {
	v := float64(time.Now().UnixMilli())
	for _, r := range rs {
		if r["entryKind"] != "today_todo" || r["date"] != date {
			continue
		}
		n := number(r["sortRank"])
		if n <= 0 {
			n = float64(millis(r["createdAt"]))
		}
		v = max(v, n)
	}
	return v + 1
}
func pinTier(r row) int {
	if r["pinned"] == true {
		if r["priorityPinned"] == true {
			return 0
		}
		return 1
	}
	return 2
}
func todoLineage(r row, rs []row) string {
	idx := byID(rs)
	for _, item := range rs {
		if rowID(item) == "" {
			idx[textOf(item["_id"])] = item
		}
	}
	seen := map[string]bool{}
	for r != nil {
		if root := textOf(r["lineageId"]); root != "" {
			return root
		}
		id := first(r["id"], r["_id"])
		if seen[id] {
			small := id
			for k := range seen {
				small = min(small, k)
			}
			return small
		}
		seen[id] = true
		parent := textOf(r["carriedFromId"])
		if parent == "" {
			return id
		}
		r = idx[parent]
		if r == nil {
			return parent
		}
	}
	return ""
}
func unpin(r row) { remove(r, "pinned", "priorityPinned", "pinnedAt") }
func continuity(src, dst row, at string) {
	if first(src["columnAssignedAt"]) > first(dst["columnAssignedAt"]) {
		mergeTodoColumn(dst, dst, src)
		dst["updatedAt"] = at
	}
	comments := rows(dst["comments"])
	idx := byID(comments)
	changed := false
	for _, c := range rows(src["comments"]) {
		id := rowID(c)
		if id == "" {
			continue
		}
		target := idx[id]
		if target == nil {
			comments = append(comments, c)
			idx[id] = c
			changed = true
			continue
		}
		images := rows(target["attachments"])
		imageIDs := byID(images)
		for _, a := range rows(c["attachments"]) {
			if k := rowID(a); k != "" && imageIDs[k] == nil {
				images = append(images, a)
				imageIDs[k] = a
				target["attachments"] = images
				changed = true
			}
		}
	}
	if changed {
		dst["comments"] = comments
	}
	if dst["status"] == "planned" {
		if src["pinned"] == true && dst["pinned"] != true {
			dst["pinned"] = true
			dst["pinnedAt"] = first(src["pinnedAt"], at)
			changed = true
		}
		if src["priorityPinned"] == true && dst["priorityPinned"] != true {
			dst["priorityPinned"] = true
			changed = true
		}
	}
	if changed {
		dst["updatedAt"] = at
	}
}
func (n *noteChange) addTodo(title, raw, id, date string, rank float64, source, capID, suggestID string, column row) {
	rs := rows(n.state["dailyTasks"])
	title = polishTitle(title)
	for _, r := range rs {
		if r["entryKind"] == "today_todo" && r["date"] == date && r["status"] == "planned" && r["title"] == title && rowID(obj(r["todoColumn"])) == rowID(column) {
			return
		}
	}
	urgent := urgentPattern.MatchString(raw+" "+title) && !unhurried.MatchString(raw+" "+title)
	pinned := urgent && obj(n.state["settings"])["autoPinHighPriorityTodos"] != false && date == n.today
	desc := clean(raw, 500)
	if desc == title {
		desc = ""
	}
	tier, priority := "normal", "normal"
	if urgent {
		tier, priority = "core", "high"
	}
	var ids = []string{}
	if capID != "" {
		ids = append(ids, capID)
	}
	rationale := "从一段输入中拆分并整理为今日待办。"
	scheduled := ""
	if date > n.today {
		scheduled = date
		rationale = "预约在 " + date + " 自动进入当日待办。"
		if source == "manual" {
			source = "scheduled"
		}
	}
	if capID != "" {
		rationale = "从今天的 Codex 用户对话中筛选，并由你确认加入。"
	}
	if id == "" {
		id = makeID("today-todo")
	}
	todo := row{"id": id, "entryKind": "today_todo", "date": date, "title": title, "description": desc, "source": source, "relatedTaskId": "", "estimatedMinutes": 0, "tier": tier, "priority": priority, "status": "planned", "completionCriteria": title, "suggestedStartTime": "", "requiresConfirmation": false, "sourceCaptureIds": ids, "sourceCaptureId": capID, "sourceSuggestionId": suggestID, "comments": []row{}, "pinned": pinned, "priorityPinned": pinned, "sortRank": rank, "rawInput": clean(raw, 4000), "proposedAt": n.now, "scheduledFor": scheduled, "planRationale": rationale, "createdAt": n.now, "updatedAt": n.now}
	if pinned {
		todo["pinnedAt"] = n.now
	}
	if column != nil {
		todo["todoColumn"], todo["columnAssignedAt"] = column, n.now
	}
	n.state["dailyTasks"] = append(rs, todo)
}
func (n *noteChange) todo() error {
	rs, b := rows(n.state["dailyTasks"]), n.body
	id := textOf(b["todoId"])
	t := byID(rs)[id]
	action := textOf(b["action"])
	switch action {
	case "todayTodo.saveColumn":
		return n.saveColumn()
	case "todayTodo.deleteColumn":
		return n.deleteColumn()
	case "todayTodo.add":
		column, err := n.requestedColumn()
		if err != nil {
			return err
		}
		splitMode := enum(first(b["splitMode"]), "", "single", "multi", "auto")
		if splitMode == "" {
			splitMode = enum(first(obj(n.state["settings"])["todoSplitMode"]), "", "single", "multi", "auto")
		}
		items := splitTodosWithMode(n.state, first(b["content"], b["title"]), splitMode)
		if len(items) == 0 {
			return errors.New("请先写下今天要完成的事情")
		}
		date := first(clean(b["date"], 10), n.today)
		if _, e := time.Parse("2006-01-02", date); e != nil {
			return errors.New("预约日期格式不正确")
		}
		if date < n.today {
			return errors.New("预约日期不能早于今天")
		}
		verb := "整理并加入"
		if splitMode == "single" {
			verb = "加入"
		} else if splitMode == "multi" {
			verb = "拆分并加入"
		}
		if date > n.today {
			verb = "预约"
		}
		n.label = fmt.Sprintf("%s %d 条待办", verb, len(items))
		rank := nextRank(rs, date) + float64(len(items)-1)
		clients := rows(b["clientItems"])
		autoAssign := column == nil && (b["autoAssignColumn"] == true || (b["autoAssignColumn"] != false && obj(n.state["settings"])["autoAssignTodoColumn"] == true))
		var inferredCols []row
		if autoAssign {
			inferredCols = inferTodoColumnsForBatch(n.state, items)
		}
		for i, item := range items {
			key := ""
			if i < len(clients) {
				key = clean(clients[i]["id"], 160)
			} else {
				for _, ci := range clients {
					if clean(ci["title"], 240) == item["title"] {
						key = clean(ci["id"], 160)
						break
					}
				}
			}
			itemCol := column
			if itemCol == nil && i < len(inferredCols) {
				itemCol = inferredCols[i]
			}
			n.addTodo(textOf(item["title"]), textOf(item["raw"]), key, date, rank-float64(i), "manual", "", "", itemCol)
		}
		return nil
	case "todayTodo.adoptSuggestion", "todayTodo.dismissSuggestion":
		s := obj(n.extra["suggestion"])
		if s == nil {
			if action == "todayTodo.adoptSuggestion" {
				return errors.New("这条 Codex 候选已经失效或处理过了")
			}
			n.refresh = false
			return nil
		}
		sid := rowID(s)
		meta := obj(n.state["meta"])
		ids := stringsOf(meta["dismissedTodayTodoSuggestionIds"])
		if action == "todayTodo.adoptSuggestion" {
			n.label = "采用 Codex 候选：" + textOf(s["title"])
			column, err := n.requestedColumn()
			if err != nil {
				return err
			}
			n.addTodo(textOf(s["title"]), textOf(s["evidence"]), "", n.today, nextRank(rs, n.today), "conversation", textOf(s["captureId"]), sid, column)
		}
		if !slices.Contains(ids, sid) {
			ids = append(ids, sid)
		}
		meta["dismissedTodayTodoSuggestionIds"] = ids[max(0, len(ids)-200):]
		return nil
	case "todayTodo.reorder":
		ordered := []string{}
		seen := map[string]bool{}
		for _, v := range stringsOf(b["orderedIds"]) {
			k := clean(v, 160)
			if k != "" && !seen[k] {
				seen[k] = true
				ordered = append(ordered, k)
			}
		}
		active := map[string]row{}
		rank := float64(0)
		for _, v := range rs {
			if v["entryKind"] == "today_todo" && v["date"] == n.today && v["status"] == "planned" {
				active[rowID(v)] = v
				value := number(v["sortRank"])
				if value <= 0 {
					value = float64(millis(v["createdAt"]))
				}
				rank = max(rank, value)
			}
		}
		if len(ordered) != len(active) {
			return errors.New("今日待办已更新，请刷新后再排序")
		}
		for i, k := range ordered {
			if active[k] == nil {
				return errors.New("今日待办已更新，请刷新后再排序")
			}
			if i > 0 && pinTier(active[ordered[i-1]]) > pinTier(active[k]) {
				return errors.New("优先置顶和普通置顶会保持各自的排序层级")
			}
		}
		rank = max(float64(time.Now().UnixMilli()), rank+float64(len(active)))
		for i, k := range ordered {
			active[k]["sortRank"] = rank - float64(i)
			active[k]["updatedAt"] = n.now
		}
		n.label = "调整今日待办顺序"
		return nil
	}
	if t == nil || t["entryKind"] != "today_todo" {
		return errors.New("没有找到这条今日待办")
	}
	title := textOf(t["title"])
	switch action {
	case "todayTodo.assignColumn":
		column, err := n.requestedColumn()
		if err != nil {
			return err
		}
		if rowID(obj(t["todoColumn"])) == rowID(column) {
			n.refresh = false
			return nil
		}
		t["todoColumn"], t["columnAssignedAt"] = column, n.now
		n.label, n.refresh = "调整待办分栏："+title, false
	case "todayTodo.complete":
		n.label = "完成今日待办：" + title
		t["status"] = "done"
		t["completedAt"] = n.now
		unpin(t)
	case "todayTodo.reopen":
		if t["status"] != "done" {
			n.refresh = false
			return nil
		}
		if t["date"] != n.today {
			return errors.New("只能撤回今天完成的待办")
		}
		n.label = "撤回完成：" + title
		t["status"] = "planned"
		t["completedAt"] = ""
		t["sortRank"] = nextRank(rs, n.today)
	case "todayTodo.togglePin":
		if t["date"] != n.today || t["status"] != "planned" {
			return errors.New("只能置顶今天尚未完成的待办")
		}
		p := t["pinned"] != true
		n.label = "取消置顶今日待办：" + title
		if p {
			n.label = "置顶今日待办：" + title
			t["pinnedAt"] = n.now
			t["priorityPinned"] = t["priority"] == "high" && obj(n.state["settings"])["autoPinHighPriorityTodos"] != false
		} else {
			remove(t, "pinnedAt", "priorityPinned")
		}
		t["pinned"] = p
		t["sortRank"] = nextRank(rs, n.today)
	case "todayTodo.delete":
		n.label = "把今日待办移到垃圾箱：" + title
		t["status"] = "removed"
		n.trash(t, "today_todo")
		unpin(t)
	case "todayTodo.defer":
		if t["status"] != "planned" {
			n.refresh = false
			return nil
		}
		root := todoLineage(t, rs)
		if root == "" {
			return errors.New("待办缺少原始记录编号")
		}
		dest := "today-todo-carry-" + sumText([]byte(root + "|" + n.tomorrow))[:24]
		t["lineageId"] = root
		t["status"] = "postponed"
		t["deferredTo"] = "tomorrow"
		t["updatedAt"] = n.now
		n.label = "顺延今日待办：" + title
		target := byID(rs)[dest]
		if target == nil {
			for _, v := range rs {
				if v["date"] == n.tomorrow && v["deferredTo"] != "duplicate_merged" && todoLineage(v, rs) == root {
					target = v
					break
				}
			}
		}
		if target != nil {
			if first(target["deletedAt"], target["trashedAt"]) == "" && target["status"] != "removed" {
				continuity(t, target, n.now)
			}
			n.refresh = false
		} else {
			v := overlay(t, row{"id": dest, "date": n.tomorrow, "source": "carry_over", "status": "planned", "carriedFromId": id, "rawInput": first(t["rawInput"], title), "planRationale": "从 " + textOf(t["date"]) + " 顺延", "createdAt": n.now, "updatedAt": n.now, "sortRank": nextRank(rs, n.tomorrow), "version": 1})
			remove(v, "cloudVersion", "deferredTo", "completedAt")
			unpin(v)
			if t["pinned"] == true {
				v["pinned"] = true
				v["pinnedAt"] = first(t["pinnedAt"], n.now)
				if t["priorityPinned"] == true {
					v["priorityPinned"] = true
				}
			}
			n.state["dailyTasks"] = append(rs, v)
		}
		unpin(t)
	case "todayTodo.commentAdd":
		c := obj(n.extra["comment"])
		if c == nil {
			return errors.New("评论内容缺失")
		}
		n.label = "评论今日待办：" + title
		t["comments"] = append(rows(t["comments"]), c)
	case "todayTodo.commentDelete":
		list := rows(t["comments"])
		idx := slices.IndexFunc(list, func(v row) bool { return v["id"] == b["commentId"] })
		if idx < 0 {
			return errors.New("没有找到这条评论")
		}
		n.label = "删除今日待办评论：" + title
		t["comments"] = slices.Delete(list, idx, idx+1)
	default:
		return errors.New("未知待办操作")
	}
	t["updatedAt"] = n.now
	return nil
}
func stringsOf(v any) []string {
	if x, ok := v.([]string); ok {
		return x
	}
	out := []string{}
	if x, ok := v.([]any); ok {
		for _, item := range x {
			out = append(out, textOf(item))
		}
	}
	return out
}
