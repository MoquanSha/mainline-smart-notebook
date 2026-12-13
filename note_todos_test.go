package main

import (
	"slices"
	"testing"
)

func TestSplitTodoSingleNeverSplits(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{
			name:  "connectors and periods preserved",
			input: "先给导师发邮件说明进度，然后问下下周组会时间。注意附带实验表",
			want:  "先给导师发邮件说明进度，然后问下下周组会时间。注意附带实验表",
		},
		{
			name:  "decimal and numbered lines stay one item",
			input: "整理第 2.1 节实验对比\n1. 核对表头\n2. 导出高清图",
			want:  "整理第 2.1 节实验对比 1. 核对表头 2. 导出高清图",
		},
		{
			name:  "strips spoken prefix cleanly",
			input: "我今天要修一下登录接口的 bug；另外确认安卓端不会掉线。",
			want:  "修一下登录接口的 bug；另外确认安卓端不会掉线",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			items := splitTodosWithMode(row{}, tc.input, "single")
			if len(items) != 1 {
				t.Fatalf("expected 1 todo in single mode, got %d: %#v", len(items), items)
			}
			if got := textOf(items[0]["title"]); got != tc.want {
				t.Fatalf("got title %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSplitTodosMultiRules(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  []string
	}{
		{
			name:  "comma separated actions",
			input: "买牛奶，回复导师邮件，提交周报，约理发",
			want:  []string{"买牛奶", "回复导师邮件", "提交周报", "约理发"},
		},
		{
			name:  "spoken connectors and zai",
			input: "今天要洗衣服，还要买菜，顺便拿快递，再去整理实验数据",
			want:  []string{"洗衣服", "买菜", "拿快递", "去整理实验数据"},
		},
		{
			name:  "spoken connectors with evening time",
			input: "今天要洗衣服，还要买菜，顺便拿快递，晚上再去整理实验数据",
			want:  []string{"洗衣服", "买菜", "拿快递", "晚上再去整理实验数据"},
		},
		{
			name:  "time block separated tasks",
			input: "上午改论文摘要 下午发邮件给师兄 晚上去取快递",
			want:  []string{"上午改论文摘要", "下午发邮件给师兄", "晚上去取快递"},
		},
		{
			name:  "enumeration with verbs splits while noun list stays grouped",
			input: "改论文摘要、补实验表格、发邮件给导师",
			want:  []string{"改论文摘要", "补实验表格", "发邮件给导师"},
		},
		{
			name:  "shopping noun enumeration stays together",
			input: "买牛奶、鸡蛋、面包，顺便取快递",
			want:  []string{"买牛奶、鸡蛋、面包", "取快递"},
		},
		{
			name:  "decimals not broken in numbered list",
			input: "1. 改论文 2.1 节图表 2. 发邮件确认 v1.1.63 进度",
			want:  []string{"改论文 2.1 节图表", "发邮件确认 v1.1.63 进度"},
		},
		{
			name:  "chinese ordinals",
			input: "第一件事写论文，第二件事改简历，第三件事去健身",
			want:  []string{"写论文", "改简历", "去健身"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			items := splitTodosMultiRules(tc.input)
			got := make([]string, 0, len(items))
			for _, it := range items {
				got = append(got, textOf(it["title"]))
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestTodayTodoAddHonorsSplitMode(t *testing.T) {
	state := row{
		"settings":   row{"aiMode": "rules"},
		"dailyTasks": []row{},
	}
	n := noteChange{state: state, today: "2026-12-13", tomorrow: "2026-12-14", now: "2026-12-13T11:00:00Z"}

	// Single mode keeps "然后" and "。" intact as 1 todo
	n.body = row{
		"action":    "todayTodo.add",
		"content":   "先修好登录问题，然后发给测试群。注意同步安卓端",
		"splitMode": "single",
	}
	if err := n.todo(); err != nil {
		t.Fatal(err)
	}
	if got := len(rows(state["dailyTasks"])); got != 1 {
		t.Fatalf("single mode should create 1 todo, got %d", got)
	}

	// Multi mode splits comma-separated tasks into multiple todos
	n.body = row{
		"action":    "todayTodo.add",
		"content":   "买牛奶，回复导师邮件，提交周报",
		"splitMode": "multi",
	}
	if err := n.todo(); err != nil {
		t.Fatal(err)
	}
	if got := len(rows(state["dailyTasks"])); got != 4 {
		t.Fatalf("multi mode should add 3 todos (total 4), got %d: %#v", got, rows(state["dailyTasks"]))
	}
}
