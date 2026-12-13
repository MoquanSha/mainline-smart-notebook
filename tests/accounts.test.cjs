const {test} = require("node:test");
const assert = require("node:assert/strict");
const {spawn,execFileSync} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createInterface} = require("node:readline");
const {once} = require("node:events");
const root=path.resolve(__dirname,"..");
const sleep = ms=>new Promise(r=>setTimeout(r,ms));
async function until(check,message){for(let i=0;i<600;i++){if(check())return;await sleep(25)}throw Error(message)}
test("真实桌面服务的账号切换、撤销授权、断线重试和退出", {timeout:120000}, async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mainline-login-test-"));
 const host=path.join(dir, process.platform === "win32" ? "test-host.exe" : "test-host");
 const goTool = process.env.MAINLINE_GO_TOOL || [
   path.join(root, ".toolchain", "go", "bin", process.platform === "win32" ? "go.exe" : "go"),
   "/opt/homebrew/bin/go",
   "/usr/local/go/bin/go",
 ].find(fs.existsSync) || "go";
 execFileSync(goTool,["test","-c","-o",host,"."],{cwd:root,windowsHide:true});
 const worker=spawn(process.execPath,["--require",path.join(__dirname,"mock-cloud.cjs"),path.join(root,"desktop","worker.cjs")],{
  env:{...process.env,MAINLINE_BASELINE:path.join(root,"runtime","app"),MAINLINE_HOST:host,MAINLINE_RESOURCES:path.join(root,"runtime"),NODE_PATH:path.join(root,"runtime","node_modules"),MAINLINE_MULTI_USER_DATA_ROOT:dir,PORT:""},windowsHide:true
 });
 const done=once(worker,"exit");let stderr="";worker.stderr.on("data",c=>stderr+=c);
 t.after(async()=>{worker.stdin.end();await done;fs.rmSync(dir,{recursive:true,force:true})});
 let page;let remoteEvents=0;let id=0;const pending=new Map();
 createInterface({input:worker.stdout}).on("line",line=>{
  let e;try{e=JSON.parse(line)}catch{return}
  if(e.event==="remote")remoteEvents++;
  if(e.event==="error") stderr+=e.message; if(["account","notebook"].includes(e.event))page=e;
  if(e.id){pending.get(e.id)?.(e);pending.delete(e.id)}
 });
 const call=(method,args=[],generation=page.generation)=>new Promise((resolve,reject)=>{
   pending.set(++id,e=>e.error?reject(new Error(e.error)):resolve(e.value));worker.stdin.write(JSON.stringify({id,method,args,generation})+"\n")
 });
 for(let i=0;i<400&&!page;i++) {if(worker.exitCode!==null)throw new Error(stderr);await sleep(50)}
 assert.equal(page?.event,"account",stderr);
 const login=async name=>{await call("profile:login-start",[{endpoint:"https://mock.invalid/"+name}]);return call("profile:login-complete",[name])};
 await assert.rejects(login("expired"),/过期/);
 const calls=()=>fs.readFileSync(path.join(dir,"calls.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
 await call("profile:login-start",[{endpoint:"https://mock.invalid/slow"}]);
 const late=assert.rejects(call("profile:login-complete",["slow"]),/失效|改变/);
 await until(()=>calls().some(c=>c.actor==="slow"&&c.action==="login.qr.poll"),"QR poll did not begin");
 await Promise.all([late,call("profile:login-cancel",["slow"])]);
 assert.deepEqual(await call("profile:list"),[]);
 const a=(await login("alpha")).profile, pageA=page;
 assert.equal(page.event,"notebook");
 const action=(body)=>fetch(page.url+"/api/action",{method:"POST",headers:{"Content-Type":"application/json","X-Mainline-View":page.lease},body:JSON.stringify(body)}).then(async r=>{assert.equal(r.status,200);return r.json()});
 const state=()=>fetch(page.url+"/api/state",{headers:{"X-Mainline-View":page.lease}}).then(r=>r.json());
 fs.writeFileSync(path.join(dir,"offline"),"");
 const withColumn=await action({action:"todayTodo.saveColumn",name:"研究",color:"#25866c"});
 const columnId=withColumn.settings.todoColumns[0].id;
 const integrated=Boolean(process.env.MAINLINE_WEB_TEST_SOURCE);
 const browserOrder=(actor,edit)=>fetch("http://127.0.0.1:"+fs.readFileSync(path.join(dir,"fixture-port"),"utf8")+"/fixture-browser/"+actor,
   edit?{method:"POST",body:JSON.stringify(edit)}:{}).then(async r=>{assert.equal(r.status,200);return r.json()});
 let secondId;
 if(integrated){
   const s=await action({action:"todayTodo.saveColumn",name:"投稿",color:"#bd7b22"});
   secondId=s.settings.todoColumns.find(c=>c.name==="投稿").id;
   const sorted=await action({action:"todayTodo.reorderColumns",orderedIds:[secondId,columnId]});
   assert.deepEqual(sorted.meta.pendingTodoColumnOrder.columns.map(c=>c.id),[secondId,columnId]);
 }
 await action({action:"todayTodo.add",content:"alpha-owned",columnId,clientItems:[{id:"today-todo-alpha-only"}]});
 // Split the HTTP body inside a UTF-8 character, as a real socket is allowed to do.
 const longText="长笔记".repeat(1800);
 const bytes=Buffer.from(JSON.stringify({action:"capture.add",id:"long-alpha-only",source:"manual",content:longText}));
 const split=bytes.indexOf(Buffer.from("长笔记"))+1;
 await new Promise((resolve,reject)=>{
   const req=require("node:http").request(page.url+"/api/action",{method:"POST",headers:{"X-Mainline-View":page.lease,"content-type":"application/json"}},res=>{res.resume();res.on("end",()=>res.statusCode===200?resolve():reject(Error("保存长笔记失败 "+res.statusCode)))});
   req.on("error",reject);req.write(bytes.subarray(0,split));setTimeout(()=>req.end(bytes.subarray(split)),25);
 });
 const nativeSnapshot=await fetch(page.url+"/api/sync-state",{headers:{"X-Mainline-View":page.lease}}).then(r=>r.json());
 assert.equal(nativeSnapshot.captures.find(c=>c.id==="long-alpha-only")?.content,longText,"full notebook snapshot before cloud sync");
 const eventsBefore=remoteEvents;
 await assert.rejects(call("cloud:sync"),/模拟断网/);fs.unlinkSync(path.join(dir,"offline"));
 const afterOffline=calls().length;
 let caughtUp=false;
 for(let i=0;i<400&&!caughtUp;i++){caughtUp=remoteEvents>eventsBefore&&calls().slice(afterOffline).some(r=>r.action==="sync.push"&&r.actor==="alpha"&&r.ids.includes("today-todo-alpha-only"));if(!caughtUp)await sleep(20)}
 assert(caughtUp,"offline edit replayed automatically without a manual refresh");
 if(integrated){
   const webRead=await browserOrder("alpha");
   assert.deepEqual(webRead.columns.map(c=>c.id),[secondId,columnId],"fresh browser saw actual Go order including empty column");
   assert.equal((await state()).meta.pendingTodoColumnOrder,undefined);
   await browserOrder("alpha",{writer:"test-browser-alpha",sequence:1,columns:[...webRead.columns].reverse()});
   await call("cloud:sync");
   assert.deepEqual((await state()).meta.todoColumnOrder.columns.map(c=>c.id),[columnId,secondId]);
 }
 const columnPushes=()=>fs.readFileSync(path.join(dir,"column-push.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
 assert(columnPushes().some(c=>c.actor==="alpha"&&c.todoId==="today-todo-alpha-only"&&c.color==="#25866c"&&c.name==="研究"));
 assert.deepEqual(calls().filter(r=>r.actor==="alpha").flatMap(r=>r.journalHashes).slice(-1),[require("node:crypto").createHash("sha256").update(longText).digest("hex")],"synchronized complete journal, independent of display preview");
 fs.writeFileSync(path.join(dir,"delay"),"");
 const before=calls().length;
 const sync=call("cloud:sync");
 await until(()=>calls().slice(before).some(c=>c.action==="sync.head"),"delayed sync did not begin");
 if(integrated){
   await sync;
   fs.writeFileSync(path.join(dir,"offline"),"");
   await action({action:"todayTodo.reorderColumns",orderedIds:[secondId,columnId]});
   await assert.rejects(call("cloud:sync"),/模拟断网/);
   fs.writeFileSync(path.join(dir,"legacy-order"),"");
   fs.unlinkSync(path.join(dir,"offline"));
   const olderService=await call("cloud:sync");
   assert.equal(olderService.connected,true);
   assert.equal(olderService.columnOrderPending,true,"old backend must never acknowledge the private sort");
   assert.deepEqual((await state()).meta.pendingTodoColumnOrder.columns.map(c=>c.id),[secondId,columnId]);
   await call("profile:switch");
   fs.unlinkSync(path.join(dir,"legacy-order"));
 }else await Promise.all([sync,call("profile:switch")]);
 fs.unlinkSync(path.join(dir,"delay"));
 const b=(await login("beta")).profile;
 assert.notEqual(a.profileKey,b.profileKey);
 assert.equal((await fetch(page.url+"/api/state",{headers:{"X-Mainline-View":pageA.lease}})).status,403);
 assert(!(await state()).dailyTasks.some(row=>row.title==="alpha-owned"));
 assert(!(await state()).settings.todoColumns?.length);
 if(integrated){
   assert.deepEqual((await browserOrder("beta")).columns,[]);
   assert.equal((await state()).meta.pendingTodoColumnOrder,undefined);
   assert.deepEqual((await browserOrder("alpha")).columns.map(c=>c.id),[columnId,secondId],"alpha's queued sort stayed offline while beta was active");
 }
 const wrongMerge=await fetch(page.url+"/api/action",{method:"POST",headers:{"Content-Type":"application/json","X-Mainline-View":page.lease},body:JSON.stringify({action:"cloud.merge",collections:{captures:[{id:"foreign",workspaceId:"w-alpha"}]}})});
 assert(wrongMerge.status>=400);assert(!(await state()).captures.some(c=>c.id==="foreign"));
 await assert.rejects(call("cloud:sync",[],pageA.generation),/切换/);
 await action({action:"todayTodo.add",content:"beta-owned",clientItems:[{id:"today-todo-beta-only"}]});
 const betaDir=path.join(dir,"profiles",b.profileKey), betaCfg=path.join(betaDir,"cloud-sync.json");
 const own=fs.readFileSync(betaCfg),foreign=JSON.parse(fs.readFileSync(path.join(dir,"profiles",a.profileKey,"cloud-sync.json")));
 const swapped={...JSON.parse(own), encryptedToken:foreign.encryptedToken};
 fs.writeFileSync(betaCfg,JSON.stringify(swapped));
 const beforeMismatch=calls().length;
 assert.equal((await call("cloud:status")).needsLogin,true);
 await assert.rejects(call("cloud:sync"));assert.equal(calls().length,beforeMismatch);
 fs.writeFileSync(betaCfg,own);fs.unlinkSync(path.join(betaDir,"cloud-sync.reauth"));
 await call("cloud:sync");
 fs.writeFileSync(path.join(dir,"revoked"),"");
 await assert.rejects(call("cloud:sync"),/登录已失效/);
 const requests=calls().length;assert.equal((await call("cloud:status")).needsLogin,true);
 await assert.rejects(call("cloud:sync"),/登录已失效/);assert.equal(calls().length,requests);
 fs.unlinkSync(path.join(dir,"revoked"));
 await call("profile:logout");
 const rows=await call("profile:list");assert.equal(rows.find(p=>p.profileKey===b.profileKey).connected,false);
 assert.equal(rows.find(p=>p.profileKey===a.profileKey).connected,true);
 fs.writeFileSync(path.join(dir,"live-watch"),"");
 const reconnectStart=calls().length;
 await call("profile:activate",[a.profileKey]);
 const restored=await state();assert(restored.dailyTasks.some(row=>row.title==="alpha-owned"));assert(!restored.dailyTasks.some(row=>row.title==="beta-owned"));
 if(integrated){
   assert.deepEqual((await browserOrder("alpha")).columns.map(c=>c.id),[secondId,columnId]);
   assert.equal(restored.meta.pendingTodoColumnOrder,undefined);
   assert(!calls().some(c=>c.actor==="beta"&&c.action==="sync.columnOrder"));
 }
 assert.equal(restored.dailyTasks.find(r=>r.title==="alpha-owned").todoColumn.id,columnId);
 assert(!columnPushes().some(c=>c.actor==="beta"));
 assert(!calls().some(c=>c.action==="sync.replaceTasks"||c.ids.some(id=>id.includes(c.actor==="alpha"?"beta-only":"alpha-only"))));
 let recovered=false;
 for(let i=0;i<500&&!recovered;i++){
   const history=calls().slice(reconnectStart);
   const binds=history.filter(c=>c.action==="realtime.bind"&&c.actor==="alpha");
   recovered=binds.length===2&&history.slice(history.indexOf(binds[1])+1).some(c=>c.action==="sync.head"&&c.actor==="alpha");
   if(!recovered)await sleep(20);
 }
 assert(recovered,"automatic reconciliation after socket interruption");
 await sleep(450);
 const count=calls().length;await sleep(1200);assert.equal(calls().length,count);
 console.log(JSON.stringify({simulatedFunctionCalls:count,requestBodyBytes:calls().reduce((n,c)=>n+c.bytes,0),idleRequests:0}));
});


