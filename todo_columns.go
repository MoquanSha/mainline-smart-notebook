package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var columnColorPattern = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

// An empty column belongs to this profile's settings. A populated column also
// travels with the todo, including its name and color for a newly linked device.
func notebookColumns(state row) []row {
	result := []row{}
	positions := map[string]int{}
	collect := func(c row) {
		id := rowID(c)
		if id == "" || !columnColorPattern.MatchString(first(c["color"])) || first(c["name"]) == "" {
			return
		}
		if i, exists := positions[id]; exists {
			if first(c["updatedAt"]) > first(result[i]["updatedAt"]) {
				result[i] = c
			}
			return
		}
		positions[id] = len(result)
		result = append(result, c)
	}
	for _, c := range rows(obj(state["settings"])["todoColumns"]) {
		collect(c)
	}
	meta := obj(state["meta"])
	for _, field := range []string{"todoColumnOrder", "pendingTodoColumnOrder"} {
		for _, c := range rows(obj(meta[field])["columns"]) {
			collect(c)
		}
	}
	for _, task := range rows(state["dailyTasks"]) {
		collect(obj(task["todoColumn"]))
	}
	return result
}

// The writer clock lives with this account's notebook. Cloud receipts can arrive
// after a later drag, so acknowledging a write must match both writer and sequence.
func (n *noteChange) reorderColumns() error {
	meta := obj(n.state["meta"])
	if meta == nil {
		meta = row{}
		n.state["meta"] = meta
	}
	seed := n.body["seedOnly"] == true
	if seed && (number(obj(meta["todoColumnOrder"])["version"]) > 0 || meta["pendingTodoColumnOrder"] != nil) {
		return nil
	}
	catalog := notebookColumns(n.state)
	known := byID(catalog)
	columns := []row{}
	ids := stringsOf(n.body["orderedIds"])
	if len(ids) == 0 {
		return errors.New("请选择已有的分栏")
	}
	for _, id := range ids {
		c := known[id]
		if c == nil {
			return errors.New("分栏列表已改变，请重新排序")
		}
		columns = append(columns, pick(c, "id name color updatedAt"))
		delete(known, id)
	}
	for _, c := range catalog {
		if known[rowID(c)] != nil {
			columns = append(columns, pick(c, "id name color updatedAt"))
		}
	}
	writer := first(meta["todoColumnWriter"])
	if writer == "" {
		writer = makeID("writer")
	}
	sequence := number(meta["todoColumnSequence"]) + 1
	meta["todoColumnWriter"], meta["todoColumnSequence"] = writer, sequence
	meta["pendingTodoColumnOrder"] = row{"writer": writer, "sequence": sequence, "columns": columns, "seedOnly": seed}
	return nil
}

func (n *noteChange) applyColumnOrder() error {
	meta := obj(n.state["meta"])
	if meta == nil {
		meta = row{}
		n.state["meta"] = meta
	}
	order := obj(n.body["order"])
	if number(order["version"]) >= number(obj(meta["todoColumnOrder"])["version"]) {
		meta["todoColumnOrder"] = pick(order, "version columns")
	}
	receipt, pending := obj(n.body["receipt"]), obj(meta["pendingTodoColumnOrder"])
	if receipt != nil && pending != nil && receipt["writer"] == pending["writer"] && number(receipt["sequence"]) == number(pending["sequence"]) {
		delete(meta, "pendingTodoColumnOrder")
	}
	return nil
}

func (n *noteChange) requestedColumn() (row, error) {
	id := first(n.body["columnId"])
	if id == "" {
		return nil, nil
	}
	c := byID(notebookColumns(n.state))[id]
	if c == nil {
		return nil, errors.New("这个分栏已不存在，请重新选择")
	}
	return c, nil
}

func (n *noteChange) saveColumn() error {
	name := strings.TrimSpace(first(n.body["name"]))
	color := strings.ToLower(first(n.body["color"]))
	if name == "" || utf8.RuneCountInString(name) > 32 || !columnColorPattern.MatchString(color) {
		return errors.New("请填写 1 到 32 个字的栏名，并选择颜色")
	}
	cols := notebookColumns(n.state)
	id := first(n.body["columnId"])
	for _, c := range cols {
		if rowID(c) != id && strings.EqualFold(name, first(c["name"])) {
			return errors.New("这个分栏名称已使用")
		}
	}
	current := byID(cols)[id]
	if id != "" && current == nil {
		return errors.New("这个分栏已不存在")
	}
	if current == nil {
		current = row{"id": makeID("todo-column")}
		cols = append(cols, current)
	}
	updated := overlay(current, row{"name": name, "color": color, "updatedAt": n.now})
	for i, c := range cols {
		if rowID(c) == rowID(updated) {
			cols[i] = updated
		}
	}
	obj(n.state["settings"])["todoColumns"] = cols
	for _, t := range rows(n.state["dailyTasks"]) {
		if rowID(obj(t["todoColumn"])) == rowID(updated) {
			t["todoColumn"], t["updatedAt"] = updated, n.now
		}
	}
	n.label, n.refresh = "保存待办分栏「"+name+"」", false
	return nil
}

