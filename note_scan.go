package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
)

var envelopes = []*regexp.Regexp{regexp.MustCompile(`(?is)<in-app-browser-context.*?</in-app-browser-context>`), regexp.MustCompile(`(?is)<recommended_plugins>.*?</recommended_plugins>`), regexp.MustCompile(`(?is)<oai-mem-citation>.*?</oai-mem-citation>`), regexp.MustCompile(`(?i)^\s*##\s*My request for Codex:\s*`), regexp.MustCompile(`\[\]\s*`)}
var heartbeat = regexp.MustCompile(`(?i)<heartbeat>|<automation_id>|<current_time>`)

func stripEnvelope(v any) string {
	s := clean(v, 12000)
	for _, r := range envelopes {
		s = r.ReplaceAllString(s, "")
	}
	s = strings.TrimSpace(s)
	if heartbeat.MatchString(s) {
		return ""
	}
	u := utf16.Encode([]rune(s))
	if len(u)%2 == 0 {
		mid := len(u) / 2
		a := strings.TrimSpace(string(utf16.Decode(u[:mid])))
		if a == strings.TrimSpace(string(utf16.Decode(u[mid:]))) {
			return a
		}
	}
	return s
}
func actionable(c row) bool {
	if first(c["hiddenAt"], c["favoritedAt"]) != "" || !oneOf(first(c["kind"]), "user_prompt", "note", "import") {
		return false
	}
	s := clean(c["content"], 20000)
	if c["source"] == "codex" || c["kind"] == "user_prompt" {
		s = stripEnvelope(c["content"])
	}
	return s != "" && !heartbeat.MatchString(s)
}
func (n *noteChange) recordError(kind, message string) {
	msg := clean(message, 1000)
	if msg != "" {
		n.state["errors"] = head(append([]row{{"id": makeID("error"), "type": kind, "message": msg, "occurredAt": n.now, "resolved": false}}, rows(n.state["errors"])...), 100)
	}
}
func (n *noteChange) captureEvent(c row, kind, title, detail string) {
	ev := row{"id": makeID("event"), "kind": kind, "title": first(clean(title, 180), "新增一条工作记录"), "detail": clean(detail, 1600), "occurredAt": c["occurredAt"], "source": "codex", "taskId": "", "captureId": rowID(c)}
	n.state["timeline"] = append(rows(n.state["timeline"]), ev)
	date := localDay(c["occurredAt"])
	d := n.dayAt(date)
	d["eventIds"] = append(stringsOf(d["eventIds"]), rowID(ev))
}
func (n *noteChange) hookEvents(es []row) {
	ids := stringsOf(n.state["processedHookEventIds"])
	seen := map[string]bool{}
	for _, id := range ids {
		seen[id] = true
	}
	for _, e := range es {
		id := rowID(e)
		if seen[id] {
			continue
		}
		ids = append(ids, id)
		seen[id] = true
		kind := first(e["kind"])
		content := clean(e["content"], 20000)
		if kind == "user_prompt" {
			content = stripEnvelope(e["content"])
		}
		if content == "" {
			continue
		}
		c := row{"id": "capture-" + id, "source": "codex", "kind": kind, "content": content, "occurredAt": first(e["occurredAt"], n.now), "sessionId": first(e["sessionId"]), "turnId": first(e["turnId"]), "cwd": first(e["cwd"]), "messageId": id, "contentHash": fingerprint(content), "status": "processed"}
		c["actionable"] = actionable(c)
		if c["actionable"] == true {
			c["status"] = "unprocessed"
		}
		if obj(n.state["settings"])["redactSecrets"] == true {
			c["content"] = redactContent(content)
		}
		n.state["captures"] = append(rows(n.state["captures"]), c)
		if kind == "assistant_result" {
			n.captureEvent(c, "result", "Codex 完成了一次工作", clean(e["content"], 420))
		} else {
			n.captureEvent(c, "capture", clean(e["content"], 72), "新输入已进入收件箱，等待 AI 结合长期任务整理。")
		}
	}
	n.state["processedHookEventIds"] = tail(ids, 10000)
}

type sessionFile struct {
	path     string
	modified time.Time
	size     int64
}

