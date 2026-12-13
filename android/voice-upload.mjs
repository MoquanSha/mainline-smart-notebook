import {checkVoiceGrant, putVoiceObject} from '@notebook-cloud/voice-batch.mjs';
import {voiceUploadOrigin} from './voice-target.mjs';

// Android transfers the signed object directly. The port is handed only to the
// bundled main frame. Browser previews use the same validated Web upload.
let port, pending, nativeJob=false;
window.addEventListener('message', event => {
  if (event.data !== 'mainline.voice.upload' || !event.ports[0] ||
      (event.origin && event.origin !== location.origin && event.origin !== 'null')) return;
  pending?.reject(new Error('录音连接已重置，请继续上传。'));
  port?.close();
  port = event.ports[0];
  port.onmessage = ({data}) => {
    let reply;
    try { reply=JSON.parse(data); } catch { return; }
    if (!pending || pending.id!==reply.id || pending.sequence!==reply.sequence) return;
    if (reply.ok) pending.resolve();
    else pending.reject(new Error('私有存储未接收完整录音，点继续可重试。'));
  };
});

function exchange(message, signal) {
  if(signal.aborted) throw new Error('录音上传已暂停。');
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(new Error('录音上传已暂停。'));
    const timeout=setTimeout(()=>reject(new Error('录音上传超时，请稍后继续。')),40000);
    signal.addEventListener('abort',abort,{once:true});
    pending={id:message.id,sequence:message.sequence,resolve,reject,
      clear:()=>{clearTimeout(timeout);signal.removeEventListener('abort',abort);}};
    port.postMessage(JSON.stringify(message));
  }).finally(()=>{pending?.clear();pending=null;});
}
function encodeChunk(blob) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.slice(reader.result.indexOf(',')+1));
    reader.onerror=()=>reject(new Error('手机未能读取这段录音，请稍后继续。'));
    reader.readAsDataURL(blob);
  });
}
export async function uploadAndroidVoice(grant,file,{format,signal}) {
  const {url,headers}=checkVoiceGrant(grant,format,voiceUploadOrigin);
  if(!port) return putVoiceObject(grant,file,{format,expectedOrigin:voiceUploadOrigin,signal});
  if(!(file instanceof Blob) || !file.size || file.size>100*1024*1024) throw new Error('本机录音不可用。');
  if(nativeJob) throw new Error('上一段录音仍在上传。');
  nativeJob=true;
  const id=crypto.randomUUID(), channel=port, chunk=96*1024;
  let sequence=0;
  try {
    await exchange({op:'start',id,sequence:sequence++,url,headers,size:file.size},signal);
    for(let offset=0;offset<file.size;offset+=chunk) {
      if(signal.aborted || channel!==port) throw new Error('录音上传已暂停。');
      const bytes=await encodeChunk(file.slice(offset,offset+chunk));
      await exchange({op:'write',id,sequence:sequence++,bytes},signal);
    }
    await exchange({op:'finish',id,sequence:sequence++},signal);
  } catch(error) {
    try {channel.postMessage(JSON.stringify({op:'abort',id}));} catch { /* port already closed */ }
    throw error;
  } finally {nativeJob=false;}
}
