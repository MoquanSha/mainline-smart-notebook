import test from "node:test";
import assert from "node:assert/strict";
import {
  prepareSingleTodo,
  splitTodosMulti,
  looksLikeMultiTodo,
} from "./todo-split.mjs";

test("prepareSingleTodo collapses newlines and protects internal periods", () => {
  assert.equal(
    prepareSingleTodo("整理第 2.1 节图表\n注意核对横纵坐标"),
    "整理第 2.1 节图表 注意核对横纵坐标",
  );
  assert.equal(
    prepareSingleTodo("修一下登录 bug。顺便核对签名；不要影响安卓。"),
    "修一下登录 bug，顺便核对签名，不要影响安卓",
  );
});

test("splitTodosMulti splits comma, spoken connectors, time blocks, and verb enums", () => {
  assert.deepEqual(
    splitTodosMulti("买牛奶，回复导师邮件，提交周报，约理发"),
    ["买牛奶", "回复导师邮件", "提交周报", "约理发"],
  );
  assert.deepEqual(
    splitTodosMulti("上午改论文摘要 下午发邮件给师兄 晚上去取快递"),
    ["上午改论文摘要", "下午发邮件给师兄", "晚上去取快递"],
  );
  assert.deepEqual(
    splitTodosMulti("改论文摘要、补实验表格、发邮件给导师"),
    ["改论文摘要", "补实验表格", "发邮件给导师"],
  );
  assert.deepEqual(
    splitTodosMulti("买牛奶、鸡蛋、面包，顺便取快递"),
    ["买牛奶、鸡蛋、面包", "取快递"],
  );
  assert.deepEqual(
    splitTodosMulti("1. 改论文 2.1 节图表 2. 发邮件确认 v1.1.64 进度"),
    ["改论文 2.1 节图表", "发邮件确认 v1.1.64 进度"],
  );
  assert.deepEqual(
    splitTodosMulti("第一件事写论文，第二件事改简历，第三件事去健身"),
    ["写论文", "改简历", "去健身"],
  );
});

test("looksLikeMultiTodo detects multi-item inputs accurately", () => {
  const single = looksLikeMultiTodo("给导师发一封实验进度邮件");
  assert.equal(single.multiLikely, false);
  const multi = looksLikeMultiTodo("买牛奶，取快递，发周报");
  assert.equal(multi.multiLikely, true);
  assert.equal(multi.items.length, 3);
});
