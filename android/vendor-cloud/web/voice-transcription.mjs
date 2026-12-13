import { createHmac, randomUUID } from 'node:crypto';

const endpoint = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/';
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const formats = new Set(['ogg','mp3','wav','m4a','aac','amr','spx']);
// Probe with harmless bytes before accepting a private diary into a new storage configuration.
export async function findVoiceStorage(app, env = process.env, request = fetch) {
  if (!env.MAINLINE_VOLC_ASR_KEY && !(env.MAINLINE_VOLC_ASR_APP_ID && env.MAINLINE_VOLC_ASR_ACCESS_KEY)) return '';
  const path = 'voice-transient/storage-check-' + randomUUID() + '.ogg';
  let fileID;
  try {
    const {data}=await app.getUploadMetadata({cloudPath:path});
    if(!data?.url)return '';
    const url=new URL(data.url);
    if(!/^https:\/\/[a-z0-9.-]+\.myqcloud\.com$/.test(url.origin) ||
       (env.MAINLINE_VOICE_UPLOAD_ORIGIN && env.MAINLINE_VOICE_UPLOAD_ORIGIN!==url.origin)) return '';
    const test=await app.uploadFile({cloudPath:path,fileContent:Buffer.from('mainline private storage check')});
    fileID=test.fileID;
    if(!fileID)return '';
    url.search='';
    const check=await request(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(6000)});
    await check.body?.cancel();
    return [401,403].includes(check.status) ? url.origin : '';
  } catch { return ''; }
  finally { if(fileID)await app.deleteFile({fileList:[fileID]}).catch(()=>{}); }
}
export function createVoiceTranscription({ app, env = process.env, request = fetch }) {
  const secret = env.MAINLINE_WEB_KEY;
  function auth() {
    if (env.MAINLINE_VOLC_ASR_KEY) return { 'X-Api-Key': env.MAINLINE_VOLC_ASR_KEY };
    if (env.MAINLINE_VOLC_ASR_APP_ID && env.MAINLINE_VOLC_ASR_ACCESS_KEY)
      return { 'X-Api-App-Key': env.MAINLINE_VOLC_ASR_APP_ID, 'X-Api-Access-Key': env.MAINLINE_VOLC_ASR_ACCESS_KEY };
    fail('VOICE_NOT_CONFIGURED', 503);
  }
  return async (action, p, principal) => {
    if (action === 'voice.status') {
      const keyReady = !!(env.MAINLINE_VOLC_ASR_KEY || (env.MAINLINE_VOLC_ASR_APP_ID && env.MAINLINE_VOLC_ASR_ACCESS_KEY));
      return { available: !!(keyReady && secret && env.MAINLINE_VOICE_UPLOAD_ORIGIN), reason: keyReady?'VOICE_STORAGE_CONFIG':'VOICE_NOT_CONFIGURED' };
    }
    const credentials = auth();
    if (!secret || !env.MAINLINE_VOICE_UPLOAD_ORIGIN) fail('VOICE_STORAGE_CONFIG', 503);
    if (!/^[a-f0-9]{64}$/.test(p.digest) || !formats.has(p.format) || !Number.isSafeInteger(p.size) || p.size < 1 || p.size > 100*1024*1024 ||
        !Number.isSafeInteger(p.attempt) || p.attempt < 0 || p.attempt > 100) fail('INVALID_PAYLOAD');
    const mac = label => createHmac('sha256',secret).update(JSON.stringify(
      ['voice-v1', principal.workspaceId, principal.userId, p.digest, p.format, p.size, label === 'asr' ? p.attempt : 0, label])).digest('hex');
    const cloudPath = 'voice-transient/' + mac('audio') + '.' + p.format;
    const id = mac('asr');
    const task = [id.slice(0,8),id.slice(8,12),'4'+id.slice(13,16),'8'+id.slice(17,20),id.slice(20,32)].join('-');
    const headers = { ...credentials, 'Content-Type':'application/json', 'X-Api-Resource-Id':env.MAINLINE_VOLC_ASR_RESOURCE || 'volc.seedasr.auc',
      'X-Api-Request-Id':task, 'X-Api-Sequence':'-1' };
    async function provider(operation, body) {
      const response = await request(endpoint + operation, { method:'POST', headers, body:JSON.stringify(body), signal:AbortSignal.timeout(20000) });
      const code = response.headers.get('X-Api-Status-Code');
      if (response.status === 401 || response.status === 403) fail('VOICE_PROVIDER_AUTH', 503);
      if (!response.ok || !code || code.startsWith('5')) fail('VOICE_TEMPORARY', 503);
      return { code, body: await response.json().catch(()=>({})) };
    }
    if (action === 'voice.query') {
      const { code, body } = await provider('query', {});
      if (['20000001','20000002'].includes(code)) return { state:'pending' };
      if (code !== '20000000') fail(code === '20000003' ? 'VOICE_SILENT' : 'VOICE_REJECTED', 422);
      const result = body.result;
      if (!result?.text?.trim()) fail('VOICE_SILENT', 422);
      return { state:'done', text:result.text, utterances:(result.utterances || []).filter(u=>u.text?.trim()).map(u=>({
        text:u.text, offset:Number.isSafeInteger(u.start_time) && u.start_time >= 0 ? u.start_time : null })) };
    }
    // The client never supplies a storage path, task ID or download URL.
    const { data } = await app.getUploadMetadata({ cloudPath });
    if (!data?.fileId || !data.url || !data.authorization || !data.token || !data.cosFileId || new URL(data.url).origin !== env.MAINLINE_VOICE_UPLOAD_ORIGIN) fail('VOICE_STORAGE_CONFIG', 503);
    if (action === 'voice.prepare') return { url:data.url, headers:{ Authorization:data.authorization,
      'x-cos-security-token':data.token,'x-cos-meta-fileid':data.cosFileId } };
    if (action === 'voice.cleanup') {
      const result = await app.deleteFile({ fileList:[data.fileId] });
      if (result?.code || result?.fileList?.some(x=>x.code && x.code !== 'SUCCESS')) fail('VOICE_TEMPORARY',503);
      return { removed:true };
    }
    if (action !== 'voice.submit') fail('INVALID_ACTION');
    const response = await app.getTempFileURL({ fileList:[{ fileID:data.fileId, maxAge:14400 }] });
    const url = response.fileList?.[0]?.tempFileURL;
    if (!url || !url.startsWith('https://')) fail('VOICE_STORAGE_CONFIG',503);
    const probe = await request(url, {method:'GET', headers:{Range:'bytes=0-0'}, signal:AbortSignal.timeout(12000)});
    const length = probe.status === 206 ? probe.headers.get('content-range')?.split('/').pop() : probe.headers.get('content-length');
    await probe.body?.cancel();
    if (!probe.ok || Number(length) !== p.size) fail('VOICE_UPLOAD_INCOMPLETE',409);
    const {code} = await provider('submit',{user:{uid:mac('user').slice(0,32)}, audio:{url,format:p.format},
      request:{model_name:'bigmodel',show_utterances:true,enable_itn:true,enable_punc:true}});
    if(code !== '20000000') {
      // A lost submit response may leave the same job already accepted.
      const existing = await provider('query', {});
      if(!['20000000','20000001','20000002'].includes(existing.code)) fail('VOICE_REJECTED',422);
    }
    return {state:'pending'};
  };
}
