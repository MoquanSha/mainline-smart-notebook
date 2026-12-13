package main

import (
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"
	"time"
)

func step(r row, index int, current bool) row {
	id := clean(r["id"], 160)
	if id == "" {
		id = makeID("step")
	}
	status := "pending"
	if current {
		status = "current"
	}
	if r["status"] == "done" {
		status = "done"
	}
	order := float64(index)
	if v, ok := r["order"]; ok {
		order = number(v)
	}
	return row{"id": id, "title": first(clean(r["title"], 240), "明确这一步要完成的结果"), "owner": enum(textOf(r["owner"]), "me", "both", "ai"), "status": status, "order": order, "startDate": clean(r["startDate"], 10), "dueDate": clean(r["dueDate"], 10), "estimatedMinutes": max(0, min(1440, number(r["estimatedMinutes"]))), "completedAt": clean(r["completedAt"], 40)}
}
func normalizeTask(t row, now string) row {
	steps := []row{}
	for i, r := range rows(t["steps"]) {
		steps = append(steps, step(r, i, r["status"] == "current"))
	}
	if len(steps) == 0 && t["status"] != "done" {
		s := copyRow(t)
		delete(s, "id")
		s["title"] = first(t["nextAction"], t["title"])
		steps = append(steps, step(s, 0, true))
	}
	sort.SliceStable(steps, func(i, j int) bool { return number(steps[i]["order"]) < number(steps[j]["order"]) })
	for i, s := range steps {
		s["order"] = i
	}
	if t["status"] == "done" {
		for _, s := range steps {
			s["status"] = "done"
			s["completedAt"] = first(s["completedAt"], t["completedAt"], t["updatedAt"], now)
		}
		t["currentStepId"] = ""
		t["nextAction"] = ""
		t["progress"] = 100
	} else {
		var current row
		priority := 4
		done := 0
		for _, s := range steps {
			if s["status"] == "done" {
				done++
				continue
			}
			p := 3
			if s["status"] == "current" {
				p = 2
			}
			if s["id"] == t["currentStepId"] {
				p = 1
			}
			if p < priority {
				current = s
				priority = p
			}
		}
		for _, s := range steps {
			if s["status"] != "done" {
				s["status"] = "pending"
				if s["id"] == current["id"] {
					s["status"] = "current"
				}
			}
		}
		t["currentStepId"] = rowID(current)
		t["nextAction"] = first(current["title"], t["nextAction"], t["title"])
		if len(steps) > 1 {
			t["progress"] = math.Round(float64(done) * 100 / float64(len(steps)))
		}
	}
	t["steps"] = steps
	t["description"] = clean(first(t["description"], t["why"]), 1200)
	d := "percentage"
	if len(steps) > 1 {
		d = "checklist"
	}
	t["progressType"] = enum(textOf(t["progressType"]), d, "percentage", "stage", "checklist")
	t["importance"] = enum(textOf(t["importance"]), "important", "not_important")
	t["urgency"] = enum(textOf(t["urgency"]), "not_urgent", "urgent")
	stage := "planning"
	switch {
	case t["status"] == "done":
		stage = "stable"
	case t["status"] == "verifying":
		stage = "verifying"
	case number(t["progress"]) >= 50:
		stage = "executing"
	case number(t["progress"]) > 0:
		stage = "preparing"
	}
	t["currentStage"] = enum(textOf(t["currentStage"]), stage, "planning", "preparing", "executing", "verifying", "stable")
	t["lastActivityAt"] = clean(first(t["lastActivityAt"], t["updatedAt"], t["createdAt"]), 40)
	last := ""
	if len(steps) > 0 {
		last = textOf(steps[len(steps)-1]["title"])
	}
	t["completionCriteria"] = clean(first(t["completionCriteria"], last, "完成“"+textOf(t["title"])+"”并确认结果可用"), 500)
	t["sourceCaptureIds"] = stringsOf(t["sourceCaptureIds"])
	t["version"] = max(1, number(t["version"]))
	return t
}
func (n *noteChange) day() row { return n.dayAt(n.today) }
func (n *noteChange) dayAt(date string) row {
	ds := rows(n.state["days"])
	for _, d := range ds {
		if d["date"] == date {
			return d
		}
	}
	d := row{"date": date, "headline": "当天回顾", "summary": "新出现的计划、进展和成果会自动沉淀在这里。", "planReason": "根据长期任务和最近变化生成今天适合推进的部分。", "taskIds": []string{}, "sessions": []row{}, "eventIds": []string{}, "reflection": "", "tomorrowNote": "", "isClosed": false, "manualInputs": []row{}}
	n.state["days"] = append(ds, d)
	return d
}
func (n *noteChange) event(kind, title, detail, id string) {
	n.addEvent(kind, title, detail, "manual", id, "")
}
func (n *noteChange) task() error {
	tasks := rows(n.state["tasks"])
	b := n.body
	id := textOf(b["taskId"])
	t := byID(tasks)[id]
	action := textOf(b["action"])
	if action == "task.createEmpty" {
		next := "在顶部输入框补充这件事的具体内容"
		t = row{"id": makeID("task"), "title": "新的长期任务", "project": "未分类", "owner": "me", "priority": "normal", "status": "active", "progress": 0, "startDate": "", "dueDate": "", "estimatedMinutes": 60, "nextAction": next, "why": "由用户手动创建，等待补充上下文。", "createdAt": n.now, "updatedAt": n.now, "completedAt": "", "sourceCaptureIds": []string{}}
		n.label = "新建长期任务"
		n.state["tasks"] = append(tasks, normalizeTask(t, n.now))
		return nil
	}
	if action == "task.stepComplete" && (t == nil || t["status"] != "active") {
		return errors.New("没有找到可以继续的任务")
	}
	if t == nil {
		return errors.New("没有找到这项任务")
	}
	title := textOf(t["title"])
	switch action {
	case "task.update":
		n.label = "更新任务：" + title
		previous := number(t["progress"])
		patch := obj(b["patch"])
		for _, k := range strings.Fields("title project owner priority progress startDate dueDate estimatedMinutes nextAction why description status importance urgency progressType currentStage completionCriteria") {
			if v, ok := patch[k]; ok {
				t[k] = v
			}
		}
		progress := min(100, max(0, number(t["progress"])))
		t["progress"] = progress
		t["lastActivityAt"] = n.now
		t["version"] = max(1, number(t["version"])) + 1
		if progress >= 100 {
			t["status"] = "done"
			t["completedAt"] = n.now
		}
		if b["logProgress"] == true && progress != previous {
			n.event("progress", fmt.Sprintf("把“%s”推进到 %v%%", textOf(t["title"]), progress), textOf(t["nextAction"]), id)
		}
	case "task.stepComplete":
		normalizeTask(t, n.now)
		ss := rows(t["steps"])
		s := byID(ss)[first(b["stepId"], t["currentStepId"])]
		if s == nil || s["status"] == "done" {
			return errors.New("当前步骤已经完成")
		}
		n.label = "完成步骤：" + textOf(s["title"])
		s["status"] = "done"
		s["completedAt"] = n.now
		var next row
		done := 0
		for _, v := range ss {
			if v["status"] == "done" {
				done++
			} else if next == nil {
				next = v
			}
		}
		if next != nil {
			next["status"] = "current"
			t["currentStepId"] = next["id"]
			t["nextAction"] = next["title"]
			t["progress"] = math.Round(float64(done) * 100 / float64(len(ss)))
			n.event("progress", "完成一步："+textOf(s["title"]), "“"+title+"”继续到下一步："+textOf(next["title"]), id)
		} else {
			t["status"] = "done"
			t["progress"] = 100
			t["currentStepId"] = ""
			t["nextAction"] = ""
			t["completedAt"] = n.now
			n.event("result", "完成大计划："+title, "最后一步“"+textOf(s["title"])+"”已完成，整个计划自动结束。", id)
		}
		for _, v := range rows(n.day()["sessions"]) {
			if v["taskId"] == id && v["status"] == "planned" {
				v["status"] = "done"
			}
		}
	case "task.stepsReplace":
		incoming := rows(b["steps"])
		if len(incoming) == 0 {
			return errors.New("大计划至少需要一个步骤")
		}
		n.label = "调整任务步骤：" + title
		ss := []row{}
		t["status"] = "done"
		current := ""
		for i, r := range incoming[:min(8, len(incoming))] {
			v := step(r, i, r["status"] == "current")
			ss = append(ss, v)
			if v["status"] != "done" {
				t["status"] = "active"
			}
			if current == "" && v["status"] == "current" {
				current = rowID(v)
			}
		}
		t["steps"] = ss
		t["currentStepId"] = first(clean(b["currentStepId"], 160), current)
		t["completedAt"] = ""
		if t["status"] == "done" {
			t["completedAt"] = n.now
		}
		t["updatedAt"] = n.now
		normalizeTask(t, n.now)
	case "task.toggleDone":
		t["updatedAt"] = n.now
		if b["done"] == true {
			n.label = "完成任务：" + title
			t["status"] = "done"
			t["progress"] = 100
			t["completedAt"] = n.now
			normalizeTask(t, n.now)
			n.event("result", "完成："+title, "由用户明确标记完成。", id)
		} else {
			n.label = "重新打开：" + title
			t["status"] = "active"
			t["progress"] = min(number(t["progress"]), 90)
			t["completedAt"] = ""
			ss := rows(t["steps"])
			if len(ss) > 0 {
				s := ss[len(ss)-1]
				s["status"] = "current"
				s["completedAt"] = ""
				t["currentStepId"] = s["id"]
			}
			normalizeTask(t, n.now)
			n.event("progress", "重新继续："+title, textOf(t["nextAction"]), id)
		}
	default:
		return errors.New("未知任务操作")
	}
	t["updatedAt"] = n.now
	return nil
}
func (n *noteChange) schedule() error {
	d := n.day()
	ss := rows(d["sessions"])
	b := n.body
	s := byID(ss)[textOf(b["sessionId"])]
	if s == nil {
		return errors.New("没有找到这个时间块")
	}
	a := textOf(b["action"])
	now := time.Now()
	past := s["startMinutes"] != nil && number(s["startMinutes"]) <= float64(now.Hour()*60+now.Minute())
	title := textOf(s["title"])
	if past && oneOf(a, "schedule.move", "schedule.resize") {
		return errors.New("已经开始或过去的时间块不会被重新安排")
	}
	if past && oneOf(a, "schedule.delete", "schedule.convert") {
		return errors.New("已经开始或过去的时间块不会被移除或改写")
	}
	n.label = "更新时间块：" + title
	rs := rows(n.state["dailyTasks"])
	var task row
	for _, t := range rs {
		if t["date"] == d["date"] && t["relatedTaskId"] == s["taskId"] && t["title"] == s["title"] {
			task = t
			break
		}
	}
	switch a {
	case "schedule.move":
		n.label = "移动时间块：" + title
		settings := obj(n.state["settings"])
		start, end := number(settings["workdayStart"])*60, number(settings["workdayEnd"])*60
		if s["fixed"] == true {
			start, end = 0, 1440
		}
		s["startMinutes"] = max(start, min(end-number(s["durationMinutes"]), number(b["startMinutes"])))
	case "schedule.resize":
		n.label = "调整时长：" + title
		s["durationMinutes"] = max(30, min(240, number(b["durationMinutes"])))
	case "schedule.complete":
		s["status"] = "done"
		if task != nil {
			task["status"] = "done"
		}
	case "schedule.skip", "schedule.removeToday":
		for _, r := range []row{s, task} {
			if r != nil {
				r["status"] = "skipped"
				r["removedFromToday"] = a == "schedule.removeToday"
			}
		}
	case "schedule.postpone":
		dest := enum(textOf(b["to"]), "tomorrow", "later_today")
		for _, r := range []row{s, task} {
			if r != nil {
				r["status"] = "postponed"
				r["deferredTo"] = dest
			}
		}
		if task != nil && dest == "tomorrow" {
			n.state["dailyTasks"] = append(rs, overlay(task, row{"id": makeID("daily-task"), "date": n.tomorrow, "status": "planned", "source": "carry_over", "suggestedStartTime": "", "deferredTo": ""}))
		}
	case "schedule.delete":
		d["sessions"] = slices.DeleteFunc(ss, func(v row) bool { return v["id"] == s["id"] })
		if task != nil {
			n.state["dailyTasks"] = slices.DeleteFunc(rs, func(v row) bool { return v["id"] == task["id"] })
		}
	case "schedule.convert":
		if textOf(s["taskId"]) == "" {
			t := row{"id": makeID("task"), "title": title, "description": title, "project": "未分类", "owner": s["owner"], "priority": "normal", "importance": "important", "urgency": "not_urgent", "status": "active", "progress": 0, "startDate": "", "dueDate": "", "estimatedMinutes": s["durationMinutes"], "nextAction": title, "why": "由今日时间线转为长期任务", "createdAt": n.now, "updatedAt": n.now, "completedAt": "", "sourceCaptureIds": stringsOf(task["sourceCaptureIds"])}
			n.state["tasks"] = append(rows(n.state["tasks"]), normalizeTask(t, n.now))
			s["taskId"] = t["id"]
			n.link("task", rowID(t), stringsOf(t["sourceCaptureIds"]))
		}
	default:
		return errors.New("未知时间块操作")
	}
	return nil
}
func (n *noteChange) link(kind, id string, ids []string) {
	rs := rows(n.state["sourceLinks"])
	for _, k := range ids {
		if k != "" && !slices.ContainsFunc(rs, func(r row) bool { return r["entityType"] == kind && r["entityId"] == id && r["captureId"] == k }) {
			rs = append(rs, row{"id": makeID("source-link"), "entityType": kind, "entityId": id, "captureId": k, "createdAt": n.now})
		}
	}
	n.state["sourceLinks"] = rs
}
func (n *noteChange) cloudMerge() error {
	cs := obj(n.body["collections"])
	for _, k := range strings.Fields("tasks captures proposals dailyTasks days timeline sourceLinks syncRuns aiRuns") {
		list := []row{}
		idx := map[string]int{}
		for i, arr := range [][]row{rows(n.state[k]), rows(cs[k])} {
			for _, r := range arr {
				if k == "tasks" {
					normalizeTask(r, n.now)
				}
				if k == "days" {
					if rowID(r) == "" && textOf(r["date"]) != "" {
						r["id"] = "day_records_" + textOf(r["date"])
					}
					r["updatedAt"] = first(r["updatedAt"], r["synthesisUpdatedAt"])
				}
				id := rowID(r)
				if id == "" {
					continue
				}
				pos, exists := idx[id]
				if i == 0 {
					if exists {
						list[pos] = r
					} else {
						idx[id] = len(list)
						list = append(list, r)
					}
					continue
				}
				var old row
				if exists {
					old = list[pos]
				}
				if !exists || millis(first(r["updatedAt"], r["occurredAt"])) >= millis(first(old["updatedAt"], old["occurredAt"])) {
					v := overlay(old, r)
					if k == "dailyTasks" {
						mergeTodoColumn(v, old, r)
					}
					if ver, ok := r["version"]; ok {
						v["cloudVersion"] = ver
					} else {
						delete(v, "cloudVersion")
					}
					if exists {
						list[pos] = v
					} else {
						idx[id] = len(list)
						list = append(list, v)
					}
				} else if k == "dailyTasks" {
					mergeTodoColumn(old, old, r)
				}
			}
		}
		n.state[k] = list
	}
	if profile := obj(n.extra["planningProfile"]); profile != nil {
		n.state["planningProfile"] = profile
	}
	status := obj(n.state["status"])
	if status == nil {
		status = row{}
		n.state["status"] = status
	}
	status["lastSyncAt"] = n.now
	return nil
}
