// Exercise the packaged Android cloud page against two disposable accounts. All
// browser requests are intercepted and the signed native stream ends in memory.
const assert=require('node:assert/strict'), path=require('node:path'), fs=require('node:fs');
const {createHash}=require('node:crypto');
const {chromium}=require('playwright');
const cloud=process.env.MAINLINE_TEST_ORIGIN||'https://notebook-fixture.example.tcloudbaseapp.com';
const bucket=process.env.MAINLINE_TEST_COS_ORIGIN||'https://6d61-notebook-fixture-1250000000.cos.ap-shanghai.myqcloud.com';
const assets=process.env.MAINLINE_CLOUD_ASSETS, date='2026-11-30';
if (!assets) throw Error('Set MAINLINE_CLOUD_ASSETS to the compiled cloud assets');
const entry=cloud+'/android-notebook/index.html';
const hash=data=>createHash('sha256').update(data).digest('hex');
const files=[{name:'手环_20261129_093000.ogg',mimeType:'application/ogg',buffer:Buffer.alloc(205000,65)},
  {name:'未命名.mp3',mimeType:'audio/mpeg',buffer:Buffer.from('independent recording fixture')}];
const ids=files.map(file=>hash(file.buffer));
const calls={}, inputs=new Map(), organized=new Map();
let account='A', available=false, loseAppend=true, badGrant=false;
const failures=[];
function session(){return {status:'authenticated',userId:account,workspaceId:'space-'+account,csrfToken:'test-'+account,
  expiresAt:new Date(Date.now()+86400000).toISOString(),authMethod:'email',capabilities:{}};}