func recentSessions(dir string, days float64) ([]sessionFile, error) {
	list := []sessionFile{}
	if _, e := os.Stat(dir); os.IsNotExist(e) {
		return list, nil
	}
	cutoff := time.Now().Add(-time.Duration(min(14, max(1, days)) * 24 * float64(time.Hour)))
	e := filepath.WalkDir(dir, func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if !d.Type().IsRegular() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		i, e := d.Info()
		if e != nil {
			return e
		}
		if !i.ModTime().Before(cutoff) {
			list = append(list, sessionFile{path, i.ModTime(), i.Size()})
		}
		return nil
	})
	sort.SliceStable(list, func(i, j int) bool { return list[i].modified.After(list[j].modified) })
	return head(list, 50), e
}

var sessionSuffix = regexp.MustCompile(`(?i)([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$`)
var safeStem = regexp.MustCompile(`(?i)[^a-z0-9_-]`)

func sessionLines(file sessionFile, limit int64) ([]string, error) {
	f, e := os.Open(file.path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	l := min(file.size, limit)
	b := make([]byte, l)
	if l > 0 {
		if _, e := f.ReadAt(b, file.size-l); e != nil {
			return nil, e
		}
	}
	s := strings.ToValidUTF8(string(b), "�")
	if file.size > l {
		_, remainder, ok := strings.Cut(s, "\n")
		if ok {
			s = remainder
		}
	}
	return strings.FieldsFunc(s, func(r rune) bool { return r == '\r' || r == '\n' }), nil
}
func scanMessage(rec row, sid, cwd, now string) row {
	p := obj(rec["payload"])
	typ, role, phase := first(p["type"]), first(p["role"]), first(p["phase"])
	var content, kind string
	id := clean(first(p["id"], rec["id"]), 240)
	includeID := false
	switch {
	case rec["type"] == "event_msg" && typ == "user_message":
		kind = "user_prompt"
		content = stripEnvelope(p["message"])
		includeID = true
	case rec["type"] == "response_item" && typ == "message" && role == "assistant" && oneOf(phase, "commentary", "final_answer"):
		kind = "assistant_commentary"
		if phase == "final_answer" {
			kind = "assistant_result"
		}
		parts := []string{}
		for _, c := range rows(p["content"]) {
			if c["type"] == "output_text" {
				if t, ok := c["text"].(string); ok {
					parts = append(parts, t)
				}
			}
		}
		content = stripEnvelope(strings.Join(parts, "\n"))
		includeID = true
	case rec["type"] == "event_msg" && typ == "agent_message":
		kind = "assistant_commentary"
		content = stripEnvelope(first(p["message"], p["text"]))
	case rec["type"] == "event_msg" && oneOf(typ, "task_started", "task_complete"):
		kind = typ
		content = "Codex 任务开始"
		if typ == "task_complete" {
			content = "Codex 任务完成"
		}
	default:
		return nil
	}
	if textLength(content) < 4 {
		return nil
	}
	r := row{"kind": kind, "content": content, "sessionId": sid, "occurredAt": first(rec["timestamp"], now), "cwd": cwd}
	if includeID {
		r["messageId"] = id
	}
	return r
}
func transcriptMarkdown(t row) string {
	sections := []string{}
	for _, e := range rows(t["entries"]) {
		heading := "你说"
		switch {
		case e["kind"] == "assistant_commentary":
			heading = "Codex 可见进度"
		case e["kind"] == "assistant_result" || e["role"] == "assistant":
			heading = "Codex 最终回答"
		case e["kind"] == "task_started":
			heading = "任务开始"
		case e["kind"] == "task_complete":
			heading = "任务结束"
		}
		sections = append(sections, "## "+heading+" · "+first(e["occurredAt"])+"\n\n"+clean(e["content"], 20000))
	}
	return strings.Join([]string{"# Codex 纯净对话", "", "> 自动生成的阅读副本。只保留用户提问、Codex 可见进度、最终回答和任务起止；原始会话文件未被修改。", "", "- 会话 ID：" + first(t["sessionId"]), "- 原始来源：" + first(t["sourcePath"]), "- 副本更新：" + first(t["updatedAt"]), "", strings.Join(sections, "\n\n---\n\n"), ""}, "\n")
}
func writeAtomic(path string, b []byte) error {
	f, e := os.CreateTemp(filepath.Dir(path), "mainline-*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(b)
	if e == nil {
		e = f.Sync()
	}
	cl := f.Close()
	if e != nil {
		return e
	}
	if cl != nil {
		return cl
	}
	return os.Rename(f.Name(), path)
}
func writeTranscript(dir, sid, path, now string, messages []row, redact bool) error {
	if len(messages) == 0 {
		return nil
	}
	if dir == "" || !filepath.IsAbs(dir) {
		return fmt.Errorf("当前账号的对话副本目录无效")
	}
	base := filepath.Join(dir, "codex-clean")
	structured, readable := filepath.Join(base, "structured"), filepath.Join(base, "readable")
	for _, d := range []string{structured, readable} {
		if e := os.MkdirAll(d, 0700); e != nil {
			return e
		}
	}
	stem := first(safeStem.ReplaceAllString(clean(sid, 180), "-"), "unknown-session")
	file := filepath.Join(structured, stem+".json")
	var old row
	if raw, e := os.ReadFile(file); e == nil {
		_ = json.Unmarshal(raw, &old)
	}
	items := rows(old["entries"])
	for _, e := range items {
		kind := first(e["kind"])
		if kind == "" {
			kind = "user_prompt"
			if e["role"] == "assistant" {
				kind = "assistant_result"
			}
		}
		e["id"] = sid + ":" + first(e["occurredAt"]) + ":" + kind
	}
	for _, r := range messages {
		kind := first(r["kind"])
		role := "user"
		if strings.HasPrefix(kind, "assistant_") {
			role = "assistant"
		} else if strings.HasPrefix(kind, "task_") {
			role = "system_event"
		}
		s := clean(r["content"], 20000)
		if redact {
			s = redactContent(s)
		}
		items = append(items, row{"id": sid + ":" + first(r["occurredAt"]) + ":" + kind, "role": role, "kind": kind, "occurredAt": r["occurredAt"], "content": s})
	}
	items = orderedMerge(items, rowID, func(_, b row) row { return b })
	sort.SliceStable(items, func(i, j int) bool { return millis(items[i]["occurredAt"]) < millis(items[j]["occurredAt"]) })
	doc := row{"version": 1, "sessionId": sid, "sourcePath": path, "updatedAt": now, "rule": "Only user-visible prompts and assistant final answers are retained.", "entries": items}
	b, e := json.MarshalIndent(doc, "", "  ")
	if e != nil {
		return e
	}
	if e = writeAtomic(file, append(b, '\n')); e != nil {
		return e
	}
	return writeAtomic(filepath.Join(readable, stem+".md"), []byte(transcriptMarkdown(doc)))
}
func (n *noteChange) scan() error {
	s, m := obj(n.state["settings"]), obj(n.state["meta"])
	force := n.body["force"] == true
	n.value = 0
	if !force && (s["autoScanCodexHistory"] != true || millis(n.now)-millis(s["codexHistoryLastScanAt"]) < 300000) {
		return nil
	}
	files, e := recentSessions(first(s["codexSessionsDir"], n.body["defaultDir"]), minutesOr(s["codexHistoryLookbackDays"], 3))
	if e != nil {
		return e
	}
	m["scannedFileCount"] = len(files)
	m["importErrorCount"] = 0
	messages := []row{}
	filesSeen := rows(n.state["sourceFileStates"])
	budget := int64(40 << 20)
	failure := func(kind, path string, e error) {
		m["importErrorCount"] = number(m["importErrorCount"]) + 1
		n.recordError(kind, path+": "+e.Error())
	}
	for _, file := range files {
		if budget <= 0 {
			break
		}
		limit := min(8<<20, budget)
		budget -= limit
		lines, e := sessionLines(file, limit)
		if e != nil {
			failure("scan", file.path, e)
			continue
		}
		hash := fingerprint(strings.Join(lines, "\n"))
		var previous row
		for _, r := range filesSeen {
			if r["path"] == file.path {
				previous = r
				break
			}
		}
		modified := float64(file.modified.UnixNano()) / 1e6
		if !force && number(previous["modifiedAt"]) == modified && number(previous["size"]) == float64(file.size) && previous["fileHash"] == hash {
			continue
		}
		sid := fingerprint(file.path)
		if sm := sessionSuffix.FindStringSubmatch(file.path); sm != nil {
			sid = sm[1]
		}
		cwd := ""
		records := []row{}
		for _, l := range lines {
			var rec row
			if e := json.Unmarshal([]byte(l), &rec); e != nil {
				failure("jsonl", file.path, e)
				continue
			}
			if rec["type"] == "session_meta" {
				cwd = clean(obj(rec["payload"])["cwd"], 500)
			}
			if r := scanMessage(rec, sid, cwd, n.now); r != nil {
				records = append(records, r)
			}
		}
		if err := writeTranscript(os.Getenv("SMART_NOTEBOOK_DATA_DIR"), sid, file.path, n.now, records, s["redactSecrets"] == true); err != nil {
			return err
		}
		messages = append(messages, records...)
		info := row{"path": file.path, "modifiedAt": modified, "size": file.size, "fileHash": hash, "lastScannedAt": n.now, "importedCount": len(records), "error": ""}
		if previous == nil {
			filesSeen = append(filesSeen, info)
		} else {
			for k, v := range info {
				previous[k] = v
			}
		}
	}
	n.state["sourceFileStates"] = filesSeen
	ids := stringsOf(n.state["processedCodexMessageIds"])
	seen, contentSeen, occSeen := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, id := range ids {
		seen[id] = true
	}
	for _, c := range rows(n.state["captures"]) {
		prefix := first(c["sessionId"]) + "|" + first(c["kind"]) + "|"
		contentSeen[prefix+fingerprint(first(c["content"]))] = true
		occSeen[prefix+first(c["occurredAt"])] = true
	}
	selected := []row{}
	for _, r := range messages {
		r["id"] = strings.Join([]string{first(r["sessionId"]), first(r["occurredAt"]), first(r["kind"]), fingerprint(first(r["content"]))}, ":")
		if !seen[rowID(r)] {
			selected = append(selected, r)
		}
	}
	sort.SliceStable(selected, func(i, j int) bool { return millis(selected[i]["occurredAt"]) > millis(selected[j]["occurredAt"]) })
	selected = head(selected, 200)
	sort.SliceStable(selected, func(i, j int) bool { return millis(selected[i]["occurredAt"]) < millis(selected[j]["occurredAt"]) })
	imported := 0
	for _, r := range selected {
		id := rowID(r)
		if !seen[id] {
			ids = append(ids, id)
			seen[id] = true
		}
		kind := first(r["kind"])
		content := first(r["content"])
		prefix := first(r["sessionId"]) + "|" + kind + "|"
		hash := fingerprint(content)
		occ := prefix + first(r["occurredAt"])
		if contentSeen[prefix+hash] || occSeen[occ] {
			continue
		}
		contentSeen[prefix+hash] = true
		occSeen[occ] = true
		c := row{"id": "capture-history-" + fingerprint(id), "source": "codex", "kind": kind, "content": content, "occurredAt": r["occurredAt"], "sessionId": r["sessionId"], "turnId": "history-import", "cwd": r["cwd"], "status": "processed", "messageId": first(r["messageId"], id), "contentHash": hash, "actionable": oneOf(kind, "user_prompt", "note", "import")}
		if c["actionable"] == true {
			c["status"] = "unprocessed"
		}
		if s["redactSecrets"] == true {
			c["content"] = redactContent(content)
		}
		n.state["captures"] = append(rows(n.state["captures"]), c)
		k, title, detail := "capture", clean(content, 72), "从本机最近的 Codex 对话中补录，等待结合长期任务整理。"
		if strings.HasPrefix(kind, "assistant_") {
			k, title, detail = "result", "Codex 在另一段对话中给出最终结果", clean(content, 420)
		} else if kind == "task_complete" {
			k = "result"
		}
		n.captureEvent(c, k, title, detail)
		imported++
	}
	n.state["processedCodexMessageIds"] = tail(ids, 30000)
	s["codexHistoryLastScanAt"] = n.now
	m["recentHistoryImported"] = imported
	m["lastSyncAt"] = n.now
	n.value = imported
	return nil
}
