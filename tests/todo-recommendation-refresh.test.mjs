import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { recommendationContext, recommendationRevision } from "../runtime/app/ai/todo-recommendations.ts";

test("manual refresh regenerates recommendations once; ordinary reads reuse the last successful result", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mainline-recommend-refresh-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const userId = "fixture-user", workspaceId = "fixture-space";
  const profileKey = createHash("sha256").update(userId + "\n" + workspaceId).digest("hex").slice(0,24);
  const profile = path.join(root,"profiles",profileKey), dir = path.join(profile,"data");
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(root,"profiles.json"),JSON.stringify({activeProfileKey:profileKey,profiles:[{userId,workspaceId,profileKey}]}));
  Object.assign(process.env, {
    MAINLINE_HOST: process.env.MAINLINE_HOST || fileURLToPath(new URL(process.platform === "win32" ? "../主线笔记-Go.exe" : "../mainline-notebook", import.meta.url)),
    MAINLINE_MULTI_USER_DATA_ROOT: root, SMART_NOTEBOOK_USER_DATA: profile,
    SMART_NOTEBOOK_DATA_DIR: dir, SMART_NOTEBOOK_CLOUD_MODE: "false", MAINLINE_VIEW_TOKEN: "test-view-only",
    MAINLINE_TODO_RECOMMEND_MODEL: "1", DEEPSEEK_API_KEY: "synthetic-loopback-only",
  });
  let calls = 0;
  const provider = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-loopback-only");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const candidates = JSON.parse(input.messages[1].content).candidates;
    const todo = candidates.sort((a,b) => b.activityAt.localeCompare(a.activityAt))[0];
    calls++;
    const backup = todo.title.includes("实验日志");
    const nextStep = backup ? "核对待备份的实验日志" : calls === 1 ? "检查投稿格式" : "核对投稿附件";
    await new Promise(resolve => setTimeout(resolve, 150));
    const content = JSON.stringify({picks:[{todoId:todo.id, nextStep, reason:backup ? "已有明确的备份对象" : "先明确投稿要求", evidence:todo.title}]});
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const {server, createCloudInitialState} = await import("../runtime/app/server.mjs");
  const state = createCloudInitialState();
  state.settings.providerApiBase = "http://127.0.0.1:" + provider.address().port;
  const zone = "Asia/Shanghai", day = new Intl.DateTimeFormat("sv-SE", {timeZone:zone}).format(new Date());
  state.dailyTasks = [{id:"paper", title:"核对 RSS 投稿要求", date:day, entryKind:"today_todo", status:"planned", comments:[]}];
  await fs.writeFile(path.join(dir, "notebook.json"), JSON.stringify(state));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = "http://127.0.0.1:" + server.address().port + "/api/todo-recommendations";
  const revision = await recommendationRevision(JSON.stringify(recommendationContext(state, day, "*", zone)));
  const request = (refresh, token = "test-view-only", current = revision) => fetch(endpoint, {method:"POST",
    headers:{"Content-Type":"application/json", "X-Mainline-View":token}, body:JSON.stringify({column:"*", zone, revision:current, refresh})});
  async function read(refresh) {
    const response = await request(refresh);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.revision, revision);
    return result.picks[0].nextStep;
  }
  assert.equal((await request(true, "different-account")).status, 403);
  assert.equal(await read(false), "检查投稿格式");
  assert.equal(await read(false), "检查投稿格式");
  assert.equal(calls, 1);
  assert.deepEqual(await Promise.all([read(true), read(true)]), ["核对投稿附件", "核对投稿附件"]);
  assert.equal(await read(false), "核对投稿附件");
  assert.equal(calls, 2);

  const saved = await fetch(new URL("/api/action", endpoint), {method:"POST",
    headers:{"Content-Type":"application/json","X-Mainline-View":"test-view-only"},
    body:JSON.stringify({action:"todayTodo.add",date:day,content:"把实验日志备份到移动硬盘"})});
  const updated = await saved.json();
  assert.equal(saved.status,200,updated.error);
  const added = updated.dailyTasks.find(todo => todo.title.includes("实验日志"));
  assert.ok(added?.createdAt);
  const nextRevision = await recommendationRevision(JSON.stringify(recommendationContext(updated, day, "*", zone)));
  assert.notEqual(nextRevision,revision);
  const stale = await (await request(true)).json();
  assert.deepEqual(stale,{revision:nextRevision,picks:null});
  assert.equal(calls,2);
  const next = await (await request(true,"test-view-only",nextRevision)).json();
  assert.equal(next.picks[0].todoId,added.id);
  assert.equal(calls,3);
});
