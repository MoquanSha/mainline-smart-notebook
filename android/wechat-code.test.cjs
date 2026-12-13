const test=require('node:test'),assert=require('node:assert/strict');
const {createService}=require('./cloudfunctions/androidWechatCode');
const origin='https://notebook-fixture.example.tcloudbaseapp.com', path='/android-wechat-code';
const hdr={origin,'x-mainline-client':'web','content-type':'application/json'};
const token='t'.repeat(43),cookie='__Host-mainline-web='+token+'; Path=/; Secure; HttpOnly; SameSite=Lax';
function fixture(mode='ok',now=Date.now){
  const calls=[];
  const fetcher=async(url,opts)=>{
    calls.push({url,input:JSON.parse(opts.body)});
    if(url.startsWith(origin))return Response.json({status:'waiting',csrfToken:token,loginMode:'mini_program_scanner',
      loginUrl:'https://mainline-notebook.local/desktop-login?scene=qr_login_'+'a'.repeat(22),expiresAt:new Date(now()+600000).toISOString()},{headers:{'set-cookie':cookie}});
    if(url.includes('stable_token'))return Response.json({access_token:'opaque-token',expires_in:7200});
    if(mode==='denied')return Response.json({errcode:40164,errmsg:'provider diagnostic'});
    if(mode==='unverified')return Response.json({errcode:85412,errmsg:'personal entity not verified'});
    return new Response(Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(80)]),{headers:{'content-type':'image/png'}});
  };
  return {calls,allowCodes(){mode='ok';},run:createService({fetcher,now,env:{MAINLINE_WEB_ORIGIN:origin,MAINLINE_MINI_APP_ID:'wx1234567890abcdef',MAINLINE_MINI_APP_SECRET:'fixture-only'}})};
}
test('official code uses only a server-issued scene; authenticating cookie stays HttpOnly; repeated starts share token',async()=>{
 const {calls,run}=fixture();for(let i=0;i<2;i++){const r=await run('POST',path,hdr,'{}');assert.equal(r.status,200);assert.equal(r.body.loginMode,'wechat_scan');assert.match(r.body.qrDataUrl,/^data:image\/png/);assert.equal(r.headers['set-cookie'],cookie);assert.equal(r.body.loginUrl,undefined);}
 assert.equal(calls.filter(x=>x.url.includes('stable_token')).length,1);
 const data=calls.find(x=>x.url.includes('getwxacodeunlimit')).input;
 assert.equal(data.page,'pages/onboarding/index');assert.equal(data.env_version,'trial');assert.match(data.scene,/^qr_login_[0-9a-f]{22}$/);
});
test('no arbitrary scene, foreign origin, credential leakage or fake QR on provider rejection',async()=>{
 const {calls,run}=fixture('denied');
 assert.equal((await run('POST',path,hdr,'{"scene":"other"}')).status,400);assert.equal((await run('POST',path,{...hdr,origin:'https://example.invalid'},'{}')).status,403);assert.equal(calls.length,0);
 const err=await run('POST',path,hdr,'{}');assert.deepEqual(err.body,{error:'WX_IP_NOT_ALLOWED'});assert.equal(err.headers['set-cookie'],undefined);
 assert.equal(err.headers['x-mainline-stage'],'wechat_image');
 assert.equal(err.headers['x-mainline-wechat-error'],'40164');
 const noKey=createService({env:{MAINLINE_WEB_ORIGIN:origin},fetcher:()=>assert.fail()});assert.equal((await noKey('POST',path,hdr,'{}')).body.error,'WX_CODE_NOT_CONFIGURED');
});
test('token errors report only the stage and numeric WeChat code',async()=>{
 const notices=[];
 const handle=createService({env:{MAINLINE_WEB_ORIGIN:origin,MAINLINE_MINI_APP_ID:'wx1234567890abcdef',MAINLINE_MINI_APP_SECRET:'test-only'},report:value=>notices.push(value),
   fetcher:async(url)=>url.startsWith(origin)
     ? Response.json({status:'waiting',csrfToken:token,loginMode:'mini_program_scanner',loginUrl:'https://mainline-notebook.local/desktop-login?scene=qr_login_'+'a'.repeat(22),expiresAt:new Date(Date.now()+60000).toISOString()},{headers:{'set-cookie':cookie}})
     : Response.json({errcode:40013,errmsg:'message must stay private'})});
 const result=await handle('POST',path,hdr,'{}');
 assert.equal(result.body.error,'WX_APP_CREDENTIALS_INVALID');
 assert.deepEqual(notices,[{stage:'wechat_token',wechatCode:40013}]);
 assert.equal(result.headers['x-mainline-wechat-error'],'40013');
});
test('unverified app returns no session, skips repeated upstream work, and can recover after certification',async()=>{
  let time=Date.now();
  const {calls,run,allowCodes}=fixture('unverified',()=>time);
  const first=await run('POST',path,hdr,'{}');
  assert.equal(first.status,503);
  assert.deepEqual(first.body,{error:'WX_CODE_PERMISSION',reason:'MINI_PROGRAM_NOT_VERIFIED'});
  assert.equal(first.headers['x-mainline-wechat-error'],'85412');
  assert.equal(first.headers['set-cookie'],undefined);
  assert.equal(calls.length,3);
  allowCodes();
  time+=59000;
  const second=await run('POST',path,{...hdr,cookie:'__Host-mainline-web='+'b'.repeat(43)},'{}');
  assert.deepEqual(second,first);
  assert.equal(calls.length,3);
  assert.equal((await run('POST',path,{...hdr,origin:'https://example.invalid'},'{}')).status,403);
  time+=1000;
  const recovered=await run('POST',path,hdr,'{}');
  assert.equal(recovered.body.loginMode,'wechat_scan');
  assert.equal(recovered.headers['set-cookie'],cookie);
  assert.equal(calls.length,5);
});
