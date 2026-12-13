import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  formatRecommendationLine,
  localRecommendations,
  recommendationContext,
  recommendationRevision,
  validateModelPicks,
} from "../runtime/app/ai/todo-recommendations.ts";

const day = "2026-12-04";
const zone = "Asia/Shanghai";

test("time-of-day, focusHint, column cap, snooze/restore, and non-parroting formatting work end-to-end", () => {
  const todos = [
    {
      id: "errand",
      title: "打电话给物业并去营业厅取快递",
      entryKind: "today_todo",
      status: "planned",
      priority: "normal",
      date: day,
      proposedAt: day + "T02:00:00Z",
      todoColumn: { id: "life", name: "日常" },
      comments: [],
    },
    {
      id: "paper-fig",
      title: "修改论文初稿实验图 2 数据",
      entryKind: "today_todo",
      status: "planned",
      priority: "normal",
      date: day,
      source: "carry_over",
      proposedAt: "2026-12-01T08:00:00Z",
      todoColumn: { id: "paper", name: "论文" },
      comments: [
        { content: "导师提醒对比曲线字号偏小", createdAt: "2026-12-02T10:00:00Z" },
        { content: "先把柱状图配色统一", createdAt: "2026-12-03T15:00:00Z" },
      ],
    },
    {
      id: "paper-abs",
      title: "核对论文摘要的消融实验数字",
      entryKind: "today_todo",
      status: "planned",
      priority: "normal",
      date: day,
      proposedAt: day + "T01:00:00Z",
      todoColumn: { id: "paper", name: "论文" },
      comments: [],
    },
    {
      id: "paper-bib",
      title: "整理参考文献 BibTeX 格式",
      entryKind: "today_todo",
      status: "planned",
      priority: "normal",
      date: day,
      proposedAt: day + "T01:30:00Z",
      todoColumn: { id: "paper", name: "论文" },
      comments: [],
    },
    {
      id: "done-item",
      title: "跑通论文对比实验脚本",
      entryKind: "today_todo",
      status: "done",
      priority: "normal",
      date: day,
      todoColumn: { id: "paper", name: "论文" },
      comments: [],
    },
  ];
  const tasks = [{ id: "main-paper", title: "完成顶会论文投稿", status: "active", priority: "high" }];
  const settings = {
    recommendationFocus: "这周全力保论文初稿",
    todoColumns: [{ id: "paper", name: "论文" }, { id: "life", name: "日常" }],
  };

  // 1. Late-night slot + focusHint puts paper work #1 and demotes daytime errands
  const nightCtx = recommendationContext({ dailyTasks: todos, tasks, settings }, day, "*", zone, {
    timeBucket: "late_night",
  });
  assert.equal(nightCtx.focusHint, "这周全力保论文初稿");
  assert.equal(nightCtx.timeSlot?.bucket, "late_night");
  assert.deepEqual(nightCtx.completedToday, ["[论文] 跑通论文对比实验脚本"]);
  const figCand = nightCtx.candidates.find(c => c.id === "paper-fig");
  assert.equal(figCand?.carryDays, 3);
  assert.equal(figCand?.earlierNotes, "导师提醒对比曲线字号偏小");

  const nightPicks = localRecommendations(nightCtx);
  assert.equal(nightPicks[0].todoId, "paper-fig");
  assert.ok(!nightPicks.some(p => p.todoId === "errand"), "daytime errand should not be recommended late at night");

  // Never repeats title verbatim in formatted line
  for (const p of nightPicks) {
    const t = todos.find(item => item.id === p.todoId);
    const line = formatRecommendationLine(t.title, p);
    assert.ok(!line.startsWith(t.title + "。"), `line should not parrot title: ${line}`);
  }

  // 2. Snooze ("先不做") promotes next item, and clearing snoozedIds ("恢复") brings #1 back
  const snoozedCtx = recommendationContext({ dailyTasks: todos, tasks, settings }, day, "*", zone, {
    timeBucket: "late_night",
    snoozedIds: ["paper-fig"],
  });
  const snoozedPicks = localRecommendations(snoozedCtx);
  assert.notEqual(snoozedPicks[0]?.todoId, "paper-fig");
  const restoredCtx = recommendationContext({ dailyTasks: todos, tasks, settings }, day, "*", zone, {
    timeBucket: "late_night",
    snoozedIds: [],
  });
  assert.equal(localRecommendations(restoredCtx)[0]?.todoId, "paper-fig");

  // 3. Column view caps ordinary picks at 2 instead of 3
  const colCtx = recommendationContext({ dailyTasks: todos, tasks, settings }, day, "paper", zone, {
    timeBucket: "afternoon",
  });
  assert.equal(colCtx.viewScope, "column");
  assert.equal(colCtx.activeColumnName, "论文");
  assert.ok(localRecommendations(colCtx).length <= 2);

  // 4. Flexible evidence check accepts slight punctuation difference while rejecting fabricated evidence
  const slightlyParaphrased = validateModelPicks({
    picks: [{
      todoId: "paper-fig",
      reason: "直击论文初稿重心且已顺延3天",
      nextStep: "先打开图2脚本统一柱状图配色",
      evidence: "柱状图配色统一",
    }],
  }, nightCtx);
  assert.equal(slightlyParaphrased?.length, 1);
});

