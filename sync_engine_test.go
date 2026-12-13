package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSyncBaselineOperations(t *testing.T) {
	state := row{"tasks": []row{{"id": "t", "title": "<开会> 😀\u2028", "version": 2, "cloudVersion": 1, "sourceCaptureIds": []string{"c"}}}, "dailyTasks": []row{{"id": "a", "entryKind": "today_todo", "date": "2026-01-01", "comments": []row{{"id": "c", "attachments": []row{{"id": "pending", "relativePath": "private"}, {"id": "ready", "fileID": "cloud://fixture", "relativePath": "private", "previewUrl": "private"}}}}}, {"id": "skip", "date": "2026-01-02"}}, "captures": []row{{"id": "j", "entryKind": "journal_entry", "content": "三 < 四", "createdAt": "2026-01-01T12:00:00Z", "annotations": []row{{"id": "n", "content": "补充", "createdAt": "2026-01-01T12:00:00Z"}}}, {"id": "codex", "source": "codex", "content": "对话"}}, "days": []row{{"date": "2026-01-01", "summary": "测试", "updatedAt": "2026-01-01T12:00:00Z", "manualInputs": []row{{"id": "i", "content": "手记", "source": "desktop", "createdAt": "2026-01-01T12:00:00Z"}}}}}
	script := "const Module=require('node:module'),load=Module._load;Module._load=function(k,...a){return ['electron','@cloudbase/js-sdk'].includes(k)?{}:load.call(this,k,...a)};const original=require('./baseline/1.1.61/electron/cloud-sync.cjs');const state=JSON.parse(require('node:fs').readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(original.stateToOperations(state)))"
	nodeBin := os.Getenv("MAINLINE_NODE")
	if nodeBin == "" {
		for _, candidate := range []string{
			filepath.Join(".toolchain", "node", "bin", "node"),
			filepath.Join(".toolchain", "node", "node.exe"),
			"/opt/homebrew/bin/node",
			"/usr/local/bin/node",
		} {
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				nodeBin = candidate
				break
			}
		}
		if nodeBin == "" {
			if p, err := exec.LookPath("node"); err == nil {
				nodeBin = p
			} else {
				nodeBin = "node"
			}
		}
	}
	cmd := exec.Command(nodeBin, "-e", script)
	cmd.Stdin = bytes.NewReader(wire(state))
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	var want []row
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	got := operations(state, nil)
	if len(want) != len(got) {
		t.Fatalf("operation count %d vs original %d", len(got), len(want))
	}
	for i, r := range want {
		if !bytes.Equal(wire(r), wire(got[i])) {
			t.Errorf("%s\nGo %s\n1.1.61 %s", opKey(r), wire(got[i]), wire(r))
		}
	}
}
func TestSyncRejectsForeignPageAndStalledCursor(t *testing.T) {
	s := syncRun{cfg: row{"workspaceId": "A"}}
	calls := 0
	s.cloud = func(a string, p row) (row, error) {
		calls++
		if calls == 1 {
			return row{"changes": []row{{"document": row{"workspaceId": "A"}}}, "hasMore": true, "nextCursor": "two"}, nil
		}
		return row{"changes": []row{{"document": row{"workspaceId": "B"}}}}, nil
	}
	got, _, err := s.pull("")
	if err == nil || got != nil || calls != 2 {
		t.Fatal("foreign second page reached merger")
	}
	s.cloud = func(a string, p row) (row, error) { return row{"hasMore": true, "nextCursor": "same"}, nil }
	if _, _, e := s.pull("same"); e == nil {
		t.Fatal("stalled cursor")
	}
	s.cloud = func(a string, p row) (row, error) { return row{"syncReceipt": row{"workspaceId": "B"}}, nil }
	if _, err := s.push([]row{{"id": "i"}}); err == nil {
		t.Fatal("foreign receipt accepted")
	}
}
func TestSyncConflictAndPartialReceipt(t *testing.T) {
	s := syncRun{cfg: row{"workspaceId": "A"}}
	ops := []row{}
	for i := 0; i < 202; i++ {
		id := fmt.Sprintf("t%03d", i)
		data := row{"id": id, "title": "local", "updatedAt": "2026-01-03T00:00:00Z"}
		ops = append(ops, row{"id": id, "collection": "tasks", "data": data, "contentHash": operationHash("tasks", id, data)})
	}
	calls := 0
	s.cloud = func(a string, p row) (row, error) {
		calls++
		batch := rows(p["operations"])
		switch calls {
		case 1:
			if len(batch) != 200 {
				t.Fatal("bad page")
			}
			return row{"applied": []row{{"collection": "tasks", "id": "t002", "version": 5}}, "conflicts": []row{{"collection": "tasks", "id": "t000", "latest": row{"id": "t000", "updatedAt": "2026-01-02T00:00:00Z", "version": 6}}, {"collection": "tasks", "id": "t001", "latest": row{"id": "t001", "updatedAt": "2026-03-01T00:00:00Z", "version": 3}}}}, nil
		case 2:
			if len(batch) != 2 {
				t.Fatal("bad tail")
			}
			return row{"unchanged": []row{{"collection": "tasks", "id": "t201", "excluded": true}}}, nil
		case 3:
			if len(batch) != 1 || batch[0]["id"] != "t000" || number(batch[0]["baseVersion"]) != 6 {
				t.Fatal("bad conflict retry")
			}
			return row{"applied": []row{{"collection": "tasks", "id": "t000", "version": 7}}, "syncReceipt": row{"revision": "final"}}, nil
		}
		return nil, errors.New("extra request")
	}
	changes, acks, receipt, applied, _, e := s.pushResolved(ops)
	if e != nil || len(acks) != 2 || acks["tasks:t201"] != nil || len(changes) != 3 || applied != 2 || receipt["revision"] != "final" {
		t.Fatalf("incorrect receipts %v %v", acks, e)
	}
}
func TestSyncAttachmentOfflineThenUpload(t *testing.T) {
	dir := t.TempDir()
	a := row{"id": "a", "relativePath": "todo-image-11-a.png"}
	png := append([]byte{137, 80, 78, 71, 13, 10, 26, 10}, make([]byte, 14)...)
	s := syncRun{dir: dir, cfg: row{"workspaceId": "own"}}
	fp := s.imagePath(a)
	if err := os.MkdirAll(filepath.Dir(fp), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fp, png, 0600); err != nil {
		t.Fatal(err)
	}
	var uploaded []byte
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PUT" {
			var b bytes.Buffer
			b.ReadFrom(r.Body)
			uploaded = b.Bytes()
		} else {
			w.Write(png)
		}
	}))
	defer srv.Close()
	s.client = srv.Client()
	task := row{"id": "t", "entryKind": "today_todo", "date": "2000-01-01", "comments": []row{{"id": "c", "attachments": []row{a}}}}
	state := row{"dailyTasks": []row{task}}
	if !s.pendingImages(state)["t"] {
		t.Fatal("lost offline image after midnight")
	}
	s.cloud = func(string, row) (row, error) { return nil, errors.New("offline") }
	if _, _, err := s.attachments(state, true); err == nil || a["fileID"] != nil {
		t.Fatal("confirmed failed upload")
	}
	s.cloud = func(string, row) (row, error) {
		return row{"workspaceId": "own", "uploadUrl": srv.URL, "fileID": "fixture"}, nil
	}
	if _, e := s.upload(task, a); e != nil || !bytes.Equal(uploaded, png) {
		t.Fatal("upload failed", e)
	}
	filename, size, e := s.download("fixture", row{"previewUrl": srv.URL})
	if e != nil || size != len(png) || !s.hasImage(row{"relativePath": filename}) {
		t.Fatal("download failed", e)
	}
	restored := preserveImages(row{"id": "t", "comments": []row{{"id": "c"}}}, task)
	if len(rows(rows(restored["comments"])[0]["attachments"])) != 1 {
		t.Fatal("pull lost pending attachment")
	}
}
func TestRealtimeBackoffAndOneReconcile(t *testing.T) {
	events := make(chan watchEvent, 8)
	for _, ev := range []watchEvent{{"failed", "NETWORK"}, {"failed", "NETWORK"}, {"ready", ""}, {"ready", ""}, {"failed", "NEEDS_LOGIN"}} {
		events <- ev
	}
	close(events)
	var commands []string
	var delays []time.Duration
	err := watchLoop(context.Background(), events, func(s string) error { commands = append(commands, s); return nil }, func(_ context.Context, d time.Duration) bool { delays = append(delays, d); return true })
	if err != nil || fmt.Sprint(commands) != "[subscribe subscribe subscribe reconcile]" || fmt.Sprint(delays) != "[1s 2s]" {
		t.Fatal(commands, delays, err)
	}
}

