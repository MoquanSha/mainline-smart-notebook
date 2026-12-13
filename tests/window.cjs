// Exercise the actual Windows executable and embedded WebView2 with two offline accounts.
const fs=require("node:fs"), os=require("node:os"), path=require("node:path"),net=require("node:net");
const {spawn,spawnSync,execFileSync}=require("node:child_process");
const assert=require("node:assert/strict");
const {chromium}=require("playwright");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mainline-window-test-"));
const exe=process.env.MAINLINE_TEST_EXE || path.resolve(__dirname,"../主线笔记-Go.exe");
const pause=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const probe=net.createServer();await new Promise(r=>probe.listen(0,"127.0.0.1",r));const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={...process.env,MAINLINE_MULTI_USER_DATA_ROOT:dir,MAINLINE_GO_DATA:dir,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --remote-debugging-port="+port};
 for(const id of ["alpha","beta"]) execFileSync(exe,["profile","registerProfile"],{env,input:JSON.stringify({userId:id,workspaceId:"w-"+id,displayName:id}),windowsHide:true});
 const proc=spawn(exe,[],{env,windowsHide:true});let browser; let stderr="";
 proc.stderr.on("data",v=>stderr+=v);
 try{
 for(let i=0;i<200;i++){if(proc.exitCode!==null) throw Error("Desktop exited: "+proc.exitCode+" "+stderr);
 try{browser=await chromium.connectOverCDP("http://127.0.0.1:"+port,{timeout:600});break}catch{await pause(150)}}
 assert(browser,"No WebView2 connection: "+stderr);
 const ctx=browser.contexts()[0],p=ctx.pages()[0]||await ctx.waitForEvent("page");p.setDefaultTimeout(15000);
 const pageErrors=[];
 p.on("pageerror",e=>{pageErrors.push(e.message);console.error("WebView:",e.message,e.stack)});
 p.on("response",r=>{if(r.status()>=400)console.error("HTTP",r.status(),new URL(r.url()).pathname)});
 await p.locator("#profileList .profile-item").filter({hasText:"alpha"}).getByText("进入").click();
 await p.getByText("今日待办",{exact:true}).first().waitFor({timeout:35000}).catch(async e=>{console.error("Page:",p.url(),(await p.locator("body").innerText()).slice(0,300));throw e});
 const appOrigin=await p.evaluate(()=>location.origin);
 assert.match(await p.title(),/主线笔记/);
 const entries=await p.evaluate(()=>Promise.all(["/","/index.html","/todo-board.html"].map(async url=>{
   const response=await fetch(url); if (!response.ok) throw Error("页面入口 "+response.status);
   return response.text();
 })));
 assert.equal(entries[0],entries[1]); assert.equal(entries[0],entries[2]);
 assert.match(entries[0],/\/assets\/todo-board-[\w-]+\.js/);
 assert.equal(await p.evaluate(async()=>(await mainlineAccounts.current()).userId),"alpha");
 if (process.env.MAINLINE_TEST_UPDATE_GUARD) {
   const runner=path.resolve(__dirname,"../desktop/update.mjs");
   const before=fs.statSync(exe,{bigint:true});
   const result=spawnSync(process.execPath,[runner],{windowsHide:true,encoding:"utf8",timeout:20000});
   assert.notEqual(result.status,0);
   assert.match(result.stderr,/请先正常退出/);
   assert.equal(fs.statSync(exe,{bigint:true}).ino,before.ino);
   assert.equal(fs.existsSync(exe+".updating"),false);
 }
 const names=["灵光一现","今日小记","数据档案","设置与连接","今日待办"];
 for(const n of names) {await p.getByText(n,{exact:true}).first().click();await p.waitForTimeout(120);}
 await require("./window-columns.cjs")(p);
 await require("./window-recommendations.cjs")(p);
 const recommendToggle=p.getByRole("button",{name:"AI 推荐",exact:true});
 await recommendToggle.click();
 assert.equal(await recommendToggle.getAttribute("aria-pressed"),"false");
 await p.evaluate(()=>localStorage.setItem("mainline.dailyDiaryDraft","alpha-draft"));
 await p.evaluate(()=>{void mainlineAccounts.switchAccount().catch(()=>{})});
 await p.locator("#profileList .profile-item").filter({hasText:"beta"}).getByText("进入").click();
 await p.getByText("今日待办",{exact:true}).first().waitFor();
 assert.notEqual(await p.evaluate(()=>location.origin),appOrigin);
 assert.equal(await recommendToggle.getAttribute("aria-pressed"),"true");
 assert.equal(await p.getByRole("button",{name:/^科研进度/}).count(),0);
 assert.equal(await p.getByRole("button",{name:"定位待办：查清测试会议怎么投稿",exact:true}).count(),0);
 assert.equal(await p.evaluate(()=>localStorage.getItem("mainline-notebook.todo-column-order")),null);
 assert.equal(await p.evaluate(()=>localStorage.getItem("mainline.dailyDiaryDraft")),null);
 await p.evaluate(()=>{void mainlineAccounts.switchAccount().catch(()=>{})});
 await p.locator("#profileList .profile-item").filter({hasText:"alpha"}).getByText("进入").click();
 await p.getByText("今日待办",{exact:true}).first().waitFor();
 assert.equal(await p.evaluate(()=>location.origin),appOrigin);
 assert.equal(await recommendToggle.getAttribute("aria-pressed"),"false");
 assert.equal(await p.evaluate(()=>localStorage.getItem("mainline.dailyDiaryDraft")),"alpha-draft");
 assert.deepEqual(pageErrors,[]);
 console.log("PASS: native Go window, current web entry aliases, recommendations, columns, 5 navigation entries, account switching and persistent isolated drafts");
 }finally{if(browser)await browser.close().catch(()=>{});if(proc.exitCode===null)proc.kill();await pause(700);try{fs.rmSync(dir,{recursive:true,force:true})}catch{}}
})().catch(e=>{console.error(e);process.exitCode=1});

