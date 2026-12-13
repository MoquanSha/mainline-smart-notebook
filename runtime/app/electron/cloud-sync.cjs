// The CloudBase SDK owns its realtime socket. The Go process owns account
// credentials, synchronization requests, record reconciliation and cursors.
const cloudbase = require("@cloudbase/js-sdk");
const {createInterface}=require("node:readline");
const {once}=require("node:events");
const {execFile,spawn} = require("node:child_process");

function invoke(method, userData, input={}) {
  return new Promise((resolve,reject)=>{
    const child=execFile(process.env.MAINLINE_HOST,["cloud",method],{windowsHide:true,encoding:"utf8",maxBuffer:4*1024*1024},(error,stdout,stderr)=>{
      if(error) {
        try { const detail=JSON.parse(stderr); return reject(Object.assign(new Error(detail.message),{code:detail.code})); }
        catch { return reject(new Error(stderr.trim() || "同步服务未完成请求")); }
      }
      try { resolve(JSON.parse(stdout)); } catch(e){reject(e)}
    });
    child.stdin.on("error",()=>{});
    child.stdin.end(JSON.stringify({userData,...input}));
  });
}
async function watchRemote(dir,onChange,signal,onReady=()=>{}) {
  if(signal.aborted)return;
  const ticket=await invoke("ticket",dir);
  if(signal.aborted)return;
  if(!ticket.available)throw Object.assign(new Error("实时订阅未配置"),{code:"REALTIME_NOT_CONFIGURED"});
  const instance=cloudbase.init({env:ticket.envId,timeout:20000});
  const auth=instance.auth({persistence:"none"});
  await auth.signInWithCustomTicket(()=>Promise.resolve(ticket.ticket));
  const uid=(await auth.getCurrentUser())?.uid;
  if(signal.aborted)return;
  if(!uid)throw new Error("实时连接身份验证失败");
  await invoke("bind",dir,{payload:{uid}});
  if(signal.aborted)return;
  await new Promise((resolve,reject)=>{
    let watcher,closed=false;
    function finish(err) {
      if(closed)return;
      closed=true;
      signal.removeEventListener("abort",stop);
      try{watcher?.close()}catch{}
      if(err)reject(err);else resolve();
    }
    const stop=()=>finish();
    signal.addEventListener("abort",stop,{once:true});
    try {
      watcher=instance.database().collection("sync_signals").where({_id:ticket.signalId,kind:"sync_signal",workspaceId:ticket.workspaceId}).watch({
        onChange(snapshot) {
          const doc=snapshot?.docs?.[0];
          if(doc&&!closed&&doc.workspaceId===ticket.workspaceId&&doc.sourceDeviceId!==ticket.deviceId)onChange({type:"changed",revision:doc.revision||""});
        },
        onError:finish
      });
      if(closed)watcher?.close();else if(signal.aborted)stop();else onReady();
    }catch(e){finish(e)}
  });
}
async function supervise(dir,onChange,signal) {
  if(signal.aborted)return;
  const child=spawn(process.env.MAINLINE_HOST,["watch"],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
  const subscription = new AbortController();
  const close=()=>{subscription.abort();child.stdin.end()};
  signal.addEventListener("abort",close,{once:true});
  child.stdin.on("error",()=>{});
  const completed=once(child,"close");completed.catch(()=>{});
  const lines=createInterface({input:child.stdout});
  const notify=(state,code)=>{if(!signal.aborted && !child.stdin.destroyed)child.stdin.write(JSON.stringify({state,code})+"\n")};
  let listening=null;
  try {
    for await(const line of lines) {
      if(signal.aborted)break;
      const command=JSON.parse(line);
      if(command==="reconcile")onChange({type:"reconnected"});
      if(command==="subscribe" && !listening){
        listening=watchRemote(dir,onChange,subscription.signal,()=>notify("ready"))
          .then(()=>notify("failed","DISCONNECTED"),error=>notify("failed",error.code || "NETWORK"))
          .finally(()=>{listening=null});
      }
    }
    await completed;
  }finally{signal.removeEventListener("abort",close);close();if(child.exitCode===null)child.kill();await listening}
}
async function retrySync(attempt,signal) {
  if(signal.aborted)return;
  const child=spawn(process.env.MAINLINE_HOST,["watch","retry"],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
  const stop=()=>child.stdin.end();
  signal.addEventListener("abort",stop,{once:true});child.stdin.on("error",()=>{});
  const closed=once(child,"close");closed.catch(()=>{});
  try {
    for await(const line of createInterface({input:child.stdout})){
      if(signal.aborted)break;
      if(JSON.parse(line)!=="retry")continue;
      let reply={state:"ready"};
      try{await attempt()}catch(error){reply={state:"failed",code:error.code}}
      if(!signal.aborted&&!child.stdin.destroyed)child.stdin.write(JSON.stringify(reply)+"\n");
    }
    await closed;
  } finally {signal.removeEventListener("abort",stop);stop();if(child.exitCode===null)child.kill()}
}
module.exports={
 savePairing:(dir,pairing)=>invoke("pair",dir,{pairing}),
 sync:(dir,serverUrl)=>invoke("sync",dir,{serverUrl}),
 status:dir=>invoke("status",dir),disconnect:dir=>invoke("disconnect",dir),watchRemote:supervise,retrySync
};

