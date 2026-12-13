import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {createHomeSyncHandler} from "../runtime/app/home-sync.mjs";
import {createCloudInitialState, homeTransaction} from "../runtime/app/server.mjs";

test("家庭同步重放、版本冲突、旧请求和跨工作区快照",async t=>{
  process.env.MAINLINE_HOST ||= fileURLToPath(new URL(process.platform === "win32" ? "../主线笔记-Go.exe" : "../mainline-notebook", import.meta.url));
  process.env.SMART_NOTEBOOK_WORKSPACE_ID="own";
  let state=createCloudInitialState();state.settings.aiMode="rules";
  const options={token:"private-test-token",readState:async()=>state,
    mutateState:async fn=>{let next=structuredClone(state);await fn(next);state=next;return state},homeTransaction};
  const handler=createHomeSyncHandler(options);
  const srv=http.createServer((req,res)=>handler(req,res,new URL(req.url,"http://localhost")));
  srv.listen(0,"127.0.0.1");await once(srv,"listening");t.after(()=>srv.close());
  const call=async(action,payload={},requestId="",token=options.token,api="rpc")=>{
    const res=await fetch("http://127.0.0.1:"+srv.address().port+"/api/home/"+api,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(api==="rpc"?{action,payload,requestId}:payload)});
    return [res.status,await res.json()];
  };
  assert.equal((await call("task.list",{},"","expired-token"))[0],401);
  const todoId="today-todo-local";
  assert.equal((await call("todayTodo.add",{content:"一个待办",clientItems:[{id:todoId}]},"create"))[0],200);
  assert.equal((await call("todayTodo.add",{content:"一个待办",clientItems:[{id:todoId}]},"create"))[1].data.syncReceipt.duplicate,true);
  const collision=await call("todayTodo.add",{content:"另一条内容"},"create");
  assert.equal(collision[0],409);assert.equal(state.dailyTasks.length,1);
  let current=state.dailyTasks.find(t=>t.id===todoId);assert.equal(current.version,1);
  assert.equal((await call("todayTodo.setPin",{todoId,pinned:true,baseVersion:1},"pin"))[0],200);
  current=state.dailyTasks.find(t=>t.id===todoId);assert.equal(current.version,2);assert(current.pinned);
  const conflict=await call("todayTodo.complete",{todoId,baseVersion:1},"stale");
  assert.equal(conflict[0],409);assert.equal(conflict[1].error.latest.version,2);
  const wrong=await call("hybrid.mergeCloudRead",{sourceAction:"task.list",data:{tasks:[{id:"foreign",workspaceId:"other"}]}},"bad");
  assert.equal(wrong[0],409);assert(!state.tasks.some(t=>t.id==="foreign"));
  const batch=await call("",{operations:[
    {action:"todayTodo.complete",requestId:"complete",payload:{todoId,baseVersion:2}},
    {action:"todayTodo.complete",requestId:"complete",payload:{todoId,baseVersion:2}},
    {action:"todayTodo.setPin",requestId:"stale-pin",payload:{todoId,pinned:false,baseVersion:1}},
  ]},"",options.token,"batch");
  assert.equal(batch[0],200);assert.deepEqual(batch[1].data.results.map(r=>[r.ok,r.duplicate]),[[true,false],[true,true],[false,undefined]]);
  assert.equal(state.dailyTasks.find(t=>t.id===todoId).version,3);
  assert.equal((await call("todayTodo.completedByDate"))[1].data.todos.length,1);
  const entry=await call("journal.create",{id:"journal-local",content:"购物清单：牛奶、苹果"});
  assert.equal(entry[1].data.checklistItems.length,2);
  assert.equal((await call("journal.overview"))[1].data.entries.length,1);
  for(const api of ["bootstrap","journal.listArchive","source.list","proposal.list","trash.list","device.status","task.list"])assert.equal((await call(api))[0],200,api);
});