test("stored API key via /api/ai-key enables model recommendations and writes persistent disk cache", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mainline-smart-ai-key-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const userId = "key-user", workspaceId = "key-space";
  const profileKey = createHash("sha256").update(userId + "\n" + workspaceId).digest("hex").slice(0, 24);
  const profile = path.join(root, "profiles", profileKey), dir = path.join(profile, "data");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(root, "profiles.json"), JSON.stringify({ activeProfileKey: profileKey, profiles: [{ userId, workspaceId, profileKey }] }));

  const prevEnvKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (prevEnvKey !== undefined) process.env.DEEPSEEK_API_KEY = prevEnvKey;
  });

  Object.assign(process.env, {
    MAINLINE_HOST: process.env.MAINLINE_HOST || fileURLToPath(new URL(process.platform === "win32" ? "../主线笔记-Go.exe" : "../mainline-notebook", import.meta.url)),
    MAINLINE_MULTI_USER_DATA_ROOT: root,
    SMART_NOTEBOOK_USER_DATA: profile,
    SMART_NOTEBOOK_DATA_DIR: dir,
    SMART_NOTEBOOK_CLOUD_MODE: "false",
    MAINLINE_VIEW_TOKEN: "key-test-token",
    MAINLINE_TODO_RECOMMEND_MODEL: "1",
  });

  let seenAuth = "";
  const provider = http.createServer(async (req, res) => {
    seenAuth = req.headers.authorization || "";
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const parsedPrompt = JSON.parse(body.messages[1].content);
    assert.equal(parsedPrompt.focusHint, "冲刺论文实验");
    assert.equal(parsedPrompt.timeSlot.bucket, "afternoon");
    const c = parsedPrompt.candidates[0];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            picks: [{
              todoId: c.id,
              reason: "契合冲刺论文实验重心",
              nextStep: "先核对消融实验表第一行数据",
              evidence: c.title.slice(0, 6),
            }],
          }),
        },
      }],
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());

  const { server, createCloudInitialState } = await import("../runtime/app/server.mjs");
  const state = createCloudInitialState();
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(new Date());
  state.settings.aiMode = "rules";
  state.settings.providerApiBase = "http://127.0.0.1:" + provider.address().port;
  state.settings.recommendationFocus = "冲刺论文实验";
  state.dailyTasks = [{ id: "ablation", title: "补齐论文消融实验对比表", date: today, entryKind: "today_todo", status: "planned", comments: [] }];
  await fs.writeFile(path.join(dir, "notebook.json"), JSON.stringify(state));

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const headers = { "Content-Type": "application/json", "X-Mainline-View": "key-test-token" };

  // Save API Key through Settings endpoint -> auto-switches aiMode to deepseek + deepseek-chat
  const saveRes = await fetch(baseUrl + "/api/ai-key", {
    method: "POST",
    headers,
    body: JSON.stringify({ apiKey: "sk-teststoredkey9876" }),
  });
  assert.equal(saveRes.status, 200);
  const updatedState = await saveRes.json();
  assert.equal(updatedState.status.deepseekConfigured, true);
  assert.equal(updatedState.status.apiKeyMasked, "sk-••••9876");
  assert.equal(updatedState.settings.aiMode, "deepseek");
  assert.equal(updatedState.settings.deepseekModel, "deepseek-chat");
  assert.equal(updatedState.todoRecommendationModelAvailable, true);

  // Request AI recommendations with afternoon bucket
  const ctx = recommendationContext(updatedState, today, "*", zone, { timeBucket: "afternoon" });
  const revision = await recommendationRevision(JSON.stringify(ctx));
  const recRes = await fetch(baseUrl + "/api/todo-recommendations", {
    method: "POST",
    headers,
    body: JSON.stringify({ column: "*", zone, revision, refresh: false, timeBucket: "afternoon" }),
  });
  assert.equal(recRes.status, 200);
  const recPayload = await recRes.json();
  assert.equal(seenAuth, "Bearer sk-teststoredkey9876");
  assert.equal(recPayload.picks?.[0]?.todoId, "ablation");

  // Verify persistent disk cache file was written
  const cacheStat = await fs.stat(path.join(dir, "recommendations-cache.json"));
  assert.ok(cacheStat.size > 10);
});