async function mock(route) {
  const req=route.request(),url=new URL(req.url());
  if(url.origin!==cloud) { failures.push('unexpected external request'); return route.abort(); }
  if(url.pathname.startsWith('/android-notebook/')) {
    const f=path.resolve(assets,url.pathname.slice('/android-notebook/'.length));
    if(!f.startsWith(path.resolve(assets)+path.sep)||!fs.existsSync(f))return route.abort();
    return route.fulfill({path:f,contentType:({'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png'})[path.extname(f)]});
  }
  const json=(v,status=200)=>route.fulfill({json:v,status}),data=value=>json({data:value});
  if(url.pathname.endsWith('/api/auth/session'))return json(session());
  if(!url.pathname.endsWith('/api/action'))return route.abort();
  const {action,payload,requestId}=req.postDataJSON();
  calls[action]=(calls[action]||0)+1;
  if(action==='sync.snapshot')return data({streamProtocol:2,syncWorkspaceId:session().workspaceId,sequence:0,date});
  if(action==='sync.historyPage'||action==='sync.changes')return data({records:[],
    nextCursor:{workspaceId:session().workspaceId,[action==='sync.historyPage'?'changeAfter':'through']:0},hasMore:false});
  if(!action.startsWith('voice.') && !action.startsWith('diary.'))return data({});
  assert.equal(payload.expectedUser,account);
  assert.equal(payload.expectedWorkspace,session().workspaceId);
  assert.equal(req.headers()['x-csrf-token'],session().csrfToken);
  if(action==='voice.status')return data({available,reason:'VOICE_NOT_CONFIGURED'});
  if(action==='voice.prepare')return data({url:(badGrant?bucket.replace('6d61-','other-'):bucket)+'/voice-transient/'+payload.digest+'.'+payload.format,
    headers:{Authorization:'signed-object-test','x-cos-security-token':'temp-test','x-cos-meta-fileid':'test-object'}});
  if(action==='voice.submit')return data({state:'pending'});
  if(action==='voice.query')return data({state:'done',text:'测试原话',utterances:[{offset:1200,text:'测试原话'}]});
  if(action==='voice.cleanup')return data({removed:true});
  if(action==='diary.appendInput') {
    inputs.set(requestId,payload);
    if(loseAppend){loseAppend=false;return route.abort('connectionreset');}
    return data({saved:true});
  }
  if(action==='diary.organizationStep'){organized.set(payload.date,(organized.get(payload.date)||0)+1);return data({organizationPending:false});}
  return json({error:'INVALID_ACTION'},400);
}
async function main(){
  const browser=await chromium.launch({headless:true});
  try {
    const context=await browser.newContext({viewport:{width:375,height:812},isMobile:true,hasTouch:true});
    const page=await context.newPage();
    page.on('pageerror',e=>failures.push(e.message));
    await context.route('**/*',route=>mock(route).catch(e=>{failures.push(e.message);return route.abort();}));
    await page.addInitScript(()=>{
      window.addEventListener('load',()=>{
        window.netForTest=true;
        Object.defineProperty(navigator,'onLine',{get:()=>window.netForTest});
        const pair=new MessageChannel(),sessions=new Map();
        window.nativeUploads=[];
        pair.port1.onmessage=({data})=>{
          const m=JSON.parse(data);
          if(m.op==='abort'){sessions.delete(m.id);return;}
          let job=sessions.get(m.id);
          if(m.op==='start'){job={url:m.url,size:m.size,sequence:0,bytes:[],chunks:0};sessions.set(m.id,job);}
          let ok=!!job && m.sequence===job.sequence++;
          if(ok && m.op==='write'){const part=atob(m.bytes);ok=part.length<=96*1024;job.bytes.push(part);job.chunks++;}
          if(ok && m.op==='finish') {
            const binary=job.bytes.join('');ok=binary.length===job.size;
            window.nativeUploads.push({url:job.url,size:job.size,chunks:job.chunks,encoded:btoa(binary)});
          }
          pair.port1.postMessage(JSON.stringify({id:m.id,sequence:m.sequence,ok}));
        };
        window.postMessage('mainline.voice.upload',location.origin,[pair.port2]);
      });
    });
    const panel=page.locator('.voice-import'), picker=panel.locator('input[type=file]');
    async function open(day=date) {
      await page.getByRole('button',{name:'今日小记',exact:true}).click();
      await page.getByLabel('记录日期').fill(day);
      await panel.locator('summary').first().click();
      await page.waitForFunction(()=>{const x=document.querySelector('.voice-import input[type=file]');return x&&!x.disabled;});
    }
    async function savedState() {
      return page.evaluate(()=>new Promise((resolve,reject)=>{
        const open=indexedDB.open('mainline-web-test-v1');
        open.onerror=()=>reject(open.error);
        open.onsuccess=()=>{
          const db=open.result, tx=db.transaction('accounts'), cursor=tx.objectStore('accounts').openCursor();
          const binary=[],rows=[];
          cursor.onsuccess=()=>{const r=cursor.result;if(!r)return;
            if(String(r.key).includes(':voice-v2:')){
              if(r.value instanceof Blob)binary.push(r.value.size);
              else if(Array.isArray(r.value))rows.push(...r.value.map(c=>({phase:c.phase,hasText:!!(c.result||c.transcript),file:c.file instanceof Blob})));
            }
            r.continue();};
          tx.oncomplete=()=>{db.close();resolve({binary,rows});};
        };
      }));
    }
    const clickRun=()=>panel.getByRole('button',{name:/^(转写并整理|继续处理)$/}).click();
    await page.goto(entry);await open();assert.equal(await page.title(),'主线笔记');
    assert.equal(calls['voice.status']||0,0);
    await page.evaluate(()=>{window.netForTest=false;window.dispatchEvent(new Event('offline'));});
    const chosen=page.waitForEvent('filechooser');await panel.getByText('选择录音',{exact:true}).click();
    const chooser=await chosen;assert.equal(chooser.isMultiple(),true);await chooser.setFiles(files);
    await panel.getByText('已在本机保存 2 段录音').waitFor();
    await clickRun();await panel.getByText(/当前离线/).waitFor();assert.equal(calls['voice.status']||0,0);
    let state=await savedState();
    assert.equal(state.binary.length,2);assert.ok(state.rows.every(c=>!c.file));
    await page.reload();await open();await panel.getByText(files[0].name,{exact:true}).waitFor();
    await clickRun();await panel.getByText(/豆包语音尚未配置/).waitFor();
    assert.equal(calls['voice.prepare']||0,0);
    await page.getByLabel('记录日期').fill('2026-11-28');await panel.locator('summary').first().click();
    await picker.setInputFiles([files[0]]);await panel.getByText(/已在 2026-11-30 的录音列表中/).waitFor();
    account='B';await page.reload();await open();assert.equal(await panel.locator('li').count(),0);
    account='A';await page.reload();await open();await panel.getByText(files[0].name,{exact:true}).waitFor();
    available=true;badGrant=true;await clickRun();await panel.getByText(/私有录音存储尚不可用/).first().waitFor();
    assert.equal(calls['voice.submit']||0,0);assert.deepEqual(await page.evaluate(()=>window.nativeUploads),[]);
    badGrant=false;await clickRun();await panel.getByText(/当前离线/).first().waitFor();
    state=await savedState();assert.equal(state.binary.length,1);assert.equal(state.rows.filter(c=>c.phase==='recognized'&&c.hasText).length,1);
    const transferred=await page.evaluate(()=>window.nativeUploads);
    assert.equal(transferred.length,2);
    for(const job of transferred)assert.ok(job.url.includes(hash(Buffer.from(job.encoded,'base64'))));
    assert.ok(transferred.some(c=>c.chunks===3));
    await page.reload();await open();await clickRun();await panel.getByText('本批转写与整理已完成。').waitFor();
    state=await savedState();assert.deepEqual(state.binary,[]);assert.ok(state.rows.every(c=>c.phase==='done'&&c.hasText));
    assert.equal(calls['voice.submit'],2);assert.equal(calls['voice.query'],2);assert.equal(calls['voice.cleanup'],2);
    assert.equal(inputs.size,2);assert.deepEqual([...organized.values()],[1,1]);
    const byId=id=>[...inputs.values()].find(v=>v.inputId==='voice_'+id);
    assert.equal(byId(ids[0]).date,'2026-11-29');assert.match(byId(ids[0]).content,/09:30:01/);
    assert.equal(byId(ids[1]).date,date);assert.match(byId(ids[1]).content,/时间待确认[\s\S]*\[\+00:00:01\]/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.deepEqual(failures,[]);assert.equal(await page.locator('vite-error-overlay').count(),0);
    if(process.env.MAINLINE_VOICE_SCREENSHOT) await panel.screenshot({path:process.env.MAINLINE_VOICE_SCREENSHOT});
    console.log(JSON.stringify({passed:true,files:2,bytes:transferred.reduce((n,c)=>n+c.size,0),idleVoiceCalls:0,offlineVoiceCalls:0,
      nativeChunks:transferred.reduce((n,c)=>n+c.chunks,0),remainingBinaries:state.binary.length,distinctOriginals:inputs.size,
      submits:calls['voice.submit'],queries:calls['voice.query'],cleanups:calls['voice.cleanup'],organizationCalls:calls['diary.organizationStep']}));
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
