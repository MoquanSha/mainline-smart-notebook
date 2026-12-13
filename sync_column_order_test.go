package main

import "testing"

func TestColumnOrderLateReceiptPreservesOfflineDrag(t *testing.T) {
	a := row{"id": "todo-column-a", "name": "甲", "color": "#5267c5", "updatedAt": isoNow()}
	b := overlay(a, row{"id": "todo-column-b", "name": "乙"})
	n := noteChange{state: row{"settings": row{"todoColumns": []row{a, b}}, "meta": row{}}}
	drag := func(ids ...string) row {
		t.Helper()
		if err := n.desktopAction(row{"action": "todayTodo.reorderColumns", "orderedIds": ids}); err != nil {
			t.Fatal(err)
		}
		return obj(obj(n.state["meta"])["pendingTodoColumnOrder"])
	}
	first := drag(rowID(b), rowID(a))
	second := drag(rowID(a), rowID(b))
	if first["writer"] != second["writer"] || number(second["sequence"]) != number(first["sequence"])+1 {
		t.Fatal("lost writer clock")
	}
	accept := func(receipt row, version int) {
		t.Helper()
		if err := n.desktopAction(row{"action": "cloud.applyColumnOrder", "receipt": receipt,
			"order": row{"version": version, "columns": receipt["columns"]}}); err != nil {
			t.Fatal(err)
		}
	}
	accept(first, 1)
	meta := obj(n.state["meta"])
	if got := obj(meta["pendingTodoColumnOrder"]); got["sequence"] != second["sequence"] {
		t.Fatal("a late acknowledgment removed the next edit")
	}
	accept(second, 2)
	accept(first, 1)
	if meta["pendingTodoColumnOrder"] != nil || number(obj(meta["todoColumnOrder"])["version"]) != 2 {
		t.Fatal("a stale order overwrote the newer confirmation")
	}
	if err := n.desktopAction(row{"action": "todayTodo.reorderColumns", "orderedIds": []string{rowID(b)}, "seedOnly": true}); err != nil || meta["pendingTodoColumnOrder"] != nil {
		t.Fatal("legacy cache superseded cloud order")
	}
}

func TestColumnOrderWrongHeadOrReceiptNeverApplied(t *testing.T) {
	s := syncRun{cfg: row{"userId": "a", "workspaceId": "w"}}
	state := row{"pendingColumnOrder": row{"writer": "test-writer", "sequence": 1}}
	s.cloud = func(string, row) (row, error) { t.Fatal("upload before verifying account"); return nil, nil }
	for _, scope := range []row{{"userId": "b", "workspaceId": "w"}, {"userId": "a", "workspaceId": "other"}, {}} {
		if e := s.syncColumnOrder(state, row{"columnOrderProtocol": 1, "columnOrderScope": scope}, row{}); e == nil {
			t.Fatal("accepted foreign scope", scope)
		}
	}
	legacy := row{}
	if err := s.syncColumnOrder(state, row{}, legacy); err != nil || legacy["columnOrderPending"] != true {
		t.Fatal("old service lost offline write", err)
	}
	s.cloud = func(string, row) (row, error) { return row{"userId": "b", "workspaceId": "w", "version": 1}, nil }
	scope := row{"userId": "a", "workspaceId": "w"}
	head := row{"columnOrderProtocol": 1, "columnOrderVersion": 0, "columnOrderScope": scope,
		"columnOrder": overlay(scope, row{"version": 0, "columns": []row{}})}
	if e := s.syncColumnOrder(state, head, row{}); e == nil {
		t.Fatal("accepted another user's receipt")
	}
}
