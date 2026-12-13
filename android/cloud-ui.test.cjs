// Run against the built cloud assets, or a disposable Android emulator with the
// inspection build installed. Every auth and note request is routed to the fixture.
const {chromium,_android} = require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const origin=process.env.MAINLINE_TEST_ORIGIN||'https://notebook-fixture.example.tcloudbaseapp.com';
const entry=origin+'/android-notebook/index.html';
const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
const root=process.env.MAINLINE_CLOUD_ASSETS;
const serial=process.env.MAINLINE_QA_EMULATOR;
if(serial&&!/^emulator-\d+$/.test(serial))throw Error('Use a disposable emulator');
const adb=(...args)=>execFileSync(path.join(process.env.LOCALAPPDATA,'Android/Sdk/platform-tools/adb.exe'),['-s',serial,...args],{windowsHide:true});
const runId=require('node:crypto').randomUUID().slice(0,8);
const ws=u=>'space-'+runId+'-'+u;
const caps={wechat:true,email:true,mobileWechat:true};
const fixture=(u,method='wechat')=>({status:'authenticated',userId:'fixture-'+u,workspaceId:ws(u),csrfToken:'fixture-csrf-'+u,capabilities:caps,authMethod:method,mobileAttempt,expiresAt:new Date(Date.now()+86400000).toISOString()});
const catalogA=[{id:'todo-column-from-desktop',name:'桌面分栏',color:'#5267c5',updatedAt:new Date().toISOString()}];
const docs={A:[],B:[]},counts={},writes=[],received=new Map(),requests=[];
let user=null,method,online=true,qr=false,confirmed=false,bound=false,injectLostAck=false,bytes=0;
let miniVerified=false;
let savedOrder;
let nativeTicket, nativeOwner, mobileAttempt, loseNativeReply=false;
function add(u,title) {
  const n=docs[u].length+1;
  docs[u].push({id:u+'-'+n,version:n,workspaceId:ws(u),date:today,title,status:'planned',entryKind:'today_todo',updatedAt:new Date().toISOString()});
}
add('A','电脑端样本 A');add('B','电脑端样本 B');
async function route(r) {
  const url=new URL(r.request().url());
  if(url.origin!==origin)return r.abort();
  if(url.pathname.startsWith('/android-notebook/')) {
    if(serial)return r.continue();
    const f=path.resolve(root,url.pathname.slice('/android-notebook/'.length));
    if(!f.startsWith(path.resolve(root)+path.sep)||!fs.existsSync(f))return r.abort();
    return r.fulfill({path:f,contentType:({'.html':'text/html','.css':'text/css','.js':'application/javascript','.png':'image/png'})[path.extname(f)]});
  }
  if(!url.pathname.startsWith('/mainline-test/api/')&&url.pathname!=='/android-wechat-code')return r.abort();
  if(!online)return r.abort('internetdisconnected');
  const p=url.pathname==='/android-wechat-code'?'auth/official-code':url.pathname.split('/api/')[1], input=r.request().postDataJSON()||{};
  const action=input.action||p, csrf=r.request().headers()['x-csrf-token'];
  counts[action]=(counts[action]||0)+1;requests.push({user,action});
  async function json(v,status=200){const s=JSON.stringify(v);bytes+=Buffer.byteLength(s)+Buffer.byteLength(r.request().postData()||'');return r.fulfill({status,contentType:'application/json',body:s});}
  if(p==='desktop-login'){
    assert.equal(input.payload.expectedUser,fixture(user).userId);
    assert.equal(input.payload.expectedWorkspace,ws(user));
    assert.equal(input.payload.sessionId,'a'.repeat(64));
    return json(input.action==='preview'?{deviceName:'测试电脑',expiresAt:Date.now()+300000}:{approved:true});
  }
  if(p==='auth/session')return json(user?fixture(user,method):{status:'anonymous',capabilities:caps});
  if(p==='auth/wechat/mobile/start') {
    if ((input.intent==='bind')!==Boolean(user)) return json({error:'SESSION_INVALID'},401);
    nativeTicket={intent:input.intent,owner:user,state:require('node:crypto').randomBytes(24).toString('hex')};
    return json({appId:'wx1111111111111111',state:nativeTicket.state,expiresAt:new Date(Date.now()+600000).toISOString(),csrfToken:user?fixture(user).csrfToken:'native-pending'});
  }
  if(p==='auth/wechat/mobile/finish') {
    if (!nativeTicket || nativeTicket.state!==input.state || nativeTicket.intent!==input.intent || nativeTicket.owner!==user || input.code!=='fixture-code')
      return json({error:'WX_MOBILE_STATE_INVALID'},403);
    if (input.intent==='bind') {
      assert.equal(csrf,fixture(user).csrfToken);nativeOwner=user;
      return json({status:'bound',userId:'fixture-'+user,workspaceId:ws(user),csrfToken:csrf});
    }
    assert.equal(csrf,'native-pending');
    nativeTicket=null;
    if (!nativeOwner) return json({error:'WX_MOBILE_LINK_REQUIRED'},409);
    user=nativeOwner;method='wechat';
    mobileAttempt=require('node:crypto').createHash('sha256').update(input.state).digest('hex');
    if(loseNativeReply){loseNativeReply=false;return r.abort('connectionreset');}
    return json(fixture(user,method));
  }
  if(p==='auth/official-code'){
    if(!miniVerified)return json({error:'WX_CODE_PERMISSION',reason:'MINI_PROGRAM_NOT_VERIFIED'},503);
    qr=true;return json({status:'waiting',csrfToken:'pending',loginMode:'wechat_scan',qrDataUrl:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="white"/></svg>'),expiresAt:new Date(Date.now()+60000).toISOString(),retryAfterMs:75});
  }
  if(p==='auth/qr'){qr=true;return json({status:'waiting',csrfToken:'pending',loginMode:'mini_program_scanner',loginUrl:'https://mainline-notebook.local/desktop-login?scene=qr_login_'+'a'.repeat(22),expiresAt:new Date(Date.now()+60000).toISOString(),retryAfterMs:75});}
  if(p==='auth/qr/poll'&&qr&&!confirmed)return json({status:'waiting',retryAfterMs:3000});
  if(p==='auth/qr/poll'&&qr){user='A';method='wechat';qr=false;return json(fixture(user,method));}
  if(p==='auth/email/start')return json(user?fixture(user,method):{status:'anonymous',csrfToken:'pending',capabilities:caps});
  if(p==='auth/email/password'){
    if(input.password!=='fixture-password'||!['b@example.test','a@example.test'].includes(input.email)||(input.email.startsWith('a')&&!bound))return json({error:'EMAIL_LOGIN_FAILED'},401);
    user=input.email.startsWith('a')?'A':'B';method='email';return json(fixture(user,method));
  }
  if(p==='auth/email/captcha')return json({captchaId:'picture',image:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="90" height="24"><text y="18">TEST</text></svg>')});
  if(p==='auth/email/code'&&user==='A'&&input.purpose==='bind'&&input.captchaAnswer==='TEST'&&input.email==='a@example.test')return json({challengeId:'test-challenge',retryAfterMs:60000});
  if(p==='auth/email/verify'&&user==='A'&&input.code==='123456'&&input.challengeId==='test-challenge'){bound=true;return json(fixture(user,method));}
  if(p==='auth/logout'){if(user&&csrf!==fixture(user).csrfToken)return json({error:'REQUEST_TOKEN_REJECTED'},403);user=null;mobileAttempt=null;nativeTicket=null;return json({status:'anonymous',capabilities:caps});}
  if(p!=='action'||!user||csrf!==fixture(user).csrfToken)return json({error:'SESSION_INVALID'},401);
  const payload=input.payload, rows=docs[user], owner=ws(user);
  if(action==='todayTodo.reorderColumns'){
    assert.equal(payload.expectedUser, 'fixture-'+user);
    assert.equal(payload.expectedWorkspace, owner);
    assert.equal(user,'A');
    savedOrder={userId:payload.expectedUser,workspaceId:owner,version:(savedOrder?.version||0)+1,columns:payload.columns};
    return json({data:{columnOrder:savedOrder}});
  }
  if(action==='sync.snapshot')return json({data:{streamProtocol:2,syncWorkspaceId:owner,sequence:rows.length,date:today,...(user==='A'?{todoColumns:catalogA,...(savedOrder?{columnOrder:savedOrder}:{})}:{})}});
  if(action==='sync.historyPage'||action==='sync.changes'){
    const head=action==='sync.historyPage';
    return json({data:{records:(head?rows:rows.slice(payload.after||0)).map(document=>({collection:'daily_tasks',document})),nextCursor:{workspaceId:owner,[head?'changeAfter':'through']:rows.length},hasMore:false}});
  }
  if(action==='todayTodo.saveColumn'&&user==='A'){
    assert.match(payload.columnId,/^todo-column-/);
    catalogA.push({id:payload.columnId,name:payload.name,color:payload.color,updatedAt:new Date().toISOString()});
    return json({data:{columns:catalogA}});
  }
  if(action==='todayTodo.assignColumn'&&user==='A'){
    const task=rows.findLast(row=>row.id===payload.todoId);
    assert.equal(task.version,payload.baseVersion);
    const next={...task,version:task.version+1,todoColumn:payload.todoColumn,columnAssignedAt:new Date().toISOString()};
    rows.push(next);
    return json({data:next});
  }
  if(action==='todayTodo.add'){
    const key=user+':'+input.requestId;
    if(!received.has(key)){add(user,payload.content);received.set(key,{created:[rows.at(-1)]});writes.push({user,text:payload.content});}
    if(injectLostAck&&user==='A'){injectLostAck=false;return r.abort('connectionreset');}
    return json({data:received.get(key)});
  }
  return json({error:'INVALID_ACTION'},400);
}
async function main(){
  let browser,device,context,page;
  try{
    if(serial){device=(await _android.devices()).find(d=>d.serial()===serial);page=await(await device.webView({pkg:process.env.MAINLINE_QA_PACKAGE||'cn.mainlinenotes.preview'})).page();context=page.context();}
    else {browser=await chromium.launch({headless:true});context=await browser.newContext({viewport:{width:393,height:800},isMobile:true,hasTouch:true});page=await context.newPage();}
    if(!serial) await page.addInitScript(()=>{
      window.addEventListener('load',()=>{
        const channel=new MessageChannel();
        channel.port1.onmessage=event=>{
          const data=JSON.parse(event.data);
          if(data.op==='start') window.fixtureNativeState=data.state;
          if(data.op==='clear' && window.fixtureNativeState===data.state) window.fixtureNativeState='';
        };
        window.fixtureWechatReturn=(result,override)=>channel.port1.postMessage(JSON.stringify({
          state:override || window.fixtureNativeState,result,code:result==='ok'?'fixture-code':''
        }));
        window.postMessage('mainline.wechat.mobile',location.origin,[channel.port2]);
      },{once:true});
    });
    page.setDefaultTimeout(15000);
    const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
    const btn=label=>page.getByRole('button',{name:label,exact:true});
    await context.route('**/*',route);
    caps.mobileWechat=false;
    await page.goto(entry,{waitUntil:'domcontentloaded'});
    await btn('邮箱登录 / 注册').waitFor();assert.equal(await btn('微信一键登录').count(),0);
    caps.mobileWechat=true;await page.reload({waitUntil:'domcontentloaded'});
    const row=title=>page.locator('article.todo').filter({has:page.getByRole('heading',{name:title,exact:true})});
    const pending=()=>page.locator('.pending');
    const idle=async()=>{await page.waitForFunction(()=>!document.querySelector('.header-actions button')?.disabled && !!document.querySelector('.web-shell'));};
    async function air(off){
      online=!off;
      if(serial){
        adb('shell','cmd','connectivity','airplane-mode',off?'enable':'disable');
        adb('shell','svc','wifi',off?'disable':'enable');
      }else await context.setOffline(off);
      await page.waitForFunction(v=>navigator.onLine===v,!off,{timeout:60000,polling:250});
    }
    async function loginEmail(address){await btn('邮箱登录 / 注册').click();await page.getByLabel('邮箱',{exact:true}).fill(address);await page.getByLabel('密码',{exact:true}).fill('fixture-password');await btn('登录').click();await idle();}
    async function logout(){await btn('设置与连接').click();await btn('退出 / 切换账号').click();await btn('微信一键登录').waitFor();}
    async function addNote(title){
      const input=page.getByRole('textbox',{name:/添加今日待办|记录内容/});
      await input.fill(title);
      await input.press('Enter');
      assert.equal(await input.inputValue(),title+'\n');
      await input.press('Backspace');
      await input.press('Control+Enter');
    }
    async function officialQr(){const button=btn('微信扫一扫');if(!await button.isVisible()) await page.getByText('其他登录方式',{exact:true}).click();await button.click();}
    async function nativeStart(label) {await btn(label).click();await page.waitForFunction(()=>Boolean(window.fixtureNativeState));}
    async function nativeReturn(result){await page.evaluate(value=>window.fixtureWechatReturn(value),result);}
    if(serial){
      await btn('微信一键登录').click();
      await page.getByRole('alert').filter({hasText:'手机上未检测到微信'}).waitFor();
      console.log('PASS installed APK called Android WeChat SDK and detected missing WeChat');
    }else{
      await nativeStart('微信一键登录');await nativeReturn('WX_MOBILE_CANCELLED');
      await page.getByRole('alert').filter({hasText:'已取消微信授权'}).waitFor();
      assert.equal(counts['auth/wechat/mobile/finish']||0,0);
      await nativeStart('微信一键登录');await nativeReturn('ok');
      await page.getByRole('alert').filter({hasText:'这个微信尚未关联已有笔记'}).waitFor();
      if(process.env.MAINLINE_QA_LINK_RECOVERY){
        await btn('用原小程序找回笔记').click();
        await page.getByRole('heading',{name:'验证原来的笔记账号'}).waitFor();
        assert.equal(counts['auth/qr'],1);confirmed=true;
        await row('电脑端样本 A').waitFor();await idle();
        await nativeStart('确认是我的笔记，绑定微信');await nativeReturn('ok');
        await page.getByText('微信已绑定到当前笔记账号。').waitFor();
        assert.equal(nativeOwner,'A');
        await btn('退出 / 切换账号').click();
        await nativeStart('微信一键登录');await nativeReturn('ok');
        await row('电脑端样本 A').waitFor();assert.equal(counts['auth/qr'],1);
        console.log('PASS unlinked WeChat -> verify old workspace -> confirm binding -> subsequent WeChat login opens A without QR');
        return;
      }
    }
    assert.equal(counts['auth/official-code']||0,0);
    await officialQr();
    await page.getByRole('alert').filter({hasText:'小程序完成主体认证后'}).waitFor();
    assert.equal(await page.getByAltText('主线笔记微信登录二维码').count(),0);
    assert.equal(counts['auth/qr/poll']||0,0);
    await btn('邮箱登录 / 注册').click();await page.getByLabel('邮箱',{exact:true}).waitFor();
    assert.equal(await page.getByText(/小程序完成主体认证后/).count(),0);
    await btn('返回登录方式').click();miniVerified=true;
    await officialQr();
    await page.getByAltText('主线笔记微信登录二维码').waitFor();
    await air(true);confirmed=true;await air(false);
    await row('电脑端样本 A').waitFor();await idle();
    assert.equal(counts['auth/official-code'],2);
    console.log('PASS reconnect resumed confirmation of the same QR challenge');
    const noteButton=row('电脑端样本 A').getByRole('button',{name:/^笔记/});
    await noteButton.click();await row('电脑端样本 A').getByLabel('待办笔记').waitFor();await noteButton.click();
    assert.equal(await noteButton.getAttribute('aria-expanded'),'false');
    await row('电脑端样本 A').getByRole('button',{name:/^更多操作/}).click();
    await page.getByLabel('移动分栏：电脑端样本 A').selectOption('todo-column-from-desktop');
    await page.waitForFunction(()=>document.querySelector('.todo-column-picker.has-column'));
    assert.equal(docs.A.at(-1).todoColumn.name,'桌面分栏');
    await page.getByRole('button',{name:/新建分栏/}).click();
    await page.getByLabel('分栏名称').fill('手机新栏');await btn('保存分栏').click();
    await page.getByRole('button',{name:/手机新栏/}).waitFor();await idle();
    assert.equal(catalogA.at(-1).name,'手机新栏');
    await page.getByRole('button',{name:/^全部/}).click();
    console.log('PASS existing remote column and phone-created column used the current workspace');
    const freshTodo = '把实验日志备份到移动硬盘';
    const beforeRecommend = {...counts};
    add('A',freshTodo);
    const recommendations = page.getByRole('region',{name:'推荐先做'});
    await btn('刷新推荐').click();
    await recommendations.getByRole('button',{name:'定位待办：'+freshTodo}).waitFor();
    await idle();
    assert.equal(counts['sync.historyPage'],beforeRecommend['sync.historyPage']);
    assert.equal(counts['sync.changes']-beforeRecommend['sync.changes'],1);
    assert.equal(counts['sync.snapshot']-beforeRecommend['sync.snapshot'],1);
    console.log('PASS recommendation refresh included a newly added desktop task using one incremental page');
    await btn('设置与连接').click();
    if(!serial){
      const qr=require('../runtime/node_modules/qrcode');
      const data=await qr.toDataURL('mainlinenotes://desktop-login/'+'a'.repeat(64),{width:400});
      await page.evaluate(async url=>{
        const image=new Image();image.src=url;await image.decode();
        navigator.mediaDevices.getUserMedia=async()=>{
          const canvas=document.createElement('canvas');canvas.width=canvas.height=400;
          const stream=canvas.captureStream(12);
          canvas.getContext('2d').drawImage(image,0,0);
          return stream;
        };
      },data);
      await btn('扫码登录电脑').click();await btn('确认电脑登录').waitFor();
      assert.equal(counts.approve||0,0);await btn('取消').click();
      await btn('扫码登录电脑').click();await btn('确认电脑登录').click();
      await page.getByText('已确认，请回电脑查看。').waitFor();
      assert.equal(counts.approve,1);
      console.log('PASS decoded camera frame and required separate approval for current workspace');
    }
    await btn('绑定邮箱').click();
    await page.getByLabel('邮箱',{exact:true}).fill('a@example.test');await btn('获取图形验证码').click();await page.getByLabel('图形验证码',{exact:true}).fill('TEST');
    await btn('发送邮箱验证码').click();await page.getByLabel('邮箱验证码',{exact:true}).fill('123456');await btn('验证并绑定当前空间').click();
    await row('电脑端样本 A').waitFor();await idle();assert.ok(bound);console.log('PASS WeChat + verified email bind kept the desktop workspace');
    await air(true);
    await page.getByRole('button',{name:/手机新栏/}).press('Shift+ArrowLeft');
    await page.getByText('分栏顺序已存本机，等待账号同步').waitFor();
    assert.equal(savedOrder,undefined);
    await addNote('离线只属于 A');await pending().waitFor();assert.equal(writes.length,0);
    await page.locator('.phone-save-notice').filter({hasText:'已存到本机，联网后上传'}).waitFor();
    await page.reload({waitUntil:'domcontentloaded'});await row('电脑端样本 A').waitFor();await pending().waitFor();
    await logout();assert.equal(await row('电脑端样本 A').count(),0);await air(false);
    await page.waitForFunction(()=>!localStorage.getItem('android-notebook.signed-out.v1'));
    await loginEmail('b@example.test');await row('电脑端样本 B').waitFor();assert.equal(await page.getByRole('button',{name:/手机新栏/}).count(),0);assert.equal(await row('电脑端样本 A').count(),0);assert.equal(await pending().count(),0);
    await addNote('在线只属于 B');await row('在线只属于 B').waitFor();await idle();
    assert.equal(await page.locator('.phone-save-notice').innerText(),'已加入 1 项待办');
    assert.equal(savedOrder,undefined);assert.deepEqual(writes,[{user:'B',text:'在线只属于 B'}]);console.log('PASS offline restart, offline logout, reconnect as B: A queue and draft stayed in A');
    await logout();injectLostAck=true;await loginEmail('a@example.test');await pending().waitFor();await btn('同步刷新').click();await row('离线只属于 A').waitFor();await idle();
    assert.equal(await pending().count(),0);assert.equal(await row('在线只属于 B').count(),0);
    assert.deepEqual(writes,[{user:'B',text:'在线只属于 B'},{user:'A',text:'离线只属于 A'}]);
    assert.equal(docs.A.filter(x=>x.title==='离线只属于 A').length,1);
    await btn('同步刷新').click();await idle();
    assert.equal(await page.locator('.phone-save-notice').innerText(),'已同步，没有新变化');
    add('A','另一台设备新加的待办');
    await btn('同步刷新').click();await row('另一台设备新加的待办').waitFor();await idle();
    assert.equal(await page.locator('.phone-save-notice').innerText(),'新增 1 项待办');
    assert.equal(savedOrder?.columns[0]?.name,'手机新栏');
    assert.equal(savedOrder.version,1);
    console.log('PASS offline column order was uploaded once, only to A');
    add('A','电脑端后续增量');await air(true);await air(false);await row('电脑端后续增量').waitFor();await idle();
    console.log('PASS bound email restored A; lost acknowledgement retried once without duplicating; desktop changes arrived after reconnect');
    if(!serial){
      await btn('设置与连接').click();await nativeStart('绑定此微信');await nativeReturn('ok');
      await page.getByRole('status').filter({hasText:'微信已绑定到当前笔记账号'}).waitFor();
      assert.equal(nativeOwner,'A');await logout();
      const qrCount=counts['auth/official-code'], pollCount=counts['auth/qr/poll'];
      await nativeStart('微信一键登录');
      const oldState=await page.evaluate(()=>window.fixtureNativeState);
      await btn('邮箱登录 / 注册').click();
      await page.getByLabel('邮箱',{exact:true}).fill('b@example.test');await page.getByLabel('密码',{exact:true}).fill('fixture-password');
      await btn('登录').click();await row('电脑端样本 B').waitFor();
      const attempts=counts['auth/wechat/mobile/finish'];
      await page.evaluate(state=>window.fixtureWechatReturn('ok',state),oldState);await idle();
      assert.equal(counts['auth/wechat/mobile/finish'],attempts);
      assert.equal(await row('电脑端样本 A').count(),0);
      await logout();await nativeStart('微信一键登录');
      await air(true);await nativeReturn('ok');
      await page.getByRole('status').filter({hasText:'微信已授权，联网后继续'}).waitFor();
      assert.equal(counts['auth/wechat/mobile/finish'],attempts);
      loseNativeReply=true;await air(false);
      const retry=btn('重试授权结果');
      await retry.waitFor();await retry.click();
      await row('电脑端样本 A').waitFor();await idle();
      assert.equal(await row('电脑端样本 B').count(),0);
      assert.equal(counts['auth/wechat/mobile/finish'],attempts+1);
      assert.equal(counts['auth/official-code'],qrCount);assert.equal(counts['auth/qr/poll'],pollCount);
      console.log('PASS native callback fixture: email binding, stale A callback during B, offline grant and lost login acknowledgement, no QR requests');
    }
    const old=requests.length, beforeBytes=bytes;await new Promise(r=>setTimeout(r,Number(process.env.MAINLINE_IDLE_MS||15000)));
    assert.equal(requests.length,old);assert.equal(bytes,beforeBytes);assert.deepEqual(errors,[]);
    console.log(JSON.stringify({idleRequests:requests.length-old,idleBodyBytes:bytes-beforeBytes,fixtureCalls:counts,bodyBytes:bytes,android:!!serial}));
  }finally{if(serial){adb('shell','cmd','connectivity','airplane-mode','disable');adb('shell','svc','wifi','enable');}await device?.close();await browser?.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
