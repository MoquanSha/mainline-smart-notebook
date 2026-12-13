'use strict';
const http = require('node:http');
const {isIP} = require('node:net');

const defaultOrigin = process.env.MAINLINE_WEB_ORIGIN || 'https://YOUR_CLOUDBASE_DOMAIN';
const defaultAppId = process.env.MAINLINE_MINI_APP_ID || 'wx0000000000000000';
const page = 'pages/onboarding/index';
const path = '/android-wechat-code';
const fail = (code,status = 503) => Object.assign(new Error(code),{code,status});
const noCache = {'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'};
const reply = (status,body,cookie) => ({status,body,headers:{...noCache,...(cookie?{'set-cookie':cookie}:{})}});

async function atStage(stage, run) {
  try { return await run(); }
  catch (error) { error.stage ||= stage; throw error; }
}

function createService({fetcher=fetch,env=process.env,now=Date.now,report=()=>{}}={}) {
  const origin = (env.MAINLINE_WEB_ORIGIN || defaultOrigin).replace(/\/+$/, '');
  const appid = env.MAINLINE_MINI_APP_ID || defaultAppId;
  let token,renewal,refreshAt=0;
  let certificationBlock;
  const post = (url,data,headers={}) => fetcher(url,{method:'POST',headers:{'content-type':'application/json',...headers},
    body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(12000)});
  function classifyWechatFailure(code) {
    if(code===40164)return fail('WX_IP_NOT_ALLOWED');
    if([40001,40013,40125].includes(code))return fail('WX_APP_CREDENTIALS_INVALID');
    if([48001,61007,85412].includes(code))return fail('WX_CODE_PERMISSION');
    if(code===41030)return fail('WX_CONFIRMATION_PAGE_UNAVAILABLE');
    if([45009,45011].includes(code))return fail('WX_RATE_LIMITED',429);
    return fail('WX_CODE_UNAVAILABLE');
  }
  function wechatFailure(data) {
    const code=Number(data?.errcode);
    const failure=classifyWechatFailure(code);
    if (data?.errcode != null && Number.isSafeInteger(code)) failure.wechatCode=code;
    if (code===40164) {
      const reported=/\binvalid ip\s*[:=]?\s*([\d.]+)/i.exec(String(data.errmsg||''))?.[1];
      if (reported && isIP(reported)===4) failure.egressIp=reported;
    }
    return failure;
  }
  async function accessToken() {
    if(token && now()<refreshAt)return token;
    if(!renewal)renewal=atStage('wechat_token',async()=>{
      const res=await post('https://api.weixin.qq.com/cgi-bin/stable_token',{grant_type:'client_credential',appid,
        secret:env.MAINLINE_MINI_APP_SECRET,force_refresh:false});
      const data=await res.json();
      if(!res.ok||!data.access_token||data.errcode)throw wechatFailure(data);
      token=data.access_token;
      refreshAt=now()+Math.max(1,Math.min(7200,Number(data.expires_in)||300)-120)*1000;
      return token;
    }).finally(()=>{renewal=null;});
    return renewal;
  }
  async function officialImage(scene) {
    for(let attempt=0;attempt<2;attempt++){
      const t=await accessToken(), version=env.MAINLINE_MINI_VERSION||'trial';
      if(!['trial','release'].includes(version))throw fail('WX_VERSION_INVALID');
      const res=await post('https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token='+encodeURIComponent(t),
        {page,scene,env_version:version,check_path:version==='release',width:430});
      const bytes=Buffer.from(await res.arrayBuffer());
      const png=bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
      const jpg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
      if(res.ok&&(png||jpg)&&bytes.length>=64&&bytes.length<400000)return 'data:image/'+(png?'png':'jpeg')+';base64,'+bytes.toString('base64');
      let data={};try{data=JSON.parse(bytes.toString());}catch{}
      if(!attempt&&[40001,40014,42001].includes(Number(data.errcode))){if(token===t){token=null;refreshAt=0;}continue;}
      throw wechatFailure(data);
    }
    throw fail('WX_CODE_UNAVAILABLE');
  }
  return async function handle(method,url,headers,raw='') {
    if(method==='GET' && (url===path+'/health'||url==='/health'))return reply(200,{service:'androidWechatCode',configured:Boolean(env.MAINLINE_MINI_APP_SECRET),version:env.MAINLINE_MINI_VERSION||'trial'});
    if(method!=='POST'||!['/',path,path+'/'].includes(url))return reply(404,{error:'NOT_FOUND'});
    if(headers.origin!==origin||headers['x-mainline-client']!=='web'||!(headers['content-type']||'').startsWith('application/json'))return reply(403,{error:'REQUEST_ORIGIN_REJECTED'});
    try{
      const body=JSON.parse(raw);if(body===null||Array.isArray(body)||typeof body!=='object'||Object.keys(body).length)return reply(400,{error:'INVALID_REQUEST'});
    }catch{return reply(400,{error:'INVALID_REQUEST'});}
    if(!env.MAINLINE_MINI_APP_SECRET)return reply(503,{error:'WX_CODE_NOT_CONFIGURED'});
    if(certificationBlock && now()<certificationBlock.until)return certificationBlock.response;
    let issuedCookie;
    try {
      // The existing notebook service issues the pending login and binds it to
      // an HttpOnly session. Neither the client nor this service chooses its owner.
      const input={origin,'x-mainline-client':'web'};
      const cookie=(headers.cookie||'').split(';').map(x=>x.trim()).find(x=>/^__Host-mainline-web=[\w-]{43}$/.test(x));
      if(cookie)input.cookie=cookie;
      if(/^[\w-]{43}$/.test(headers['x-csrf-token']||''))input['x-csrf-token']=headers['x-csrf-token'];
      const res=await post(origin+'/mainline-test/api/auth/qr',{},input);
      const data=await res.json();
      if(!res.ok)return reply(res.status,{error:['LOGIN_RATE_LIMITED','REQUEST_TOKEN_REJECTED','SESSION_INVALID'].includes(data.error)?data.error:'LOGIN_SERVICE_UNAVAILABLE'});
      const set=res.headers.get('set-cookie')||'';
      if(!/^__Host-mainline-web=[\w-]{43};/i.test(set)||!/(?:^|;)\s*HttpOnly(?:;|$)/i.test(set)||!/(?:^|;)\s*Secure(?:;|$)/i.test(set))throw fail('LOGIN_SERVICE_INVALID_RESPONSE');
      issuedCookie=set;
      const expiresAt=Date.parse(data.expiresAt);
      if(data.status!=='waiting'||!data.csrfToken||!Number.isFinite(expiresAt)||expiresAt<=now())throw fail('LOGIN_SERVICE_INVALID_RESPONSE');
      const common={status:'waiting',csrfToken:data.csrfToken,expiresAt:data.expiresAt,retryAfterMs:data.retryAfterMs||5000};
      const link=new URL(data.loginUrl);
      if(data.loginMode==='open_platform'&&link.origin==='https://open.weixin.qq.com'&&link.pathname==='/connect/qrconnect'){
        return reply(200,{...common,loginMode:'open_platform',loginUrl:link.href},issuedCookie);
      }
      const scene=link.searchParams.get('scene');
      if(data.loginMode!=='mini_program_scanner'||link.origin!=='https://mainline-notebook.local'||link.pathname!=='/desktop-login'||!/^qr_login_[a-f0-9]{22}$/.test(scene||''))throw fail('LOGIN_SERVICE_INVALID_RESPONSE');
      const qrDataUrl=await atStage('wechat_image',()=>officialImage(scene));
      return reply(200,{...common,loginMode:'wechat_scan',qrDataUrl},issuedCookie);
    }catch(e){
      // Never log provider messages, request URLs, headers or credentials.
      const stage=e.stage||'notebook_issue';
      const diagnostic={stage};
      if (Number.isSafeInteger(e.wechatCode)) diagnostic.wechatCode=e.wechatCode;
      const cause=e.cause?.code||e.name;
      if (['ENOTFOUND','EAI_AGAIN','ECONNRESET','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','TimeoutError','SyntaxError','TypeError'].includes(cause)) diagnostic.cause=cause;
      if (e.egressIp) diagnostic.egressIp=e.egressIp;
      report(diagnostic);
      const result=reply(e.status||503,{error:e.status?e.code:'WX_CODE_UNAVAILABLE'});
      result.headers['x-mainline-stage']=stage;
      if (diagnostic.wechatCode!==undefined) result.headers['x-mainline-wechat-error']=String(diagnostic.wechatCode);
      if (stage==='wechat_image' && e.wechatCode===85412) {
        result.body.reason='MINI_PROGRAM_NOT_VERIFIED';
        // Certification applies to this app. Cache only this cookie-free failure,
        // so a second tap does not create another pending notebook login.
        certificationBlock={until:now()+60000,response:result};
      }
      return result;
    }
  };
}
module.exports={createService};
if(require.main===module){
  const handle=createService({report:detail=>console.warn(JSON.stringify({event:'wechat_code_failed',...detail}))});
  http.createServer(async(req,res)=>{
    try{
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>1024){res.writeHead(413,noCache);return res.end('{"error":"INVALID_REQUEST"}');}chunks.push(chunk);}
      const result=await handle(req.method,new URL(req.url,'http://local').pathname,req.headers,Buffer.concat(chunks).toString());
      res.writeHead(result.status,result.headers);res.end(JSON.stringify(result.body));
    }catch{res.writeHead(503,noCache);res.end('{"error":"WX_CODE_UNAVAILABLE"}');}
  }).listen(9000,'0.0.0.0');
}
