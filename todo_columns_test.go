package main

import "testing"

func TestColumnRoundTripAndClear(t *testing.T) {
	state := row{"settings": row{}, "dailyTasks": []row{{"id": "old", "title": "旧待办", "entryKind": "today_todo", "status": "planned", "date": "2026-11-22"}}}
	n := noteChange{state: state, today: "2026-11-22", tomorrow: "2026-11-23", now: "2026-11-22T08:00:00Z"}
	do := func(b row) {
		t.Helper()
		n.body = b
		if err := n.todo(); err != nil {
			t.Fatal(err)
		}
	}
	do(row{"action": "todayTodo.saveColumn", "name": "科研", "color": "#25866C"})
	id := rowID(notebookColumns(state)[0])
	do(row{"action": "todayTodo.assignColumn", "todoId": "old", "columnId": id})
	do(row{"action": "todayTodo.defer", "todoId": "old"})
	next := rows(state["dailyTasks"])[1]
	if rowID(obj(next["todoColumn"])) != id {
		t.Fatal("defer lost column")
	}
	n.now = "2026-11-22T09:00:00Z"
	do(row{"action": "todayTodo.saveColumn", "columnId": id, "name": "实验", "color": "#5267c5"})
	remote := projectTodo(next)
	other := row{"settings": row{}, "dailyTasks": []row{remote}}
	catalog := notebookColumns(other)
	if len(catalog) != 1 || catalog[0]["name"] != "实验" || catalog[0]["color"] != "#5267c5" {
		t.Fatal(catalog)
	}
	n.now = "2026-11-22T10:00:00Z"
	do(row{"action": "todayTodo.assignColumn", "todoId": rowID(next), "columnId": id})
	n.now = "2026-11-22T10:05:00Z"
	do(row{"action": "todayTodo.deleteColumn", "columnId": id})
	if len(notebookColumns(state)) != 0 {
		t.Fatal("deleted column remained in catalog")
	}
	if next["todoColumn"] != nil || first(next["columnAssignedAt"]) != "2026-11-22T10:05:00Z" {
		t.Fatalf("deleted column did not unassign todo cleanly: %#v", next)
	}
	n.now = "2026-11-22T10:10:00Z"
	do(row{"action": "todayTodo.saveColumn", "name": "实验", "color": "#5267c5"})
	id = rowID(notebookColumns(state)[0])
	do(row{"action": "todayTodo.assignColumn", "todoId": rowID(next), "columnId": id})
	n.now = "2026-11-22T10:15:00Z"
	do(row{"action": "todayTodo.assignColumn", "todoId": rowID(next), "columnId": ""})
	remote["updatedAt"] = "2026-11-22T11:00:00Z"
	remote["comments"] = []row{{"id": "remote-comment"}}
	op := row{"collection": "daily_tasks", "id": rowID(next), "data": projectTodo(next)}
	s := syncRun{cfg: row{}}
	retry, ok := s.retryOp(op, remote)
	merged := obj(retry["data"])
	if !ok || obj(merged["todoColumn"]) != nil || first(merged["columnAssignedAt"]) != n.now || len(rows(merged["comments"])) != 1 {
		t.Fatal("offline clear/remote comment conflict", merged)
	}
	n.body = row{"action": "todayTodo.assignColumn", "todoId": "old", "columnId": "foreign-column"}
	if n.todo() == nil {
		t.Fatal("unknown column accepted")
	}
}

func TestAutoAssignColumnOnAdd(t *testing.T) {
	cols := []row{
		{"id": "col-paper", "name": "论文", "color": "#5267c5", "updatedAt": "2026-12-04T00:00:00Z"},
		{"id": "col-apply", "name": "升学申请", "color": "#25866c", "updatedAt": "2026-12-04T00:00:00Z"},
		{"id": "col-job", "name": "求职", "color": "#bd7b22", "updatedAt": "2026-12-04T00:00:00Z"},
		{"id": "col-custom", "name": "球鞋收藏", "color": "#b35475", "updatedAt": "2026-12-04T00:00:00Z"},
	}
	state := row{
		"settings": row{"aiMode": "rules", "todoColumns": cols, "autoAssignTodoColumn": true},
		"dailyTasks": []row{
			{
				"id":         "seed-shoe",
				"title":      "对比亚瑟士kayano尺码",
				"entryKind":  "today_todo",
				"status":     "planned",
				"date":       "2026-12-04",
				"todoColumn": cols[3],
			},
		},
	}
	n := noteChange{state: state, today: "2026-12-04", tomorrow: "2026-12-05", now: "2026-12-04T10:00:00Z"}

	// Multi-line add with empty columnId: each line routes to its matching column, ambiguous line stays unassigned
	n.body = row{
		"action":  "todayTodo.add",
		"content": "1. 补齐ICRA实验消融表\n2. 给港中文老师发套磁信\n3. 修改算法实习简历\n4. 清洗亚瑟士跑鞋\n5. 发呆五分钟",
	}
	if err := n.todo(); err != nil {
		t.Fatal(err)
	}
	tasks := rows(state["dailyTasks"])
	if len(tasks) != 6 {
		t.Fatalf("expected 6 tasks, got %d", len(tasks))
	}
	expect := map[string]string{
		"补齐ICRA实验消融表": "col-paper",
		"给港中文老师发套磁信":  "col-apply",
		"修改算法实习简历":    "col-job",
		"清洗亚瑟士跑鞋":     "col-custom",
		"发呆五分钟":       "",
	}
	for _, task := range tasks[1:] {
		title := first(task["title"])
		got := rowID(obj(task["todoColumn"]))
		if want, ok := expect[title]; !ok || got != want {
			t.Fatalf("title %q got column %q, want %q", title, got, want)
		}
	}

	// Explicit columnId always wins over auto-matching
	n.body = row{
		"action":   "todayTodo.add",
		"content":  "修改算法实习简历第二版",
		"columnId": "col-paper",
	}
	if err := n.todo(); err != nil {
		t.Fatal(err)
	}
	last := rows(state["dailyTasks"])[len(rows(state["dailyTasks"]))-1]
	if got := rowID(obj(last["todoColumn"])); got != "col-paper" {
		t.Fatalf("explicit column overridden: got %q", got)
	}

	// Disabling autoAssignColumn leaves todo unassigned
	n.body = row{
		"action":           "todayTodo.add",
		"content":          "投递机器人算法岗位",
		"autoAssignColumn": false,
	}
	if err := n.todo(); err != nil {
		t.Fatal(err)
	}
	last = rows(state["dailyTasks"])[len(rows(state["dailyTasks"]))-1]
	if got := rowID(obj(last["todoColumn"])); got != "" {
		t.Fatalf("disabled autoAssign still assigned column: %q", got)
	}
}
