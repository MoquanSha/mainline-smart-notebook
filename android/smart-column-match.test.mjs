import test from "node:test";
import assert from "node:assert/strict";
import { inferTodoColumnLocal, normalizeCloudColumn } from "./smart-column-match.mjs";

const COLUMNS = [
  { id: "todo-column-paper", name: "论文", color: "#5267c5", updatedAt: "2026-11-22T03:28:40.954Z" },
  { id: "todo-column-apply", name: "升学申请", color: "#25866c", updatedAt: "2026-11-22T06:42:59.563Z" },
  { id: "todo-column-job", name: "求职", color: "#bd7b22", updatedAt: "2026-11-22T06:43:09.899Z" },
  { id: "todo-column-study", name: "学习与毕设", color: "#845ab6", updatedAt: "2026-11-22T06:43:13.602Z" },
  { id: "todo-column-dev", name: "项目开发", color: "#267f9c", updatedAt: "2026-11-22T06:43:18.586Z" },
  { id: "todo-column-life", name: "生活与日程", color: "#b35475", updatedAt: "2026-11-22T07:04:42.158Z" },
];

const HISTORY = [
  { id: "t1", title: "补充课程论文实验图表与文字润色", todoColumn: COLUMNS[0] },
  { id: "t2", title: "整理研究生夏令营导师联系邮件", todoColumn: COLUMNS[1] },
  { id: "t3", title: "tailscale文件共享文件夹速度提升", todoColumn: COLUMNS[4] },
];

test("smart-column-match matches domain archetypes accurately", () => {
  assert.equal(inferTodoColumnLocal("修改会议投稿论文的摘要", COLUMNS, HISTORY)?.id, "todo-column-paper");
  assert.equal(inferTodoColumnLocal("给目标院校导师发套磁邮件", COLUMNS, HISTORY)?.id, "todo-column-apply");
  assert.equal(inferTodoColumnLocal("投递暑期研发实习简历", COLUMNS, HISTORY)?.id, "todo-column-job");
  assert.equal(inferTodoColumnLocal("去菜鸟驿站寄快递并买牛奶", COLUMNS, HISTORY)?.id, "todo-column-life");
  assert.equal(inferTodoColumnLocal("修复安卓 APK 编译脚本并优化 tailscale", COLUMNS, HISTORY)?.id, "todo-column-dev");
});

test("smart-column-match returns null for ambiguous or generic items (无分栏)", () => {
  assert.equal(inferTodoColumnLocal("思考一下明天的安排", COLUMNS, HISTORY), null);
  assert.equal(inferTodoColumnLocal("", COLUMNS, HISTORY), null);
});

test("normalizeCloudColumn preserves sync_column_order contract", () => {
  const c = normalizeCloudColumn({ id: "abc", name: "  阅读  ", color: "invalid", updatedAt: "" });
  assert.equal(c.id, "todo-column-abc");
  assert.equal(c.name, "阅读");
  assert.match(c.color, /^#[0-9a-fA-F]{6}$/);
  assert.ok(!Number.isNaN(Date.parse(c.updatedAt)));
});