func (n *noteChange) deleteColumn() error {
	id := first(n.body["columnId"])
	if id == "" {
		return errors.New("请选择要删除的分栏")
	}
	cols := notebookColumns(n.state)
	target := byID(cols)[id]
	if target == nil {
		return errors.New("这个分栏已不存在")
	}
	remaining := []row{}
	orderedRemaining := []row{}
	for _, c := range cols {
		if rowID(c) != id {
			remaining = append(remaining, c)
			orderedRemaining = append(orderedRemaining, pick(c, "id name color updatedAt"))
		}
	}
	obj(n.state["settings"])["todoColumns"] = remaining
	for _, t := range rows(n.state["dailyTasks"]) {
		if rowID(obj(t["todoColumn"])) == id {
			t["todoColumn"], t["columnAssignedAt"], t["updatedAt"] = nil, n.now, n.now
		}
	}
	meta := obj(n.state["meta"])
	if meta != nil {
		if len(orderedRemaining) == 0 {
			delete(meta, "todoColumnOrder")
			delete(meta, "pendingTodoColumnOrder")
		} else {
			if confirmed := obj(meta["todoColumnOrder"]); confirmed != nil && len(rows(confirmed["columns"])) > 0 {
				kept := []row{}
				for _, c := range rows(confirmed["columns"]) {
					if rowID(c) != id {
						kept = append(kept, c)
					}
				}
				if len(kept) > 0 {
					confirmed["columns"] = kept
				} else {
					delete(meta, "todoColumnOrder")
				}
			}
			writer := first(meta["todoColumnWriter"])
			if writer == "" {
				writer = makeID("writer")
			}
			sequence := number(meta["todoColumnSequence"]) + 1
			meta["todoColumnWriter"], meta["todoColumnSequence"] = writer, sequence
			meta["pendingTodoColumnOrder"] = row{"writer": writer, "sequence": sequence, "columns": orderedRemaining, "seedOnly": false}
		}
	}
	n.label, n.refresh = "删除待办分栏「"+first(target["name"])+"」", false
	return nil
}

// Membership has its own clock so an unrelated remote comment or completion
// cannot overwrite an offline move. An explicit nil with a clock means unassigned.
func mergeTodoColumn(dst, left, right row) {
	l, r := first(left["columnAssignedAt"]), first(right["columnAssignedAt"])
	if l == "" && r == "" {
		return
	}
	source := right
	if l > r || (l == r && rowID(obj(left["todoColumn"])) > rowID(obj(right["todoColumn"]))) {
		source = left
	}
	c := obj(source["todoColumn"])
	for _, other := range []row{obj(left["todoColumn"]), obj(right["todoColumn"])} {
		if c != nil && rowID(c) == rowID(other) && first(other["updatedAt"]) > first(c["updatedAt"]) {
			c = other
		}
	}
	dst["columnAssignedAt"] = first(source["columnAssignedAt"])
	if c == nil {
		dst["todoColumn"] = nil
	} else {
		dst["todoColumn"] = c
	}
}

type columnArchetype struct {
	colMatch *regexp.Regexp
	keywords *regexp.Regexp
}

