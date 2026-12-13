// Process-local substitute. Only loopback requests may leave this test process.
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.MAINLINE_MULTI_USER_DATA_ROOT;
const webSource = process.env.MAINLINE_WEB_TEST_SOURCE;
const fixtureOrders = webSource ? import(require('node:url').pathToFileURL(path.join(webSource,'web','column-order-fixture.mjs')).href)
  .then(m => m.orderFixture()) : null;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init={}) => {
  const url = new URL(input);
  if (url.hostname === "127.0.0.1") return originalFetch(input,init);
  if (url.hostname !== "mock.invalid") throw new Error("test denied external network");
  const { action, payload } = JSON.parse(init.body);
  const actor = url.pathname.slice(1);
  const token = init.headers.Authorization || "";
  if (!action.startsWith("login.") && token !== "Bearer mock-"+actor) throw new Error("test token mismatch");
  fs.appendFileSync(path.join(root,"calls.jsonl"),JSON.stringify({actor,action,bytes:Buffer.byteLength(init.body),journalHashes:(payload.operations||[]).filter(o=>o.collection==="captures").map(o=>require("node:crypto").createHash("sha256").update(o.data.content||"").digest("hex")),ids:(payload.operations||[]).map(o=>o.id)})+"\n");
  if (action === "sync.push") {
    const columns = (payload.operations || []).filter(o => o.data?.todoColumn).map(o => ({
      todoId:o.id, name:o.data.todoColumn.name, color:o.data.todoColumn.color, actor,
    }));
    if (columns.length) fs.appendFileSync(path.join(root,"column-push.jsonl"),columns.map(c=>JSON.stringify(c)).join("\n")+"\n");
  }
  let data;
  if(action==="sync.head" && fs.existsSync(path.join(root,"revoked")))return Response.json({ok:false,error:{code:"UNAUTHORIZED"}},{status:401});
  switch (action) {
  case "login.qr.create": data = { sessionId:actor,pollToken:"poll",expiresAt:new Date(Date.now()+(actor==="expired"?-1000:60000)).toISOString(),qrDataUrl:"data:image/png;base64,AA==" };break;
  case "login.qr.poll":
    if(actor==="slow") await new Promise(r=>setTimeout(r,250));
    if (fixtureOrders) (await fixtureOrders).register(actor);
    data={status:"authorized",userId:actor,workspaceId:"w-"+actor,deviceId:"pc",token:"mock-"+actor};break;
  case "login.qr.cancel":data={cancelled:true};break;
  case "realtime.ticket":data=fs.existsSync(path.join(root,"live-watch"))?{available:true,workspaceId:"w-"+actor,signalId:"signal-"+actor,envId:"fixture",ticket:actor}:{available:false};break;
  case "realtime.bind":if(payload.uid!=="uid-"+actor)throw Error("ticket identity mismatch");data={ok:true};break;
  case "sync.head":
    if (fs.existsSync(path.join(root,"offline"))) throw new Error("模拟断网");
    if(fs.existsSync(path.join(root,"delay"))) await new Promise(r=>setTimeout(r,350));
    if(fs.existsSync(path.join(root,"legacy-order"))) return Response.json({ok:true,data:{revision:"initial"}});
    if (fixtureOrders) return Response.json(await (await fixtureOrders).native(actor,action,payload));
    data={revision:"mock-revision"};break;
  case "sync.columnOrder":
    if (!fixtureOrders || fs.existsSync(path.join(root,'offline'))) throw new Error('模拟断网');
    return Response.json(await (await fixtureOrders).native(actor,action,payload));
  case "sync.pull":data={hasMore:false,changes:[],nextCursor:"cursor"};break;
  case "sync.push":data={applied:payload.operations.map(o=>({collection:o.collection,id:o.id,document:o.data})),conflicts:[]};break;
  default:throw new Error("unexpected cloud request: "+action);
  }
  return Response.json({ok:true,data});
};


// Native test transport sends only mock.invalid traffic to this loopback fixture.
const http=require("node:http");
const fixture=http.createServer(async(req,res)=>{
  try {
    const chunks=[];for await(const part of req)chunks.push(part);const body=Buffer.concat(chunks).toString("utf8");
    if (fixtureOrders && req.url.startsWith('/fixture-browser/')) {
      const actor=req.url.split('/').pop(), f=await fixtureOrders, account=f.register(actor);
      const order=body ? await f.web(actor,'todayTodo.reorderColumns',{...JSON.parse(body),expectedUser:account.userId,expectedWorkspace:account.workspaceId},'web_'+require('node:crypto').randomUUID())
        : (await f.browser(actor)).todoColumnOrder;
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(order));return;
    }
    const result=await fetch("https://mock.invalid"+req.url,{body,headers:{Authorization:req.headers.authorization||""}});
    res.writeHead(result.status,{"Content-Type":"application/json"});res.end(await result.text());
  }catch(e){res.writeHead(503,{"Content-Type":"application/json"});res.end(JSON.stringify({ok:false,error:{message:e.message}}))}
});
fixture.listen(0,"127.0.0.1",()=>{
  process.env.MAINLINE_FIXTURE_PROXY="http://127.0.0.1:"+fixture.address().port;
  if (fixtureOrders) fs.writeFileSync(path.join(root,'fixture-port'),String(fixture.address().port));
});
fixture.unref();

const Module=require("node:module");
const realLoad=Module._load;
let opened=0;
Module._load=function(spec,...args){
  if(spec!=="@cloudbase/js-sdk")return realLoad.call(this,spec,...args);
  return {init(){
    let actor;
    return {auth(){return {async signInWithCustomTicket(get){actor=await get()},async getCurrentUser(){return {uid:"uid-"+actor}}}},
      database(){return {collection(){return {where(filter){return {watch(handler){
        if(filter.workspaceId!=="w-"+actor||filter._id!=="signal-"+actor)throw Error("wrong subscription scope");
        const timer=++opened===1?setTimeout(()=>handler.onError(Error("socket lost")),30):null;
        return {close(){clearTimeout(timer)}};
      }}}}}}}};
  }};
};
