package main

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"
)

func (n *noteChange) markUndo(label string) error {
	return n.saveUndo(label, wire(pick(n.state, undoFields)))
}
func (n *noteChange) preview(reason string) {
	plan := n.buildPlan()
	if reason != "" {
		plan["reason"] = reason + " " + first(plan["reason"])
	}
	n.state["pendingPlan"] = plan
}
func (n *noteChange) organize(ids []string) error {
	cs := []row{}
	selected := []string{}
	for _, c := range rows(n.state["captures"]) {
		id := rowID(c)
		if c["status"] == "unprocessed" && actionable(c) && (len(ids) == 0 || slices.Contains(ids, id)) {
			cs = append(cs, c)
			selected = append(selected, id)
		}
	}
	if len(cs) == 0 {
		return nil
	}
	settings := obj(n.state["settings"])
	var result row
	if oneOf(first(settings["aiMode"]), "deepseek", "codex") {
		run := n.aiRun("fact_and_task_extraction", "organizer-v6", len(cs))
		attempts := int(max(0, min(3, number(settings["retryCount"])))) + 1
		if settings["retryCount"] == nil {
			attempts = 2
		}
		var e error
		ctx := n.organizerContext(cs)
		for i := 0; i < attempts; i++ {
			run["retryCount"] = i
			result, e = n.structuredAI("organizer", ctx)
			if e == nil {
				e = validateActions(result)
			}
			if e == nil {
				reconcileChains(result, cs)
				e = validateActions(result)
			}
			if e == nil {
				break
			}
		}
		run["finishedAt"] = isoNow()
		if e != nil {
			run["status"] = "failed"
			run["error"] = clean(e.Error(), 1000)
			n.recordError("llm", first(run["error"]))
			result = n.localOrganizer(cs)
			result["summary"] = first(result["summary"]) + " AI 暂时不可用，已安全退回本地整理：" + e.Error()
			fallback := n.aiRun("local_fallback", "local-rules-v4", len(cs))
			fallback["provider"] = "rules"
			fallback["model"] = "local-rules"
			fallback["status"] = "fallback"
			fallback["finishedAt"] = isoNow()
			fallback["outputCount"] = len(rows(result["actions"]))
			fallback["error"] = run["error"]
		} else {
			run["status"] = "success"
			run["outputCount"] = len(rows(result["actions"]))
			obj(n.state["meta"])["lastSuccessfulAiRunAt"] = run["finishedAt"]
		}
	} else {
		result = n.localOrganizer(cs)
	}
	if e := n.markUndo(fmt.Sprintf("整理 %d 条新内容", len(cs))); e != nil {
		return e
	}
	child := *n
	child.body = row{"ids": selected, "result": result}
	child.previewReason = ""
	child.organizeResult()
	if child.previewReason != "" {
		n.preview(child.previewReason)
	}
	return nil
}
func (n *noteChange) scanHistory() (int, error) {
	if n.extra["cloudMode"] == true {
		return 0, nil
	}
	child := *n
	child.body = row{"defaultDir": n.extra["defaultDir"], "force": true}
	e := child.scan()
	return int(number(child.value)), e
}
func (n *noteChange) dailyCycle(trigger string, force bool) (err error) {
	run := row{"id": makeID("sync-run"), "trigger": trigger, "startedAt": n.now, "finishedAt": "", "status": "running", "scannedFiles": 0, "importedMessages": 0, "processedMessages": 0, "error": ""}
	n.state["syncRuns"] = head(append([]row{run}, rows(n.state["syncRuns"])...), 100)
	defer func() {
		run["finishedAt"] = isoNow()
		if err != nil {
			run["status"] = "failed"
			run["error"] = clean(err.Error(), 1000)
			n.recordError("scheduler", first(run["error"]))
		}
	}()
	meta := obj(n.state["meta"])
	end, _ := time.Parse("2006-01-02", n.today)
	start, e := time.Parse("2006-01-02", first(meta["lastDailyRunDate"]))
	if e != nil {
		start = end.AddDate(0, 0, -1)
	}
	if start.Before(end.AddDate(0, 0, -30)) {
		start = end.AddDate(0, 0, -30)
	}
	for d := start.AddDate(0, 0, 1); !d.After(end); d = d.AddDate(0, 0, 1) {
		n.dayAt(d.Format("2006-01-02"))
	}
	imported, e := n.scanHistory()
	if e != nil {
		return e
	}
	run["scannedFiles"] = number(meta["scannedFileCount"])
	run["importedMessages"] = imported
	ids := []string{}
	for _, c := range rows(n.state["captures"]) {
		if c["status"] == "unprocessed" && actionable(c) {
			ids = append(ids, rowID(c))
		}
	}
	if len(ids) > 0 {
		if e = n.organize(ids); e != nil {
			return e
		}
	}
	run["processedMessages"] = len(ids)
	if force || (len(rows(n.day()["sessions"])) == 0 && n.state["pendingPlan"] == nil) {
		for _, t := range rows(n.state["tasks"]) {
			if !oneOf(first(t["status"]), "done", "archived") {
				reason := ""
				if force {
					reason = "已根据当前任务、固定活动和剩余时间重新理解并生成今日安排。"
				}
				n.preview(reason)
				break
			}
		}
	}
	n.synthesize(n.today)
	meta["lastDailyRunDate"] = n.today
	meta["lastSyncAt"] = isoNow()
	run["status"] = "success"
	n.value = run
	return nil
}

