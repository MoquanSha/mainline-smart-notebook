import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {changeNote} from "../desktop/notebook.mjs";
import {createCloudInitialState,handleAction} from "../runtime/app/server.mjs";

test("原始对话、整理重试、日记生成和附件归属通过实际桌面业务入口",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"mainline-workflow-"));
  const data=path.join(root,"acctA");
  const sessions=path.join(root,"sample-sessions");
  process.env.MAINLINE_HOST ||= fileURLToPath(new URL(process.platform === "win32" ? "../主线笔记-Go.exe" : "../mainline-notebook", import.meta.url));
  process.env.SMART_NOTEBOOK_DATA_DIR=data;
  process.env.DEEPSEEK_API_KEY="synthetic-loopback-only";
  await fs.mkdir(sessions);
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  let org=0,day=0,available=true;
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const part of req)chunks.push(part);
    const body=JSON.parse(Buffer.concat(chunks));assert.equal(req.headers.authorization,"Bearer synthetic-loopback-only");
    const sys=body.messages[0].content;let content;
    if(!available){res.writeHead(503);res.end("offline");return}
    if(sys.includes("主线笔记整理器 v6")){
      org++;
      content=org===1?"wrong JSON":JSON.stringify({summary:"已记录",actions:[{type:"note",title:"保存测试结果",detail:"合成记录",confidence:.98,needsConfirmation:false,suggestedHandling:"record_only"}]});
    }else if(sys.includes("主线笔记今日小记整理器")){
      day++;content=JSON.stringify({daySummary:"已整理测试记录。",periods:[{title:"验证测试记录",summary:"按原文归档。",status:"completed",startTime:"12:00",endTime:"13:00"}]});
    }else{content="整理后的测试笔记"}
    res.setHeader("content-type","application/json");res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>server.close());
  const st=createCloudInitialState();
  Object.assign(st.settings,{aiMode:"deepseek",providerApiBase:"http://127.0.0.1:"+server.address().port,retryCount:1,codexSessionsDir:sessions,redactSecrets:true});
  const time=new Date();const at=i=>new Date(time.getTime()-60000+i*1000).toISOString();
  const events=[
    {type:"session_meta",timestamp:at(0),payload:{cwd:root}},
    {type:"event_msg",timestamp:at(1),payload:{type:"user_message",message:"我需要保存测试结果，token=synthetic-only"}},
    {type:"response_item",timestamp:at(2),payload:{type:"message",role:"assistant",phase:"final_answer",content:[{type:"output_text",text:"已生成测试记录。"}]}},
    {type:"response_item",timestamp:at(3),payload:{type:"reasoning",content:[{type:"text",text:"private-fixture"}]}}
  ];
  await fs.writeFile(path.join(sessions,"rollout-abc.jsonl"),events.map(e=>JSON.stringify(e)).join("\n"));
  const act=(action,b={})=>handleAction(st,{action,...b});
  await act("codex.scanRecent");await act("codex.scanRecent");
  assert.equal(st.captures.filter(c=>c.source==="codex").length,2);
  const c=st.captures.find(c=>c.kind==="user_prompt");assert(!c.content.includes("synthetic-only"));
  const transcript=await fs.readdir(path.join(data,"codex-clean","readable"));assert.equal(transcript.length,1);
  const saved=await fs.readFile(path.join(data,"codex-clean","readable",transcript[0]),"utf8");assert(saved.includes("已生成测试记录"));assert(!saved.includes("private-fixture"));assert(!saved.includes("synthetic-only"));
  await act("capture.reanalyze",{captureId:c.id});
  assert.equal(org,2);assert.equal(st.captures.find(e=>e.id===c.id).status,"processed");
  const run=st.aiRuns.find(r=>r.taskType==="fact_and_task_extraction");assert.equal(run.status,"success");assert.equal(run.retryCount,1);
  await act("diary.organizeInput",{inputId:"fixture-input",content:"补充测试结果"});
  assert.equal(day,1);assert(st.days.some(d=>d.synthesisSource==="llm"&&d.manualInputs.some(i=>i.id==="fixture-input")&&d.periods.some(p=>p.title==="验证测试记录")));
  await act("capture.add",{id:"fixture",content:"记录测试材料"});
  await act("capture.annotationAdd",{captureId:"fixture",content:"测试材料已整理"});
  assert.equal(st.captures.find(c=>c.id==="fixture").annotations[0].organizedBy,"deepseek");
  available=false;
  await act("capture.reanalyze",{captureId:c.id});
  assert(st.aiRuns.some(r=>r.taskType==="local_fallback"&&r.status==="fallback"));assert(st.errors.some(e=>e.type==="llm"||e.kind==="llm"));
  await act("daily.replan");
  assert.equal(st.syncRuns[0].status,"success");assert(st.aiRuns.some(r=>r.taskType==="daily_timeline_synthesis"&&r.status==="fallback"));
  st.settings.aiMode="rules";
  const bytes=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYXsAAAAASUVORK5CYII=","base64");
  const stage=(mimeType)=>changeNote({},{action:"attachment.stage",data:bytes.toString("base64"),fileName:"%E5%9B%BE.png",mimeType},[],{});
  await assert.rejects(stage("image/jpeg"),/文件格式/);
  const img=(await stage("image/png")).value;
  await act("todayTodo.add",{content:"附件归档",clientItems:[{id:"todo"}]});
  const add=(id,ids)=>act("todayTodo.commentAdd",{todoId:"todo",commentId:id,attachmentIds:ids});
  await assert.rejects(add("todo_comment_client_1_a",[img.id,"invalid"]),/标识无效/);
  assert.deepEqual(await fs.readFile(path.join(data,"comment-images-pending",img.relativePath)),bytes);
  await add("todo_comment_client_1_a",[img.id]);await add("todo_comment_client_1_a",[img.id]);await add("todo_comment_client_2_b",[img.id]);
  const comments=st.dailyTasks.find(t=>t.id==="todo").comments;
  assert.equal(comments.length,2);assert.deepEqual(comments[0].attachments,comments[1].attachments);assert.equal(comments[0].attachments[0].fileName,"图.png");
  process.env.SMART_NOTEBOOK_DATA_DIR=path.join(root,"acctB");
  await assert.rejects(add("todo_comment_client_3_c",[img.id]),/已失效/);
});
