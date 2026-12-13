package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

type noteChange struct {
	value         any
	resolveImages func([]string) ([]row, error)

	state, body, extra                         row
	now, today, tomorrow, label, previewReason string
	refresh                                    bool
}

func (n *noteChange) trash(r row, kind string) {
	at, _ := time.Parse(time.RFC3339Nano, n.now)
	r["trashedAt"] = n.now
	r["purgeAt"] = at.Add(15 * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	r["trashOrigin"] = kind
}
func (n *noteChange) journal() error {
	b := n.body
	action := textOf(b["action"])
	c := byID(rows(n.state["captures"]))[textOf(b["captureId"])]
	if c == nil {
		if oneOf(action, "capture.annotationAdd", "capture.annotationDelete", "capture.refreshTitle") {
			return errors.New("没有找到这条灵光记录")
		}
		n.refresh = false
		return nil
	}
	switch action {
	case "capture.hide":
		if first(c["hiddenAt"], c["favoritedAt"], c["trashedAt"]) != "" {
			n.refresh = false
			return nil
		}
		n.label = "隐藏一条灵光记录"
		c["hiddenAt"] = n.now
	case "capture.restoreHidden":
		if textOf(c["hiddenAt"]) == "" || textOf(c["trashedAt"]) != "" {
			n.refresh = false
			return nil
		}
		n.label = "恢复一条隐藏的灵光记录"
		delete(c, "hiddenAt")
	case "capture.setFavorite":
		want := b["favorited"] == true
		if textOf(c["trashedAt"]) != "" || want == (textOf(c["favoritedAt"]) != "") {
			n.refresh = false
			return nil
		}
		if want {
			n.label = "收藏一条灵光记录"
			c["favoritedAt"] = n.now
			delete(c, "hiddenAt")
		} else {
			n.label = "取消收藏一条灵光记录"
			delete(c, "favoritedAt")
		}
	case "capture.delete":
		n.label = "把一条记录移到垃圾箱"
		n.trash(c, "capture")
		return nil
	case "capture.toggleChecklistItem":
		it := byID(rows(c["checklistItems"]))[textOf(b["itemId"])]
		if it == nil {
			n.refresh = false
			return nil
		}
		checked, ok := b["checked"].(bool)
		if !ok {
			checked = it["checked"] != true
		}
		it["checked"] = checked
		n.label = "更新灵光一现中的清单"
	case "capture.annotationDelete":
		rs := rows(c["annotations"])
		i := slices.IndexFunc(rs, func(r row) bool { return r["id"] == b["annotationId"] })
		if i < 0 {
			return errors.New("没有找到这条笔记")
		}
		c["annotations"] = slices.Delete(rs, i, i+1)
		if _, ok := c["journalSupplements"]; ok {
			c["journalSupplements"] = slices.DeleteFunc(rows(c["journalSupplements"]), func(v row) bool { return v["id"] == b["annotationId"] })
		}
		n.label = "删除灵光一现中的笔记"
	case "capture.annotationAdd":
		note := obj(n.extra["organized"])
		if note == nil {
			return errors.New("笔记整理结果为空")
		}
		n.label = "给灵光一现添加笔记"
		c["annotations"] = append(rows(c["annotations"]), row{"id": makeID("journal-annotation"), "kind": "note", "rawContent": clean(b["content"], 8000), "content": note["content"], "organizedBy": note["organizedBy"], "organizationStatus": note["organizationStatus"], "createdAt": n.now})
	case "capture.refreshTitle":
		if first(c["trashedAt"]) != "" {
			return errors.New("没有找到这条灵光记录")
		}
		v := obj(n.extra["organized"])
		n.label = "重新检查灵光标题：" + first(c["journalTitle"], "未命名")
		c["journalTitle"] = v["title"]
		c["journalTitleSource"] = v["organizedBy"]
		c["journalTitleUpdatedAt"] = n.now
	default:
		return errors.New("未知笔记操作")
	}
	c["updatedAt"] = n.now
	c["version"] = number(c["version"]) + 1
	return nil
}
func (n *noteChange) restore() error {
	b := n.body
	id := clean(b["entityId"], 160)
	switch b["entityType"] {
	case "capture":
		c := byID(rows(n.state["captures"]))[id]
		if textOf(c["trashedAt"]) == "" {
			return errors.New("没有找到这条垃圾箱记录")
		}
		n.label = "恢复一条数据档案记录"
		remove(c, "trashedAt", "purgeAt", "trashOrigin")
	case "today_todo":
		rs := rows(n.state["dailyTasks"])
		t := byID(rs)[id]
		if textOf(t["trashedAt"]) == "" {
			return errors.New("没有找到这条垃圾箱待办")
		}
		n.label = "恢复今日待办：" + textOf(t["title"])
		t["date"] = n.today
		t["status"] = "planned"
		t["updatedAt"] = n.now
		t["sortRank"] = nextRank(rs, n.today)
		remove(t, "trashedAt", "purgeAt", "trashOrigin", "completedAt", "deferredTo")
	default:
		return errors.New("暂不支持恢复这类内容")
	}
	return nil
}

var clockPattern = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

func (n *noteChange) settings() {
	s := obj(n.state["settings"])
	patch := obj(n.body["patch"])
	for _, k := range strings.Fields("aiMode aiModel deepseekModel autoOrganize autoPinHighPriorityTodos autoAssignTodoColumn todoSplitMode autoPlanOnFirstOpen autoScanCodexHistory codexHistoryLookbackDays captureCodex redactSecrets workdayStart workdayEnd dailyCapacityMinutes codexSessionsDir autoUpdateEnabled dailyRunTime providerApiBase temperature maxTokens timeoutSeconds retryCount") {
		if v, ok := patch[k]; ok {
			s[k] = v
		}
	}
	if v, ok := patch["recommendationFocus"]; ok {
		trimmed := clean(v, 160)
		if trimmed == "" {
			delete(s, "recommendationFocus")
		} else {
			s["recommendationFocus"] = trimmed
		}
	}
	s["aiMode"] = enum(textOf(s["aiMode"]), "codex", "deepseek", "rules")
	if number(s["codexHistoryLookbackDays"]) == 0 {
		s["codexHistoryLookbackDays"] = 3
	}
	for k, limits := range map[string][2]float64{"codexHistoryLookbackDays": {1, 14}, "temperature": {0, 2}, "maxTokens": {256, 32000}, "timeoutSeconds": {10, 600}, "retryCount": {0, 3}} {
		s[k] = max(limits[0], min(limits[1], number(s[k])))
	}
	if !clockPattern.MatchString(textOf(s["dailyRunTime"])) {
		s["dailyRunTime"] = "00:00"
	}
	n.label = "更新自动化设置"
}
func (n *noteChange) undo() error {
	stack := rows(n.state["undoStack"])
	if len(stack) == 0 {
		n.refresh = false
		return nil
	}
	u := stack[len(stack)-1]
	snap := obj(u["snapshot"])
	if snap == nil {
		if u["snapshotEncoding"] != "gzip-base64" {
			return errors.New("撤销快照无法读取")
		}
		raw, e := base64.StdEncoding.DecodeString(textOf(u["snapshotData"]))
		if e != nil {
			return e
		}
		r, e := gzip.NewReader(bytes.NewReader(raw))
		if e != nil {
			return e
		}
		defer r.Close()
		if e = json.NewDecoder(r).Decode(&snap); e != nil {
			return e
		}
	}
	// Undoing a move or recolor is a new edit for synchronization, even when
	// restoring a legacy todo that originally had no membership timestamp.
	before := byID(rows(n.state["dailyTasks"]))
	for _, restored := range rows(snap["dailyTasks"]) {
		old := before[rowID(restored)]
		if old == nil || bytes.Equal(wire(old["todoColumn"]), wire(restored["todoColumn"])) {
			continue
		}
		if c := obj(restored["todoColumn"]); c != nil {
			c["updatedAt"] = n.now
		} else {
			restored["todoColumn"] = nil
		}
		restored["columnAssignedAt"], restored["updatedAt"] = n.now, n.now
	}
	for _, k := range strings.Fields(undoFields) {
		if v, ok := snap[k]; ok {
			n.state[k] = v
		} else if k == "processedCodexMessageIds" {
			n.state[k] = []string{}
		}
	}
	n.state["undoStack"] = stack[:len(stack)-1]
	n.state["actionHistory"] = append([]row{{"id": makeID("action"), "label": "撤销：" + textOf(u["label"]), "at": n.now}}, rows(n.state["actionHistory"])...)
	return nil
}

const undoFields = "tasks captures timeline days proposals dailyTasks sourceLinks sourceFileStates syncRuns aiRuns errors pendingPlan planningProfile settings processedHookEventIds processedCodexMessageIds"

func (n *noteChange) saveUndo(label string, snapshot []byte) error {
	var data bytes.Buffer
	writer, err := gzip.NewWriterLevel(&data, 6)
	if err != nil {
		return err
	}
	if _, err = writer.Write(snapshot); err != nil {
		return err
	}
	if err = writer.Close(); err != nil {
		return err
	}
	action := row{"id": makeID("action"), "label": label, "at": n.now}
	n.state["undoStack"] = []row{{"id": makeID("undo"), "label": label, "at": n.now, "snapshotEncoding": "gzip-base64", "snapshotData": base64.StdEncoding.EncodeToString(data.Bytes())}}
	n.state["actionHistory"] = head(append([]row{action}, rows(n.state["actionHistory"])...), 30)
	return nil
}
func (n *noteChange) remember() error {
	if e := n.saveUndo(first(n.body["label"]), wire(pick(n.state, undoFields))); e != nil {
		return e
	}
	n.state = pick(n.state, "undoStack actionHistory")
	return nil
}
func (n *noteChange) apply() error {
	a := textOf(n.body["action"])
	switch {
	case strings.HasPrefix(a, "todayTodo."):
		return n.todo()
	case a == "capture.add":
		return n.captureAdd()
	case strings.HasPrefix(a, "capture."):
		return n.journal()
	case strings.HasPrefix(a, "task."):
		return n.task()
	case strings.HasPrefix(a, "schedule."):
		return n.schedule()
	}
	switch a {
	case "desktop.action":
		return n.desktopAction(obj(n.body["input"]))
	case "desktop.cycle":
		return n.dailyCycle(first(n.body["trigger"], "manual"), n.body["forcePlanPreview"] == true)
	case "desktop.organize":
		return n.organize(stringsOf(n.body["ids"]))
	case "desktop.synthesize":
		n.value = n.synthesize(first(n.body["date"], n.today))
	case "attachment.stage":
		return n.stageImage()
	case "time.one", "time.all", "time.chain":
		base, e := time.Parse(time.RFC3339Nano, first(n.body["base"], n.now))
		if e != nil {
			return e
		}
		base = base.Local()
		content := first(n.body["content"])
		switch a {
		case "time.one":
			n.value = temporalEvent(content, base)
		case "time.all":
			n.value = temporalEvents(content, base)
		case "time.chain":
			n.value = chainEvents(content, base)
		}
		n.state = nil
	case "organizer.local":
		n.value = n.localOrganizer(rows(n.body["captures"]))
		n.state = nil
	case "organizer.accept":
		n.organizeResult()
	case "provider.run":
		return n.provider()
	case "calendar.add":
		return n.addCalendar()
	case "state.normalize":
		n.normalize()
	case "codex.scan":
		return n.scan()
	case "codex.hooks":
		n.hookEvents(rows(n.body["events"]))
	case "desktop.home":
		n.homeTransaction()
	case "home.read":
		n.value = n.homeRead(first(n.body["method"]), obj(n.body["payload"]))
		n.state = nil
	case "home.prepare":
		n.homePrepare()
	case "home.finish":
		n.homeFinish()
	case "diary.refresh":
		n.value = n.refreshDiary(first(n.body["date"], n.today))
		n.state = nil
	case "diary.input":
		content := clean(n.body["content"], 6000)
		if content == "" {
			return errors.New("请先写下今天想补充的内容")
		}
		d := n.dayAt(first(clean(n.body["date"], 10), n.today))
		id := first(clean(n.body["inputId"], 160), makeID("diary-input"))
		inputs := normalizedInputs(d["manualInputs"], n.now)
		if byID(inputs)[id] == nil {
			inputs = normalizedInputs(append(inputs, row{"id": id, "content": content, "createdAt": n.now, "source": "desktop"}), n.now)
		}
		d["manualInputs"] = inputs
	case "state.remember":
		return n.remember()
	case "todos.suggest":
		n.value = n.suggestions()
		n.state = nil
	case "todos.repair":
		n.value = n.legacyTodos()
	case "todos.roll":
		n.value = n.rollover(first(n.body["date"], n.today))
	case "todos.dedupe":
		n.value = n.dedupeTodos(first(n.body["date"], n.today))
	case "todos.maintain":
		n.legacyTodos()
		n.rollover(n.today)
		n.dedupeTodos(n.today)
	case "data.import":
		n.importData()
	case "proposal.apply", "proposal.applyAll", "proposal.editApply", "organizer.apply", "calendar.apply":
		n.acceptProposals()
	case "settings.update":
		n.settings()
	case "trash.restore":
		return n.restore()
	case "undo":
		return n.undo()
	case "plan.preview":
		n.state["pendingPlan"] = n.buildPlan()
	case "planning-profile.toggle":
		pf := obj(n.state["planningProfile"])
		tr := byID(rows(pf["tracks"]))[first(n.body["trackId"])]
		n.refresh = false
		if tr != nil {
			old := tr["active"] == true
			v, ok := n.body["active"].(bool)
			if !ok {
				v = !old
			}
			verb := "恢复"
			if old {
				verb = "暂停"
			}
			n.label = verb + "本周主线：" + first(tr["title"])
			tr["active"] = v
			pf["updatedAt"] = n.now
			plan := n.buildPlan()
			plan["reason"] = "已更新本周主线；新的日计划会优先参考仍在推进的方向。 " + first(plan["reason"])
			n.state["pendingPlan"] = plan
		}
	case "plan.confirm":
		n.confirmPlan()
	case "plan.cancel":
		n.state["pendingPlan"] = nil
	case "proposal.reject", "proposal.defer":
		p := byID(rows(n.state["proposals"]))[textOf(n.body["proposalId"])]
		if p == nil || !oneOf(textOf(p["status"]), "pending", "deferred") || (a == "proposal.defer" && p["status"] != "pending") {
			n.refresh = false
			return nil
		}
		if a == "proposal.reject" {
			n.label = "忽略 AI 建议：" + textOf(p["title"])
			p["status"] = "rejected"
		} else {
			n.label = "暂缓 AI 建议：" + textOf(p["title"])
			p["status"] = "deferred"
		}
	case "cloud.merge":
		return n.cloudMerge()
	default:
		return fmt.Errorf("未知笔记操作 %q", a)
	}
	return nil
}
func runNote() error {
	var input struct{ State, Body, Extra row }
	if e := json.NewDecoder(os.Stdin).Decode(&input); e != nil {
		return e
	}
	t := time.Now()
	n := noteChange{state: input.State, body: input.Body, extra: input.Extra, now: t.UTC().Format("2006-01-02T15:04:05.000Z"), today: t.Format("2006-01-02"), tomorrow: t.AddDate(0, 0, 1).Format("2006-01-02"), refresh: true}
	if e := n.apply(); e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(row{"patch": n.state, "value": n.value, "label": n.label, "refresh": n.refresh, "previewReason": n.previewReason})
}