var columnArchetypes = []columnArchetype{
	{
		colMatch: regexp.MustCompile(`(?i)论文|科研|学术|投稿|实验|paper|research`),
		keywords: regexp.MustCompile(`(?i)论文|投稿|审稿|实验|消融|复现|引用|文献|初稿|改稿|润色|ai味|摘要|引言|图表|开源|rebuttal|arxiv|rss|icra|iros|cvpr|neurips|iclr|icml|corl|ral|ieee|acl|emnlp|aaai`),
	},
	{
		colMatch: regexp.MustCompile(`(?i)升学|申请|留学|申博|保研|夏令营|套磁|陶瓷|admission|phd`),
		keywords: regexp.MustCompile(`(?i)套磁|陶瓷|联系老师|联系导师|套.{0,4}老师|推荐信|网申|文书|个人陈述|研究计划|港大|港中文|港中深|港科|港科广|新国立|南洋理工|出国|留学|学硕|直博|申博|夏令营|预推免|雅思|托福|gre|offer|招生`),
	},
	{
		colMatch: regexp.MustCompile(`(?i)求职|找工作|工作|实习|秋招|春招|面试|招聘|job|career`),
		keywords: regexp.MustCompile(`(?i)求职|投递|投简历|改简历|岗位|找工作|实习|秋招|春招|笔试|面试|刷题|leetcode|力扣|boss直聘|牛客|猎聘|远程岗|算法岗|内推|hr|谈薪`),
	},
	{
		colMatch: regexp.MustCompile(`(?i)毕设|毕业|学习|课程|作业|考试|study|course|thesis`),
		keywords: regexp.MustCompile(`(?i)毕设|毕业设计|毕业论文|开题|中期|答辩|指导老师|查重|学位|选课|课程|作业|复习|考试|期末|学分|网课`),
	},
	{
		colMatch: regexp.MustCompile(`(?i)项目|开发|工程|代码|软件|主线笔记|dev|code|project`),
		keywords: regexp.MustCompile(`(?i)项目|开发|前端|后端|接口|部署|上线|重构|调试|修复|打包|编译|桌面端|小程序|服务器|数据库|插件|脚本|仓库|bug|git|github|ui|api`),
	},
	{
		colMatch: regexp.MustCompile(`(?i)生活|日程|日常|杂事|购物|出行|健康|life|daily`),
		keywords: regexp.MustCompile(`(?i)买|购买|网购|快递|取件|寄件|医院|挂号|体检|看牙|租房|住宿|酒店|车票|机票|高铁|报销|水电|房租|缴费|收拾|打扫|洗衣服|理发|剪发|聚餐|健身|跑步|鞋子`),
	},
}

var columnFacetSplit = regexp.MustCompile(`[\s/、，,·&+|与和及-]+`)
var historyTokenRe = regexp.MustCompile(`(?i)[a-z0-9]{2,}|[\p{Han}]{2,6}`)
var historyStopWords = map[string]bool{
	"今天": true, "今日": true, "明天": true, "一下": true, "一个": true,
	"看看": true, "看一下": true, "怎么": true, "开始": true, "完成": true,
	"处理": true, "准备": true, "整理": true, "确认": true, "检查": true,
	"修改": true, "更新": true, "主线": true, "继续": true, "推进": true,
	"事情": true, "任务": true, "问题": true, "部分": true, "关于": true,
}

func extractDistinctiveTokens(text string) []string {
	lower := strings.ToLower(text)
	seen := map[string]bool{}
	out := []string{}
	add := func(tok string) {
		if utf8.RuneCountInString(tok) < 2 || historyStopWords[tok] || seen[tok] {
			return
		}
		seen[tok] = true
		out = append(out, tok)
	}
	for _, m := range historyTokenRe.FindAllString(lower, -1) {
		runes := []rune(m)
		if len(runes) <= 4 || (runes[0] < 128) {
			add(m)
		} else {
			for i := 0; i <= len(runes)-2; i++ {
				add(string(runes[i : i+2]))
				if i+3 <= len(runes) {
					add(string(runes[i : i+3]))
				}
			}
		}
	}
	return out
}

func activeColumnsForAutoMatch(state row) []row {
	all := notebookColumns(state)
	if len(all) == 0 {
		return nil
	}
	settingsIds := map[string]bool{}
	for _, c := range rows(obj(state["settings"])["todoColumns"]) {
		if id := rowID(c); id != "" {
			settingsIds[id] = true
		}
	}
	openHas := map[string]bool{}
	for _, t := range rows(state["dailyTasks"]) {
		if t["entryKind"] == "today_todo" && t["status"] == "planned" && first(t["deletedAt"], t["trashedAt"]) == "" {
			if id := rowID(obj(t["todoColumn"])); id != "" {
				openHas[id] = true
			}
		}
	}
	filtered := []row{}
	for _, c := range all {
		id := rowID(c)
		if openHas[id] || settingsIds[id] {
			filtered = append(filtered, c)
		}
	}
	if len(filtered) > 0 {
		return filtered
	}
	return all
}

