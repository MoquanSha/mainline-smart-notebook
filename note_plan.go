package main

import (
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

func currentStep(t row) row { return byID(rows(t["steps"]))[first(t["currentStepId"])] }
func ownerRank(t row) int {
	switch first(currentStep(t)["owner"], t["owner"]) {
	case "me":
		return 0
	case "both":
		return 1
	}
	return 2
}
func taskPriority(t row, today string) (int, float64) {
	base, _ := time.Parse("2006-01-02", today)
	due := first(t["dueDate"])
	urgent := t["urgency"] == "urgent" || (due != "" && due <= base.AddDate(0, 0, 2).Format("2006-01-02"))
	q := 0
	if t["importance"] == "not_important" {
		q += 2
	}
	if !urgent {
		q++
	}
	score := 20.
	switch t["priority"] {
	case "high":
		score = 80
	case "normal":
		score = 45
	}
	st := currentStep(t)
	if d, e := time.Parse("2006-01-02", first(st["dueDate"], due)); e == nil {
		days := d.Sub(base).Hours() / 24
		switch {
		case days <= 0:
			score += 100
		case days <= 2:
			score += 70
		case days <= 7:
			score += 35
		}
	}
	if p := number(t["progress"]); p > 0 && p < 100 {
		score += 30 + p/5
	}
	if first(st["startDate"], t["startDate"]) > today {
		score -= 200
	}
	return q, score
}
func taskLess(a, b row, today string) bool {
	if x, y := ownerRank(a), ownerRank(b); x != y {
		return x < y
	}
	qa, sa := taskPriority(a, today)
	qb, sb := taskPriority(b, today)
	if qa != qb {
		return qa < qb
	}
	if sa != sb {
		return sa > sb
	}
	return millis(first(a["lastActivityAt"], a["updatedAt"])) > millis(first(b["lastActivityAt"], b["updatedAt"]))
}
func protectedSession(r row, cutoff float64) bool {
	start, ok := r["startMinutes"]
	return r["fixed"] == true || r["status"] != "planned" || (ok && number(start) <= cutoff)
}
func protectedTodo(t row, cutoff float64) bool {
	m := clockMinutes(t["suggestedStartTime"])
	return first(t["fixedStartTime"]) != "" || t["status"] != "planned" || (m >= 0 && float64(m) <= cutoff)
}
func (n *noteChange) cutoff() float64 {
	t, _ := time.Parse(time.RFC3339Nano, n.now)
	t = t.Local()
	return float64(t.Hour()*60 + t.Minute())
}

var wish = regexp.MustCompile(`^(?:我(?:希望|觉得|认为)|需要你确认|加一个|能不能|是否可以|不是.+而是)`)

func trackFor(t row, tracks []row) row {
	text := strings.ToLower(strings.Join([]string{first(t["title"]), first(t["project"]), first(t["nextAction"]), first(t["why"]), first(t["description"])}, " "))
	for _, tr := range tracks {
		for _, k := range stringsOf(tr["keywords"]) {
			if strings.Contains(text, strings.ToLower(k)) {
				return tr
			}
		}
	}
	return nil
}
func (n *noteChange) planCandidates(tracks []row) []row {
	eligible := []row{}
	for _, t := range rows(n.state["tasks"]) {
		if !oneOf(first(t["status"]), "active", "verifying", "planned") || first(t["startDate"]) > n.today {
			continue
		}
		st := currentStep(t)
		act := clean(first(st["title"], t["nextAction"], t["title"]), 240)
		if act == "" || first(st["owner"], t["owner"]) == "ai" || (t["description"] == "原文明确表达了接下来需要推进的事情。" && wish.MatchString(act)) {
			continue
		}
		eligible = append(eligible, t)
	}
	sort.SliceStable(eligible, func(i, j int) bool { return taskLess(eligible[i], eligible[j], n.today) })
	out := []row{}
	seen := map[string]bool{}
	add := func(t row) {
		id := rowID(t)
		if !seen[id] {
			out = append(out, t)
			seen[id] = true
		}
	}
	for _, tr := range tracks {
		for _, t := range eligible {
			if rowID(trackFor(t, tracks)) == rowID(tr) {
				add(t)
				break
			}
		}
	}
	for _, t := range eligible {
		if len(out) >= 3 {
			break
		}
		if ownerRank(t) == 0 && (t["dueDate"] == n.today || t["urgency"] == "urgent") {
			add(t)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		x, y := minutesOr(trackFor(a, tracks)["priority"], 99), minutesOr(trackFor(b, tracks)["priority"], 99)
		if x != y {
			return x < y
		}
		return taskLess(a, b, n.today)
	})
	return out
}
func rationale(tr row) string { return first(tr["sourceLabel"]) + " · " + first(tr["rationale"]) }
func (n *noteChange) buildPlan() row {
	d := n.day()
	cutoff := n.cutoff()
	settings := obj(n.state["settings"])
	excludedIDs, excludedTracks := map[string]bool{}, map[string]bool{}
	protected, kept := []row{}, []row{}
	exclude := func(r row, id string) {
		if first(r[id]) != "" {
			excludedIDs[first(r[id])] = true
		}
		if t := first(r["planningTrackId"]); t != "" {
			excludedTracks[t] = true
		}
	}
	effort := 0.
	for _, s := range rows(d["sessions"]) {
		if s["status"] == "done" || s["status"] == "skipped" || (s["status"] == "postponed" && s["deferredTo"] != "later_today") {
			exclude(s, "taskId")
		}
		if protectedSession(s, cutoff) {
			protected = append(protected, cloneRow(s))
			if s["fixed"] == true && number(s["startMinutes"]) >= cutoff && oneOf(first(s["scheduleType"]), "preparation", "travel") && s["status"] == "planned" {
				effort += number(s["durationMinutes"])
			}
		}
	}
	for _, t := range rows(n.state["dailyTasks"]) {
		if t["date"] != n.today {
			continue
		}
		if t["status"] == "done" || t["status"] == "skipped" || (t["status"] == "postponed" && t["deferredTo"] == "tomorrow") {
			exclude(t, "relatedTaskId")
		}
		if protectedTodo(t, cutoff) {
			kept = append(kept, cloneRow(t))
		}
	}
	tracks := []row{}
	for _, tr := range rows(obj(n.state["planningProfile"])["tracks"]) {
		if tr["active"] == true {
			tracks = append(tracks, tr)
		}
	}
	sort.SliceStable(tracks, func(i, j int) bool { return number(tracks[i]["priority"]) < number(tracks[j]["priority"]) })
	daily, ids := []row{}, []string{}
	covered := map[string]bool{}
	for _, t := range n.planCandidates(tracks) {
		if excludedIDs[rowID(t)] {
			continue
		}
		ids = append(ids, rowID(t))
		st := currentStep(t)
		tr := trackFor(t, tracks)
		tier := "normal"
		if len(daily) == 0 {
			tier = "core"
		} else if len(daily) > 4 {
			tier = "optional"
		}
		source := "long_term"
		if t["status"] == "verifying" {
			source = "verification"
		}
		why := "来自已确认的长期任务与最近进展。"
		if tr != nil {
			why = rationale(tr)
			covered[rowID(tr)] = true
		}
		item := row{"id": makeID("daily-task"), "date": n.today, "title": first(st["title"], t["nextAction"], t["title"]), "description": first(t["description"], t["why"]), "source": source, "relatedTaskId": rowID(t), "estimatedMinutes": minutesOr(st["estimatedMinutes"], minutesOr(t["estimatedMinutes"], 60)), "tier": tier, "status": "planned", "completionCriteria": first(st["title"], t["completionCriteria"], t["nextAction"], t["title"]), "suggestedStartTime": "", "requiresConfirmation": false, "sourceCaptureIds": stringsOf(t["sourceCaptureIds"]), "planningTrackId": rowID(tr), "planRationale": why}
		if v, ok := t["priority"]; ok {
			item["priority"] = v
		}
		daily = append(daily, item)
	}
	for _, tr := range tracks {
		if len(daily) >= 3 {
			break
		}
		if excludedTracks[rowID(tr)] || covered[rowID(tr)] {
			continue
		}
		mins := 45
		if rowID(tr) == "embodied-learning" {
			mins = 75
		}
		tier, priority := "normal", "normal"
		if len(daily) == 0 {
			tier, priority = "core", "high"
		}
		daily = append(daily, row{"id": makeID("daily-task"), "date": n.today, "title": tr["nextAction"], "description": tr["goal"], "source": "profile", "relatedTaskId": "", "estimatedMinutes": mins, "tier": tier, "priority": priority, "status": "planned", "completionCriteria": tr["nextAction"], "suggestedStartTime": "", "requiresConfirmation": true, "sourceCaptureIds": []string{}, "planningTrackId": rowID(tr), "planRationale": rationale(tr)})
	}
	cursor := max(number(settings["workdayStart"])*60+30, math.Ceil(cutoff/15)*15+15)
	remain := max(0, math.Floor(number(settings["dailyCapacityMinutes"])*.6)-effort)
	sessions := append([]row{}, protected...)
	tasks := byID(rows(n.state["tasks"]))
	for _, d := range daily[:min(len(daily), 3)] {
		if remain < 30 {
			break
		}
		t := tasks[first(d["relatedTaskId"])]
		if oneOf(first(t["status"]), "blocked", "waiting") || d["tier"] == "optional" {
			continue
		}
		st := currentStep(t)
		dur := min(90, max(30, minutesOr(st["estimatedMinutes"], minutesOr(t["estimatedMinutes"], minutesOr(d["estimatedMinutes"], 30)))), remain)
		if cursor+dur > 720 && cursor < 780 {
			cursor = 780
		}
		for {
			prev := cursor
			for _, s := range protected {
				start := number(s["startMinutes"])
				end := start + number(s["durationMinutes"])
				if cursor < end && cursor+dur > start {
					cursor = end + 15
				}
			}
			if prev == cursor {
				break
			}
		}
		if cursor+dur > number(settings["workdayEnd"])*60 {
			break
		}
		title := first(st["title"], t["nextAction"], t["title"], d["title"])
		sessions = append(sessions, row{"id": makeID("session"), "taskId": rowID(t), "title": title, "startMinutes": cursor, "durationMinutes": dur, "owner": first(st["owner"], t["owner"], "me"), "status": "planned", "scheduleType": "flexible", "planningTrackId": first(d["planningTrackId"]), "planRationale": first(d["planRationale"]), "originalSuggestion": row{"startMinutes": cursor, "durationMinutes": dur, "title": title}})
		d["suggestedStartTime"] = clockValue(cursor)
		d["requiresConfirmation"] = true
		cursor += dur + 30
		remain -= dur
	}
	sortSessions(sessions)
	return row{"id": makeID("plan"), "createdAt": n.now, "reason": "只从当前时段开始更新日程：已经开始、已经过去或固定的时间块会原样保留。再从你的长期主线中选择可验证的下一步，只为你本人或共同完成的事项生成至多三个可调整时间块。聊天记录只作为补充证据，剩余时间留给切换、低估工时和突发变化。", "taskIds": ids, "sessions": sessions, "dailyTasks": append(kept, daily...)}
}
func (n *noteChange) confirmPlan() {
	plan := obj(n.state["pendingPlan"])
	if plan == nil {
		n.refresh = false
		return
	}
	n.label = "采用新的今日计划"
	d := n.day()
	cutoff := n.cutoff()
	sessions := rows(plan["sessions"])
	daily := rows(plan["dailyTasks"])
	si, di := byID(sessions), byID(daily)
	ids := stringsOf(plan["taskIds"])
	for _, s := range rows(d["sessions"]) {
		if protectedSession(s, cutoff) {
			if si[rowID(s)] == nil {
				sessions = append(sessions, s)
			}
			if id := first(s["taskId"]); id != "" && !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	other := []row{}
	for _, t := range rows(n.state["dailyTasks"]) {
		if t["date"] != d["date"] {
			other = append(other, t)
			continue
		}
		if protectedTodo(t, cutoff) {
			if di[rowID(t)] == nil {
				daily = append(daily, t)
			}
			if id := first(t["relatedTaskId"]); id != "" && !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	sortSessions(sessions)
	d["sessions"] = sessions
	d["taskIds"] = ids
	n.state["dailyTasks"] = append(other, daily...)
	for _, t := range daily {
		n.link("daily_task", rowID(t), stringsOf(t["sourceCaptureIds"]))
	}
	d["planReason"] = plan["reason"]
	n.addEvent("plan", "采用新的今日安排", strconv.Itoa(len(ids))+" 项任务已重新安排，仍可直接拖动调整。", "ai", "", "")
	n.state["pendingPlan"] = nil
}
