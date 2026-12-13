package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

type syncError struct{ code, msg string }

func (e syncError) Error() string { return e.msg }

type syncRun struct {
	cfg              row
	dir, base, lease string
	client           *http.Client
	cloud            func(string, row) (row, error)
}

func (s *syncRun) local(path string, body row) (row, error) {
	method := "GET"
	var input io.Reader
	if body != nil {
		method = "POST"
		input = bytes.NewReader(wire(body))
	}
	req, e := http.NewRequest(method, s.base+path, input)
	if e != nil {
		return nil, e
	}
	req.Header.Set("X-Mainline-View", s.lease)
	req.Header.Set("X-Mainline-Sync", "1")
	req.Header.Set("Content-Type", "application/json")
	resp, e := s.client.Do(req)
	if e != nil {
		return nil, e
	}
	defer resp.Body.Close()
	var v row
	if e = json.NewDecoder(resp.Body).Decode(&v); e != nil {
		return nil, e
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("本地笔记服务返回 %d: %s", resp.StatusCode, textOf(v["error"]))
	}
	if path == "/api/sync-state" && !strings.EqualFold(filepath.Clean(textOf(obj(v["status"])["dataPath"])), filepath.Join(s.dir, "data", "notebook.json")) {
		return nil, errors.New("本地笔记与当前工作区不匹配")
	}
	if path == "/api/sync-state" || path == "/api/action" {
		for _, field := range []string{"captures", "dailyTasks", "tasks", "days"} {
			if !checkHomeScope(v[field], first(s.cfg["workspaceId"])) {
				return nil, errors.New("本地同步内容包含其他工作区的数据")
			}
		}
	}
	return v, nil
}
func (s *syncRun) merge(groups row) (row, error) {
	return s.local("/api/action", row{"action": "cloud.merge", "collections": groups})
}
func (s *syncRun) check(doc row) error {
	if !checkHomeScope(doc, first(s.cfg["workspaceId"])) {
		return errors.New("云端返回了其他工作区的数据")
	}
	return nil
}
func (s *syncRun) pull(cursor any) ([]row, any, error) {
	all := []row{}
	for i := 0; i < 120; i++ {
		res, e := s.cloud("sync.pull", row{"cursor": cursor, "limit": 1000})
		if e != nil {
			return nil, nil, e
		}
		if e = s.check(res); e != nil {
			return nil, nil, e
		}
		for _, r := range rows(res["changes"]) {
			if e = s.check(r); e != nil {
				return nil, nil, e
			}
			if e = s.check(obj(r["document"])); e != nil {
				return nil, nil, e
			}
			all = append(all, r)
		}
		next := res["nextCursor"]
		if next == nil || next == "" {
			next = cursor
		}
		if res["hasMore"] != true {
			return all, next, nil
		}
		if bytes.Equal(wire(cursor), wire(next)) {
			return nil, nil, errors.New("云端分页游标未推进")
		}
		cursor = next
	}
	return nil, nil, errors.New("云端分页超过安全上限")
}
func preserveImages(in, local row) row {
	out := copyRow(in)
	comments := []row{}
	lc := byID(rows(local["comments"]))
	for _, c := range rows(in["comments"]) {
		cc := copyRow(c)
		attachments := []row{}
		seen := map[string]bool{}
		original := rows(lc[rowID(c)]["attachments"])
		lookup := byID(original)
		for _, a := range rows(c["attachments"]) {
			v := copyRow(a)
			old := lookup[rowID(a)]
			for _, k := range []string{"relativePath", "previewUrl", "previewUrlFetchedAt"} {
				if textOf(old[k]) != "" {
					v[k] = old[k]
				}
			}
			attachments = append(attachments, v)
			seen[rowID(a)] = true
		}
		if first(c["deletedAt"]) == "" {
			for _, a := range original {
				if rowID(a) != "" && !seen[rowID(a)] && first(a["relativePath"]) != "" && first(a["deletedAt"], a["fileID"]) == "" {
					attachments = append(attachments, a)
				}
			}
		}
		cc["attachments"] = attachments
		comments = append(comments, cc)
	}
	seen := byID(comments)
	for _, old := range rows(local["comments"]) {
		if seen[rowID(old)] != nil || first(old["deletedAt"]) != "" {
			continue
		}
		for _, a := range rows(old["attachments"]) {
			if first(a["relativePath"]) != "" && first(a["deletedAt"], a["fileID"]) == "" {
				comments = append(comments, old)
				break
			}
		}
	}
	out["comments"] = comments
	return out
}
func (s *syncRun) applyChanges(changes []row, state row, receipts bool) error {
	journal := byID(rows(state["captures"]))
	todos := byID(rows(state["dailyTasks"]))
	days := map[string]row{}
	for _, day := range dailyRecords(rows(state["days"])) {
		days["day_"+first(day["date"])] = day
	}
	batch := map[string][]row{}
	count, size := 0, 0
	flush := func() error {
		if count == 0 {
			return nil
		}
		groups := row{}
		for k, v := range batch {
			groups[k] = v
		}
		_, e := s.merge(groups)
		batch = map[string][]row{}
		count, size = 0, 0
		return e
	}
	for _, ch := range changes {
		c := textOf(ch["collection"])
		field := collectionFields[c]
		doc := obj(ch["document"])
		if doc == nil || field == "" {
			continue
		}
		if !receipts && ((c == "daily_tasks" && doc["entryKind"] != "today_todo") || (c == "captures" && doc["entryKind"] != "journal_entry")) {
			continue
		}
		if c == "captures" {
			id := first(doc["id"], doc["_id"])
			if _, present := doc["journalSupplements"]; present {
				doc = journalForDesktop(s.reconcileDocument(c, id, journal[id], doc), nil)
			} else {
				doc = journalForDesktop(doc, journal[id])
			}
			journal[id] = doc
		}
		if c == "daily_tasks" {
			id := rowID(doc)
			current := todos[id]
			doc = preserveImages(s.reconcileDocument(c, id, current, doc), current)
			mergeTodoColumn(doc, current, obj(ch["document"]))
			todos[id] = doc
		}
		if c == "day_records" {
			id := "day_" + first(doc["date"])
			doc = s.reconcileDocument(c, id, days[id], doc)
			days[id] = doc
		}
		n := len(wire(doc)) + 100
		if count > 0 && (count >= 100 || size+n > 350000) {
			if e := flush(); e != nil {
				return e
			}
		}
		batch[field] = append(batch[field], doc)
		count++
		size += n
	}
	return flush()
}

