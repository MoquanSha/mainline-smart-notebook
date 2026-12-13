package main

import (
	"fmt"
	"strings"
	"time"
)

func normalizeJournal(c row, now string) {
	original := journalText(first(c["content"]))
	organized := journalText(first(c["organizedContent"], original))
	c["organizedContent"] = organized
	status := "lightly_organized"
	if organized == original {
		status = "original"
	}
	c["organizationStatus"] = enum(first(c["organizationStatus"]), status, "original", "lightly_organized", "ai_organized")
	items := []row{}
	for i, r := range rows(c["checklistItems"]) {
		if s := clean(r["text"], 120); s != "" {
			items = append(items, row{"id": first(clean(r["id"], 160), fmt.Sprintf("%s-check-%d", rowID(c), i+1)), "text": s, "checked": r["checked"] == true})
		}
	}
	if len(items) == 0 {
		items = checklist(original, rowID(c))
	}
	c["checklistItems"] = items
	c["organizationSummary"] = clean(c["organizationSummary"], 500)
	title := titleCandidate(first(c["journalTitle"]))
	if oneOf(title, "", "标题", "新标题", "记录", "笔记", "想法", "随手记", "灵光一现", "未命名灵光") {
		title = inferTitle(c)
	}
	c["journalTitle"] = shortenTitle(title)
	c["journalTitleSource"] = enum(first(c["journalTitleSource"]), "rules", "codex", "deepseek")
	for _, k := range strings.Fields("journalTitleUpdatedAt favoritedAt hiddenAt trashedAt purgeAt") {
		c[k] = clean(c[k], 40)
	}
	c["trashOrigin"] = clean(c["trashOrigin"], 80)
	if first(c["favoritedAt"]) != "" {
		c["hiddenAt"] = ""
	}
	annotations := []row{}
	for i, r := range rows(c["annotations"]) {
		if content := clean(r["content"], 8000); content != "" {
			annotations = append(annotations, row{"id": first(clean(r["id"], 160), fmt.Sprintf("%s-annotation-%d", rowID(c), i+1)), "kind": enum(first(r["kind"]), "note", "evaluation"), "content": content, "rawContent": clean(first(r["rawContent"], r["content"]), 8000), "organizedBy": enum(first(r["organizedBy"]), "rules", "codex", "deepseek"), "organizationStatus": enum(first(r["organizationStatus"]), "fallback", "organized"), "createdAt": first(r["createdAt"], c["occurredAt"], now)})
		}
	}
	c["annotations"] = annotations
	if c["entryKind"] == "journal_entry" {
		c["journalDate"] = clean(first(c["journalDate"], c["occurredAt"], c["createdAt"]), 10)
	}
}
func normalizedProfile(p, defaults row) row {
	out := []row{}
	saved := byID(rows(p["tracks"]))
	for _, f := range rows(defaults["tracks"]) {
		r := saved[rowID(f)]
		t := overlay(f, r)
		for k, lim := range map[string]int{"title": 80, "goal": 300, "milestone": 300, "nextAction": 300, "weeklyCadence": 60, "sourceLabel": 80, "rationale": 400, "aiPreparation": 400} {
			t[k] = clean(first(r[k], f[k]), lim)
		}
		t["active"] = r["active"] != false
		t["priority"] = max(1, min(9, minutesOr(r["priority"], number(f["priority"]))))
		if keys := stringsOf(r["keywords"]); len(keys) > 0 {
			out := []string{}
			for _, k := range keys {
				if v := clean(k, 80); v != "" {
					out = append(out, v)
				}
			}
			t["keywords"] = head(out, 24)
		} else {
			t["keywords"] = f["keywords"]
		}
		out = append(out, t)
	}
	return row{"summary": clean(first(p["summary"], defaults["summary"]), 500), "updatedAt": clean(first(p["updatedAt"], defaults["updatedAt"]), 40), "tracks": out}
}
func (n *noteChange) normalize() {
	s := n.state
	m := obj(s["meta"])
	if m == nil {
		m = row{}
		s["meta"] = m
	}
	m["schemaVersion"] = 4
	for _, k := range strings.Fields("tasks captures timeline days proposals dailyTasks sourceLinks sourceFileStates syncRuns aiRuns errors actionHistory undoStack") {
		s[k] = rows(s[k])
	}
	for _, k := range []string{"processedCodexMessageIds", "processedHookEventIds"} {
		s[k] = stringsOf(s[k])
	}
	s["undoStack"] = tail(rows(s["undoStack"]), 1)
	for _, t := range rows(s["tasks"]) {
		normalizeTask(t, n.now)
	}
	seen := map[string]bool{}
	for _, c := range rows(s["captures"]) {
		if c["source"] == "codex" && c["kind"] == "user_prompt" {
			if t := stripEnvelope(c["content"]); t != "" {
				c["content"] = t
			}
		}
		if first(c["messageId"]) == "" {
			if id, ok := c["id"]; ok {
				c["messageId"] = id
			}
		}
		c["contentHash"] = fingerprint(first(c["content"]))
		key := strings.Join([]string{first(c["sessionId"]), first(c["kind"]), first(c["occurredAt"])}, "|")
		c["actionable"] = !seen[key] && actionable(c)
		if c["actionable"] == false && c["status"] == "unprocessed" {
			c["status"] = "ignored"
		}
		normalizeJournal(c, n.now)
		seen[key] = true
	}
	captures := byID(rows(s["captures"]))
	for _, e := range rows(s["timeline"]) {
		if c := captures[first(e["captureId"])]; e["kind"] == "capture" && first(c["content"]) != "" {
			e["title"] = clean(c["content"], 72)
		}
	}
	for _, d := range rows(s["days"]) {
		d["periods"] = rows(d["periods"])
		d["manualInputs"] = normalizedInputs(d["manualInputs"], n.now)
		d["synthesisSource"] = enum(first(d["synthesisSource"]), "rules", "llm")
		d["synthesisUpdatedAt"] = first(d["synthesisUpdatedAt"])
	}
	for _, p := range rows(s["proposals"]) {
		p["steps"] = rows(p["steps"])
	}
	for _, t := range rows(s["dailyTasks"]) {
		t["comments"] = rows(t["comments"])
		t["proposedAt"] = clean(first(t["proposedAt"], t["createdAt"], t["updatedAt"]), 40)
		t["scheduledFor"] = clean(t["scheduledFor"], 10)
		t["trashedAt"] = clean(t["trashedAt"], 40)
		t["purgeAt"] = clean(t["purgeAt"], 40)
		t["trashOrigin"] = clean(t["trashOrigin"], 80)
	}
	expired := map[string]bool{}
	for _, k := range []string{"captures", "dailyTasks"} {
		rs := []row{}
		for _, t := range rows(s[k]) {
			past := false
			if first(t["trashedAt"]) != "" {
				at := millis(t["purgeAt"])
				if first(t["purgeAt"]) == "" {
					at = millis(t["trashedAt"]) + int64(15*24*time.Hour/time.Millisecond)
				}
				past = at > 0 && at <= millis(n.now)
			}
			if past {
				if k == "captures" {
					expired[rowID(t)] = true
				}
			} else {
				rs = append(rs, t)
			}
		}
		s[k] = rs
	}
	if len(expired) > 0 {
		rs := []row{}
		for _, l := range rows(s["sourceLinks"]) {
			if !expired[first(l["captureId"])] {
				rs = append(rs, l)
			}
		}
		s["sourceLinks"] = rs
	}
	s["planningProfile"] = normalizedProfile(obj(s["planningProfile"]), obj(n.body["defaults"]))
	settings := obj(s["settings"])
	if settings == nil {
		settings = row{}
		s["settings"] = settings
	}
	for k, v := range map[string]string{"aiMode": "codex", "deepseekModel": "deepseek-v4-flash", "codexHistoryLastScanAt": "", "codexSessionsDir": first(n.body["defaultDir"]), "dailyRunTime": "00:00", "providerApiBase": "https://api.deepseek.com"} {
		settings[k] = first(settings[k], v)
	}
	for _, k := range strings.Fields("autoPinHighPriorityTodos autoScanCodexHistory autoUpdateEnabled") {
		if settings[k] == nil {
			settings[k] = true
		}
	}
	for k, lim := range map[string][3]float64{"codexHistoryLookbackDays": {3, 1, 14}, "maxTokens": {4000, 256, 32000}, "timeoutSeconds": {120, 10, 600}, "temperature": {0.2, 0, 2}, "retryCount": {1, 0, 3}} {
		v := number(settings[k])
		if settings[k] == nil || ((k != "temperature" && k != "retryCount") && v == 0) {
			v = lim[0]
		}
		settings[k] = min(lim[2], max(lim[1], v))
	}
	settings["autoPlanGeneratedDates"] = stringsOf(settings["autoPlanGeneratedDates"])
	for _, k := range strings.Fields("lastSuccessfulAiRunAt lastDailyRunDate lastSyncAt") {
		m[k] = first(m[k])
	}
	for _, k := range strings.Fields("scannedFileCount importErrorCount") {
		if m[k] == nil {
			m[k] = 0
		}
	}
	m["dismissedTodayTodoSuggestionIds"] = stringsOf(m["dismissedTodayTodoSuggestionIds"])
}
