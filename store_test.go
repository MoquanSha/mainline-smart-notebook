package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestNotebookWriteIsAccountAndRevisionScoped(t *testing.T) {
	root := t.TempDir()
	create := func(name string) map[string]any {
		b, _ := json.Marshal(profile{User: name, Workspace: "workspace-" + name})
		v, err := profileOp(root, "registerProfile", b)
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)
	}
	active := func(p map[string]any) {
		key, _ := json.Marshal(p["profileKey"])
		if _, err := profileOp(root, "setActive", key); err != nil {
			t.Fatal(err)
		}
	}
	a, b := create("A"), create("B")
	active(a)
	aRoot := a["rootDir"].(string)
	snap := []byte(`{"tasks":[],"days":[],"custom":["legacy"]}`)
	rev, err := saveNotebook(root, aRoot, "missing", snap)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = saveNotebook(root, aRoot, "missing", []byte(`{"tasks":[],"days":[]}`)); err == nil {
		t.Fatal("accepted a stale snapshot")
	}
	if _, err = saveNotebook(root, aRoot, rev, []byte("{}")); err == nil {
		t.Fatal("accepted damaged state")
	}
	active(b)
	if _, err = saveNotebook(root, aRoot, rev, snap); err == nil {
		t.Fatal("accepted an old account write")
	}
	saved, err := os.ReadFile(filepath.Join(aRoot, "data", "notebook.json"))
	if err != nil || string(saved) != string(snap) {
		t.Fatal("failed write modified the original")
	}
}
