import {createHash, randomBytes} from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const nonce = () => randomBytes(32).toString('hex');
const bad = (message, status = 409) => Object.assign(new Error(message), {status});
function checked(result) {
  if (result?.code) throw new Error('database operation failed');
  return result;
}
export function desktopAppLogin({db, store, sessions, collection, resolvePrincipal, now = Date.now}) {
  return async (request, clientKey) => {
    const respond = (data, status=200) => Response.json(data,{status,headers:{'cache-control':'no-store'}});
    let mobile=false;
    try {
      if (request.method !== 'POST') throw bad('METHOD_NOT_ALLOWED',405);
      const {action,payload={}} = await request.json();
      mobile = action === 'preview' || action === 'approve';
      let principal;
      if (mobile) {
        const account = await sessions.authenticate(request,{write:true});
        principal = await resolvePrincipal(account);
        if (payload.expectedUser !== principal.userId || payload.expectedWorkspace !== principal.workspaceId) throw bad('FORBIDDEN',403);
      } else if (request.headers.has('origin')) throw bad('FORBIDDEN',403);
      if (action === 'login.qr.create') {
        if (!await store.takeRateLimit(digest('desktop-app:'+clientKey),now(),30,600000)) throw bad('RATE_LIMITED',429);
        const scene=nonce(), pollToken=nonce(), id=digest('desktop:'+scene), expires=now()+300000;
        const deviceName=String(payload.deviceName || 'Windows 电脑').slice(0,80);
        checked(await db.collection(collection).doc(id).set({id,version:1,kind:'desktop_app_pending',deviceName,pollHash:digest(pollToken),expiresAt:expires,expireAt:new Date(expires)}));
        return respond({ok:true,data:{sessionId:scene,pollToken,expiresAt:new Date(expires).toISOString(),loginMode:'notebook_app',loginUrl:'mainlinenotes://desktop-login/'+scene}});
      }
      const scene=payload.sessionId;
      if (!/^[a-f0-9]{64}$/.test(scene || '')) throw bad('INVALID_SESSION',400);
      const id=digest('desktop:'+scene);
      const data=await db.runTransaction(async tx=>{
        const ref=tx.collection(collection).doc(id);
        const rows=checked(await ref.get()).data, record=Array.isArray(rows)?rows[0]:rows;
        if (!record || !['desktop_app_pending','desktop_app_approved'].includes(record.kind) || !(record.expiresAt>now())) throw bad('LOGIN_EXPIRED');
        if (!mobile && (typeof payload.pollToken!=='string' || digest(payload.pollToken)!==record.pollHash)) throw bad('FORBIDDEN',403);
        if (action==='login.qr.cancel') { checked(await ref.remove());return {cancelled:true}; }
        if (action==='login.qr.poll') {
          if(record.kind==='desktop_app_pending') return {status:'waiting'};
          const deviceId='device_'+nonce(), token=nonce(),pairedAt=new Date(now()).toISOString();
          const {userId,workspaceId}=record;
          checked(await tx.collection('devices').doc(deviceId).set({id:deviceId,deviceId,userId,workspaceId,deviceTokenHash:digest(token),status:'paired',deviceName:record.deviceName,source:'desktop_app',version:1,pairedAt,updatedAt:pairedAt,deletedAt:''}));
          checked(await ref.remove());
          return {status:'authorized',userId,workspaceId,deviceId,token,pairedAt};
        }
        if (!mobile || record.kind!=='desktop_app_pending') throw bad('LOGIN_USED');
        if(action==='preview') return {deviceName:record.deviceName,expiresAt:record.expiresAt};
        checked(await ref.update({kind:'desktop_app_approved',userId:principal.userId,workspaceId:principal.workspaceId}));
        return {approved:true};
      });
      return respond(mobile?data:{ok:true,data});
    } catch(error) {
      const code=error.code || error.message;
      const status=['FORBIDDEN','REQUEST_TOKEN_REJECTED','REQUEST_ORIGIN_REJECTED','SESSION_INVALID'].includes(code)?403:error.status;
      const safe=['INVALID_SESSION','RATE_LIMITED','LOGIN_EXPIRED','LOGIN_USED','FORBIDDEN','REQUEST_TOKEN_REJECTED','REQUEST_ORIGIN_REJECTED','SESSION_INVALID','METHOD_NOT_ALLOWED'].includes(code)?code:'SERVICE_UNAVAILABLE';
      return respond({ok:false,error:mobile?safe:{code:safe,message:['LOGIN_EXPIRED','LOGIN_USED'].includes(safe)?'二维码已失效，请重新生成。':'电脑登录请求未完成。'}},status || 503);
    }
  };
}