type batchResult struct {
	applied, unchanged, conflicts []row
	receipt                       row
}

func (s *syncRun) push(ops []row) (batchResult, error) {
	var r batchResult
	for i := 0; i < len(ops); i += 200 {
		batch := ops[i:min(len(ops), i+200)]
		for _, op := range batch {
			if e := s.check(obj(op["data"])); e != nil {
				return r, e
			}
		}
		data, e := s.cloud("sync.push", row{"operations": batch})
		if e != nil {
			return r, e
		}
		if e = s.check(data); e != nil {
			return r, e
		}
		for _, field := range []string{"applied", "unchanged", "conflicts"} {
			for _, item := range rows(data[field]) {
				for _, v := range []row{item, obj(item["document"]), obj(item["latest"])} {
					if e = s.check(v); e != nil {
						return r, e
					}
				}
			}
		}
		r.applied = append(r.applied, rows(data["applied"])...)
		r.unchanged = append(r.unchanged, rows(data["unchanged"])...)
		r.conflicts = append(r.conflicts, rows(data["conflicts"])...)
		if v := obj(data["syncReceipt"]); v != nil {
			if e := s.check(v); e != nil {
				return r, e
			}
			r.receipt = v
		}
	}
	return r, nil
}
func mergeComments(local, remote []row) []row {
	return orderedMerge(append(append([]row{}, remote...), local...), rowID, func(a, b row) row {
		if millis(first(b["updatedAt"], b["createdAt"])) >= millis(first(a["updatedAt"], a["createdAt"])) {
			return overlay(a, b)
		}
		return a
	})
}
func (s *syncRun) retryOp(op, remote row) (row, bool) {
	collection, id := first(op["collection"]), first(op["id"])
	doc := obj(op["data"])
	newer := millis(first(doc["updatedAt"], doc["occurredAt"], doc["createdAt"])) >= millis(first(remote["updatedAt"], remote["occurredAt"], remote["createdAt"]))
	merged := copyRow(remote)
	if newer {
		merged = overlay(remote, doc)
	}
	field := childField(collection)
	changed := false
	if field != "" {
		if _, ok := remote[field]; ok {
			prior := stringsOf(obj(s.cfg["childBaselines"])[opKey(op)])
			merged[field] = mergeSyncedChildren(rows(doc[field]), rows(remote[field]), prior)
			changed = !bytes.Equal(wire(merged[field]), wire(remote[field]))
		} else if v, ok := doc[field]; ok {
			merged[field] = v
			changed = len(rows(v)) > 0
		}
	}
	if collection == "daily_tasks" {
		mergeTodoColumn(merged, doc, remote)
		changed = changed || first(merged["columnAssignedAt"]) != first(remote["columnAssignedAt"]) || !bytes.Equal(wire(merged["todoColumn"]), wire(remote["todoColumn"]))
	}
	if !newer && !changed {
		return nil, false
	}
	v := copyRow(op)
	if cloudData := project(collection, merged); cloudData != nil {
		merged = cloudData
	}
	v["data"] = merged
	v["contentHash"] = operationHash(collection, id, merged)
	if ver, ok := remote["version"]; ok {
		v["baseVersion"] = ver
	} else {
		delete(v, "baseVersion")
	}
	return v, true
}
func (s *syncRun) pushResolved(ops []row) (changes []row, hashes, receipt row, applied, conflicts int, err error) {
	byKey := map[string]row{}
	for _, op := range ops {
		byKey[opKey(op)] = op
	}
	firstBatch, e := s.push(ops)
	if e != nil {
		err = e
		return
	}
	retry := []row{}
	wins := []row{}
	for _, c := range firstBatch.conflicts {
		op := byKey[opKey(c)]
		latest := obj(c["latest"])
		if op == nil || latest == nil {
			continue
		}
		if v, ok := s.retryOp(op, latest); ok {
			retry = append(retry, v)
			byKey[opKey(c)] = v
		} else {
			wins = append(wins, row{"collection": c["collection"], "document": latest})
		}
	}
	second, e := s.push(retry)
	if e != nil {
		err = e
		return
	}
	for _, c := range second.conflicts {
		if d := obj(c["latest"]); d != nil {
			wins = append(wins, row{"collection": c["collection"], "document": d})
		}
	}
	hashes = row{}
	for _, list := range [][]row{firstBatch.applied, firstBatch.unchanged, second.applied, second.unchanged} {
		for _, r := range list {
			k := opKey(r)
			op := byKey[k]
			if op == nil || r["excluded"] == true {
				continue
			}
			data := obj(op["data"])
			doc := obj(r["document"])
			if doc == nil {
				doc = copyRow(data)
				hashes[k] = op["contentHash"]
			} else {
				ack := copyRow(doc)
				ack["id"] = first(doc["id"], data["id"], op["id"])
				for _, f := range []string{"sourceIds", "sourceCaptureIds"} {
					if _, ok := ack[f]; !ok {
						if x, ok := data[f]; ok {
							ack[f] = x
						}
					}
				}
				if clean := project(textOf(r["collection"]), ack); clean != nil {
					hashes[k] = operationHash(textOf(r["collection"]), textOf(op["id"]), clean)
				}
			}
			doc = copyRow(doc)
			doc["id"] = first(doc["id"], data["id"], op["id"])
			if n, ok := r["version"]; ok {
				doc["version"] = n
				doc["cloudVersion"] = n
			} else {
				remove(doc, "version", "cloudVersion")
			}
			changes = append(changes, row{"collection": r["collection"], "document": doc})
		}
	}
	changes = append(changes, wins...)
	receipt = second.receipt
	if receipt == nil {
		receipt = firstBatch.receipt
	}
	applied = len(firstBatch.applied) + len(second.applied)
	conflicts = len(second.conflicts)
	return
}
func freshCursor() row {
	ps := row{}
	for c := range collectionFields {
		ps[c] = row{"at": "", "seen": row{}}
	}
	return row{"v": 5, "positions": ps}
}
func (s *syncRun) run() (row, row, error) {
	state, e := s.local("/api/sync-state", nil)
	if e != nil {
		return nil, nil, e
	}
	cfg := s.cfg
	repair := number(cfg["pullCursorRepairVersion"]) < 2
	cursor := cfg["cursor"]
	if repair {
		cursor = freshCursor()
	}
	if cursor == nil {
		cursor = ""
	}
	prior := obj(cfg["pushHashes"])
	known := copyRow(prior)
	if number(cfg["pushConfirmationRepairVersion"]) < 2 {
		today := time.Now().In(time.FixedZone("CST", 8*3600))
		for _, t := range []time.Time{today, today.AddDate(0, 0, -1)} {
			delete(known, "day_records:day_"+t.Format("2006-01-02"))
		}
	}
	pending := operations(state, known)
	headOptions := s.columnScope()
	if first(cfg["userId"]) != "" && first(cfg["workspaceId"]) != "" {
		headOptions["columnOrderProtocol"] = 1
		if state["columnOrder"] != nil {
			headOptions["knownOrderVersion"] = obj(state["columnOrder"])["version"]
		}
	}
	head, e := s.cloud("sync.head", headOptions)
	if e != nil {
		return nil, nil, e
	}
	if e = s.check(head); e != nil {
		return nil, nil, e
	}
	imageTodos := s.pendingImages(state)
	fast := len(imageTodos) == 0 && !repair && number(cfg["historyScopeVersion"]) >= 1 && len(pending) == 0 && textOf(head["revision"]) != "" && head["revision"] == cfg["lastCloudRevision"]
	result := row{"connected": true, "pulled": 0, "pushed": 0, "conflicts": 0, "fastPath": fast, "taskBaseline": nil, "journalsIncluded": false}
	update := row{"syncScopeVersion": 6, "historyScopeVersion": 1, "taskScopeVersion": 1, "pullCursorRepairVersion": 2, "pushConfirmationRepairVersion": 2, "lastCloudRevision": head["revision"]}
	if e = s.syncColumnOrder(state, head, result); e != nil {
		return nil, nil, e
	}
	if !fast {
		changes, next, err := s.pull(cursor)
		if err != nil {
			return nil, nil, err
		}
		if err = s.applyChanges(changes, state, false); err != nil {
			return nil, nil, err
		}
		result["pulled"] = len(changes)
		update["cursor"] = next
		result["journalsIncluded"] = number(cfg["syncScopeVersion"]) < 4
		result["cursorRepair"] = repair
		state, e = s.local("/api/sync-state", nil)
		if e != nil {
			return nil, nil, e
		}
	}
	beforeCount := len(operations(state, nil))
	state, stats, e := s.attachments(state, !fast)
	if e != nil {
		return nil, nil, e
	}
	result["attachmentMaintenance"] = stats
	hashes := row{}
	for k, v := range prior {
		hashes[k] = v
	}
	if !fast {
		fresh := map[string]row{}
		for _, op := range operations(state, nil) {
			fresh[opKey(op)] = op
		}
		queued := map[string]bool{}
		for _, op := range pending {
			queued[opKey(op)] = true
		}
		for _, task := range rows(state["dailyTasks"]) {
			key := "daily_tasks:" + rowID(task)
			if imageTodos[rowID(task)] && !queued[key] && fresh[key] != nil {
				pending = append(pending, fresh[key])
				queued[key] = true
			}
		}
		for i, op := range pending {
			if next := fresh[opKey(op)]; next != nil && op["collection"] != "day_records" {
				if v := op["baseVersion"]; v != nil {
					next["baseVersion"] = v
				}
				pending[i] = next
			}
		}
		changes, acks, receipt, applied, conflicts, e := s.pushResolved(pending)
		if e != nil {
			return nil, nil, e
		}
		if e = s.applyChanges(changes, state, true); e != nil {
			return nil, nil, e
		}
		for _, op := range pending {
			delete(hashes, opKey(op))
		}
		for k, v := range acks {
			hashes[k] = v
		}
		if rev := receipt["revision"]; rev != nil {
			update["lastCloudRevision"] = rev
		}
		state, e = s.local("/api/sync-state", nil)
		if e != nil {
			return nil, nil, e
		}
		result["pushed"] = applied
		result["conflicts"] = conflicts
		result["skippedUnchanged"] = max(0, beforeCount-len(pending))
	}
	confirmed := row{}
	baselines := copyRow(obj(cfg["childBaselines"]))
	for _, op := range operations(state, nil) {
		k := opKey(op)
		if hashes[k] == op["contentHash"] {
			confirmed[k] = hashes[k]
			if f := childField(first(op["collection"])); f != "" {
				children := rows(obj(op["data"])[f])
				if len(children) == 0 {
					delete(baselines, k)
				} else {
					baselines[k] = childIDs(children)
				}
			}
		}
	}
	update["pushHashes"] = confirmed
	update["childBaselines"] = baselines
	now := isoNow()
	result["lastSyncAt"] = now
	result["desktopAppliedAt"] = now
	update["lastSyncAt"] = now
	if fast {
		quota := copyRow(obj(head["quota"]))
		if len(quota) == 0 {
			quota = row{"metadataReads": 1, "businessReadQueries": 0, "writes": 0}
		}
		quota["functionCalls"] = max(1, number(quota["functionCalls"])) + number(stats["tempUrlCalls"])
		if result["columnOrderUploaded"] == true {
			quota["functionCalls"] = number(quota["functionCalls"]) + 1
		}
		quota["objectDownloads"] = stats["downloaded"]
		quota["objectDownloadBytes"] = stats["bytes"]
		result["quota"] = quota
		result["skippedUnchanged"] = len(confirmed)
	} else {
		update["lastPushAt"] = now
	}
	return result, update, nil
}