func inferTodoColumnLocal(state row, cols []row, title, raw string) (row, bool) {
	if len(cols) == 0 {
		return nil, false
	}
	text := strings.ToLower(strings.TrimSpace(title + " " + raw))
	if text == "" {
		return nil, false
	}

	// Build token frequency per column from existing categorized todos.
	colTokenHits := map[string]map[string]int{}
	tokenColSpread := map[string]int{}
	for _, c := range cols {
		colTokenHits[rowID(c)] = map[string]int{}
	}
	for _, t := range rows(state["dailyTasks"]) {
		if t["entryKind"] != "today_todo" || first(t["deletedAt"], t["trashedAt"]) != "" {
			continue
		}
		cid := rowID(obj(t["todoColumn"]))
		bucket := colTokenHits[cid]
		if bucket == nil {
			continue
		}
		for _, tok := range extractDistinctiveTokens(first(t["title"])) {
			if bucket[tok] == 0 {
				tokenColSpread[tok]++
			}
			bucket[tok]++
		}
	}

	bestScore, secondScore := 0, 0
	var bestCol row

	for _, c := range cols {
		cid := rowID(c)
		cname := strings.ToLower(strings.TrimSpace(first(c["name"])))
		if cname == "" {
			continue
		}
		score := 0

		// 1. Direct column name or sub-facet mention
		if utf8.RuneCountInString(cname) >= 2 && strings.Contains(text, cname) {
			score += 14
		} else {
			for _, facet := range columnFacetSplit.Split(cname, -1) {
				facet = strings.TrimSpace(facet)
				if utf8.RuneCountInString(facet) >= 2 && !historyStopWords[facet] && strings.Contains(text, facet) {
					score += 10
				}
			}
		}

		// 2. Domain archetype keywords
		for _, arch := range columnArchetypes {
			if arch.colMatch.MatchString(cname) {
				matches := arch.keywords.FindAllString(text, -1)
				if len(matches) > 0 {
					score += 8 + min(6, (len(matches)-1)*3)
				}
			}
		}

		// 3. Historical vocabulary affinity (only tokens specific to 1-2 columns)
		bucket := colTokenHits[cid]
		histScore := 0
		for tok, count := range bucket {
			if tokenColSpread[tok] <= 2 && strings.Contains(text, tok) {
				bonus := 4
				if count >= 2 {
					bonus = 6
				}
				if tokenColSpread[tok] == 1 {
					bonus += 2
				}
				histScore += bonus
			}
		}
		score += min(12, histScore)

		if score > bestScore {
			secondScore = bestScore
			bestScore = score
			bestCol = c
		} else if score > secondScore {
			secondScore = score
		}
	}

	if bestCol != nil && bestScore >= 7 && bestScore >= secondScore+2 {
		confident := bestScore >= 9 && bestScore >= secondScore+3
		return bestCol, confident
	}
	return nil, false
}

func inferTodoColumnsForBatch(state row, items []row) []row {
	cols := activeColumnsForAutoMatch(state)
	result := make([]row, len(items))
	if len(cols) == 0 || len(items) == 0 {
		return result
	}
	byColID := byID(cols)
	pendingIdx := []int{}

	for i, item := range items {
		col, confident := inferTodoColumnLocal(state, cols, textOf(item["title"]), textOf(item["raw"]))
		result[i] = col
		if !confident {
			pendingIdx = append(pendingIdx, i)
		}
	}

	// Optional fast LLM refinement (<= 2.5s) for subtle/uncertain items when DeepSeek API key is configured.
	settings := obj(state["settings"])
	if settings == nil {
		settings = row{}
	}
	if len(pendingIdx) > 0 && first(settings["aiMode"]) == "deepseek" && resolveProviderAPIKey() != "" {
		colBriefs := []row{}
		examplesByCol := map[string][]string{}
		for _, t := range rows(state["dailyTasks"]) {
			if t["entryKind"] != "today_todo" || first(t["deletedAt"], t["trashedAt"]) != "" {
				continue
			}
			cid := rowID(obj(t["todoColumn"]))
			if cid != "" && len(examplesByCol[cid]) < 3 {
				examplesByCol[cid] = append(examplesByCol[cid], first(t["title"]))
			}
		}
		for _, c := range cols {
			cid := rowID(c)
			colBriefs = append(colBriefs, row{
				"id":       cid,
				"name":     first(c["name"]),
				"examples": examplesByCol[cid],
			})
		}
		todoInputs := []row{}
		for _, idx := range pendingIdx {
			todoInputs = append(todoInputs, row{
				"index": strconv.Itoa(idx),
				"title": textOf(items[idx]["title"]),
			})
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		rawJSON, err := providerResult(ctx, settings, row{
			"provider": "deepseek",
			"json":     true,
			"system":   `你是待办分栏归类助手。根据已有分栏列表(columns)及其历史示例，判断每条新待办(todos)是否有明确匹配的分栏。只输出 JSON：{"matches":{"0":"分栏id或空字符串"}}。如果没有合适分栏或不确定，对应值必须填 ""，绝不强行归类。`,
			"prompt":   string(wire(row{"columns": colBriefs, "todos": todoInputs})),
		})
		cancel()
		if err == nil && rawJSON != "" {
			var parsed struct {
				Matches map[string]string `json:"matches"`
			}
			if json.Unmarshal([]byte(rawJSON), &parsed) == nil {
				for _, idx := range pendingIdx {
					if cid, ok := parsed.Matches[strconv.Itoa(idx)]; ok {
						if cid == "" {
							// Keep high-enough local match if local found one, otherwise nil
							continue
						}
						if matched := byColID[cid]; matched != nil {
							result[idx] = matched
						}
					}
				}
			}
		}
	}

	return result
}