func TestOfflineChildEditsSurviveNewerRemoteParent(t *testing.T) {
	s := syncRun{cfg: row{"workspaceId": "own", "childBaselines": row{"daily_tasks:t": []string{"base", "old"}}}}
	own := row{"id": "t", "entryKind": "today_todo", "title": "older", "updatedAt": "2026-01-01T00:00:00Z", "comments": []row{{"id": "base", "content": "same"}, {"id": "mine", "content": "offline"}}}
	remote := row{"id": "t", "entryKind": "today_todo", "title": "newer", "version": 9, "updatedAt": "2026-02-01T00:00:00Z", "comments": []row{{"id": "base", "content": "same"}, {"id": "old", "content": "deleted offline"}, {"id": "phone", "content": "online"}}}
	check := func(r row) {
		t.Helper()
		cs := byID(rows(r["comments"]))
		if r["title"] != "newer" || cs["old"] != nil || cs["base"] == nil || cs["phone"] == nil || cs["mine"] == nil {
			t.Fatalf("incorrect merge %#v", cs)
		}
	}
	check(s.reconcileDocument("daily_tasks", "t", own, remote))
	op := row{"id": "t", "collection": "daily_tasks", "data": own}
	retry, ok := s.retryOp(op, remote)
	if !ok || number(retry["baseVersion"]) != 9 {
		t.Fatal("missing conflict retry")
	}
	check(obj(retry["data"]))
	if retry["contentHash"] != operationHash("daily_tasks", "t", obj(retry["data"])) {
		t.Fatal("stale retry hash")
	}
	s.cloud = func(string, row) (row, error) { t.Fatal("foreign nested write reached network"); return nil, nil }
	_, e := s.push([]row{{"collection": "daily_tasks", "id": "t", "data": row{"comments": []row{{"workspaceId": "foreign"}}}}})
	if e == nil {
		t.Fatal("foreign embedded document accepted")
	}
}