var commentClientID = regexp.MustCompile(`(?i)^todo_comment_client_\d+_[a-z0-9]+$`)

func (n *noteChange) prepareAction(action string) error {
	b := n.body
	switch action {
	case "todayTodo.adoptSuggestion", "todayTodo.dismissSuggestion":
		n.extra["suggestion"] = byID(n.suggestions())[first(b["suggestionId"])]
	case "todayTodo.commentAdd":
		todo := byID(rows(n.state["dailyTasks"]))[first(b["todoId"])]
		if todo["entryKind"] != "today_todo" {
			return errors.New("没有找到这条今日待办")
		}
		raw := clean(b["content"], 5000)
		ids := stringsOf(b["attachmentIds"])
		if raw == "" && len(ids) == 0 {
			return errors.New("请先写下评论内容或添加图片")
		}
		organized := row{"content": "", "organizedBy": "rules", "organizationStatus": "fallback"}
		if raw != "" {
			organized = n.organizeText(action, todo, raw)
		}
		resolveImages := n.resolveImages
		if resolveImages == nil {
			resolveImages = finalizeImages
		}
		attachments, e := resolveImages(ids)
		if e != nil {
			return e
		}
		id := first(b["commentId"])
		if !commentClientID.MatchString(id) {
			id = makeID("todo-comment")
		}
		n.extra["comment"] = overlay(pick(organized, "content organizedBy organizationStatus"), row{"id": id, "rawContent": raw, "createdAt": n.now, "attachments": attachments})
	case "capture.annotationAdd", "capture.refreshTitle":
		c := byID(rows(n.state["captures"]))[first(b["captureId"])]
		if c == nil || (action == "capture.refreshTitle" && first(c["trashedAt"]) != "") {
			return errors.New("没有找到这条灵光记录")
		}
		raw := clean(b["content"], 8000)
		if action == "capture.annotationAdd" && raw == "" {
			return errors.New("请先写下笔记")
		}
		n.extra["organized"] = n.organizeText(action, c, raw)
	case "cloud.merge":
		if !validHomePayload(obj(b["collections"])) {
			return errors.New("不能合并其他工作区的数据")
		}
		p := obj(obj(b["collections"])["planningProfile"])
		if stamp := millis(p["updatedAt"]); stamp > 0 && stamp >= millis(obj(n.state["planningProfile"])["updatedAt"]) {
			n.extra["planningProfile"] = normalizedProfile(p, obj(n.extra["defaults"]))
		}
	}
	return nil
}
func (n *noteChange) desktopAction(b row) error {
	a := first(b["action"])
	n.body = b
	switch a {
	case "todayTodo.reorderColumns":
		return n.reorderColumns()
	case "cloud.applyColumnOrder":
		return n.applyColumnOrder()
	case "timeline.rebuild", "diary.organizeInput":
		label := "重新整理今日小记"
		if a == "diary.organizeInput" {
			label = "写入并整理今日小记"
		}
		if e := n.markUndo(label); e != nil {
			return e
		}
		if a == "diary.organizeInput" {
			child := *n
			child.body = overlay(b, row{"action": "diary.input"})
			if e := child.apply(); e != nil {
				return e
			}
		}
		if _, e := n.scanHistory(); e != nil {
			return e
		}
		n.synthesize(first(clean(b["date"], 10), n.today))
		return nil
	case "daily.replan", "daily.runNow":
		label, trigger := "立即同步并整理今天", "manual"
		if a == "daily.replan" {
			label, trigger = "重新理解并规划今天", "manual_replan"
		}
		if e := n.markUndo(label); e != nil {
			return e
		}
		if e := n.dailyCycle(trigger, a == "daily.replan"); e != nil {
			return e
		}
		if a == "daily.runNow" {
			n.refreshDiary(n.today)
		}
		return nil
	case "codex.scanRecent":
		if n.extra["cloudMode"] == true {
			return errors.New("云端不会读取服务器或用户电脑上的 Codex 聊天目录。")
		}
		if e := n.markUndo("扫描最近的 Codex 对话"); e != nil {
			return e
		}
		if _, e := n.scanHistory(); e != nil {
			return e
		}
		n.refreshDiary(n.today)
		return nil
	case "capture.reanalyze", "task.reanalyze":
		cs := byID(rows(n.state["captures"]))
		ids := []string{}
		if a == "capture.reanalyze" {
			id := first(b["captureId"])
			if cs[id] == nil || !actionable(cs[id]) {
				return errors.New("这条记录不能作为新的任务依据")
			}
			if e := n.markUndo("重新分析一条原始记录"); e != nil {
				return e
			}
			cs[id]["status"] = "unprocessed"
			ids = append(ids, id)
		} else {
			task := byID(rows(n.state["tasks"]))[first(b["taskId"])]
			if task == nil {
				return errors.New("没有找到这项任务")
			}
			for _, id := range stringsOf(task["sourceCaptureIds"]) {
				if cs[id] != nil && actionable(cs[id]) {
					cs[id]["status"] = "unprocessed"
					ids = append(ids, id)
				}
			}
			if len(ids) == 0 {
				return errors.New("这项任务还没有可重新分析的用户原文")
			}
			if e := n.markUndo("重新分析任务：" + first(task["title"])); e != nil {
				return e
			}
		}
		if e := n.organize(ids); e != nil {
			return e
		}
		n.refreshDiary(n.today)
		return nil
	case "todayTodo.saveColumn", "todayTodo.deleteColumn", "todayTodo.assignColumn", "todayTodo.add", "todayTodo.adoptSuggestion", "todayTodo.dismissSuggestion", "todayTodo.complete", "todayTodo.reopen", "todayTodo.togglePin", "todayTodo.delete", "todayTodo.defer", "todayTodo.commentAdd", "todayTodo.commentDelete", "todayTodo.reorder",
		"capture.add", "capture.hide", "capture.restoreHidden", "capture.setFavorite", "capture.delete", "capture.annotationAdd", "capture.annotationDelete", "capture.refreshTitle", "capture.toggleChecklistItem",
		"trash.restore", "settings.update", "task.createEmpty", "task.update", "task.stepComplete", "task.stepsReplace", "task.toggleDone", "schedule.move", "schedule.resize", "schedule.complete", "schedule.skip", "schedule.removeToday", "schedule.postpone", "schedule.delete", "schedule.convert", "cloud.merge", "proposal.reject", "proposal.defer", "plan.preview", "planning-profile.toggle", "plan.confirm", "plan.cancel", "data.import", "calendar.add", "proposal.apply", "proposal.applyAll", "proposal.editApply", "undo":
		if a == "todayTodo.commentAdd" && commentClientID.MatchString(first(b["commentId"])) {
			todo := byID(rows(n.state["dailyTasks"]))[first(b["todoId"])]
			if old := byID(rows(todo["comments"]))[first(b["commentId"])]; old != nil {
				if first(old["rawContent"], old["content"]) != clean(b["content"], 5000) || !slices.Equal(childIDs(rows(old["attachments"])), stringsOf(b["attachmentIds"])) {
					return errors.New("这个笔记编号已用于另一条内容")
				}
				return nil
			}
		}
		if e := n.prepareAction(a); e != nil {
			return e
		}
		before := wire(pick(n.state, undoFields))
		if e := n.apply(); e != nil {
			return e
		}
		if n.label != "" {
			if e := n.saveUndo(n.label, before); e != nil {
				return e
			}
		}
		if a == "cloud.merge" {
			n.dedupeTodos(n.today)
		}
		if n.previewReason != "" {
			n.preview(n.previewReason)
		}
		if n.refresh {
			n.refreshDiary(n.today)
		}
		return nil
	default:
		return errors.New("不支持这个操作")
	}
}
