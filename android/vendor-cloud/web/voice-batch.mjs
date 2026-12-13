import { timedTranscript } from './voice-timeline.mjs';
export const requestId = () => 'web_' + crypto.randomUUID().replaceAll('-', '');

export function checkVoiceGrant(grant, format, expectedOrigin) {
  if (typeof grant?.url !== 'string' || /[\\%]/.test(grant.url.split(/[?#]/)[0]) || /\/\.{1,2}(\/|$)/.test(grant.url)) {
    throw Object.assign(new Error('录音上传地址无效。'), {code:'VOICE_STORAGE_CONFIG'});
  }
  const url = new URL(grant.url);
  const path = /^\/voice-transient\/[0-9a-f]{64}\.(ogg|mp3|wav|m4a|aac|amr|spx)$/;
  const storage = /^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/;
  if (url.protocol !== 'https:' || !storage.test(url.hostname) || url.username || url.password || url.port ||
      url.hash || url.pathname.match(path)?.[1] !== format || (expectedOrigin && url.origin !== expectedOrigin)) {
    throw Object.assign(new Error('录音上传地址与授权存储桶不符。'), {code:'VOICE_STORAGE_CONFIG'});
  }
  const headers = {};
  for (const name of ['Authorization','x-cos-security-token','x-cos-meta-fileid']) {
    if (typeof grant.headers?.[name] !== 'string' || !grant.headers[name]) throw new Error('录音上传授权不完整。');
    headers[name] = grant.headers[name];
  }
  return {url:url.href, headers};
}

export async function putVoiceObject(grant, file, {format, expectedOrigin, signal, fetcher = fetch}) {
  const {url, headers} = checkVoiceGrant(grant, format, expectedOrigin);
  if (!(file instanceof Blob) || !file.size) throw new Error('找不到这段录音的本机文件。');
  const stop = new AbortController(), abort = () => stop.abort();
  signal?.addEventListener('abort', abort, {once:true});
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, 120000);
  try {
    const response = await fetcher(url, {method:'PUT', body:file.slice(0, file.size, ''), headers,
      credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', cache:'no-store', signal:stop.signal});
    if (!response.ok) throw new Error('文件上传失败，请重试。');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function processVoiceClip(clip, {date, user, workspace, active, call, patch, getFile, upload = putVoiceObject}) {
  const invoke = action => {
    active();
    return call(action, {expectedUser:user, expectedWorkspace:workspace, digest:clip.digest,
      format:clip.format, size:clip.size, attempt:clip.attempt}, requestId());
  };
  if (clip.phase === 'done') return;
  if (clip.phase === 'retryCleanup') {
    await invoke('voice.cleanup');
    await patch(clip.digest, {phase:'ready', attempt:clip.attempt + 1});
    return;
  }
  if (!['recognized','saved'].includes(clip.phase) && !clip.result) {
    if (clip.phase !== 'pending') {
      if (clip.phase !== 'uploaded') {
        const file = getFile ? await getFile(clip.digest) : clip.file;
        active();
        await patch(clip.digest, {error:'', phase:'uploading'});
        const grant = await invoke('voice.prepare');
        active();
        await upload(grant, file, {format:clip.format});
        await patch(clip.digest, {phase:'uploaded'});
      }
      try {
        await invoke('voice.submit');
      } catch (error) {
        if (error.code === 'VOICE_UPLOAD_INCOMPLETE') await patch(clip.digest, {phase:'uploading'});
        throw error;
      }
      await patch(clip.digest, {phase:'pending'});
      return;
    }
    const result = await invoke('voice.query');
    active();
    if (result.state === 'pending') return;
    if (result.state !== 'done' || !result.text?.trim()) throw new Error('转写服务未返回完整原文，请重试。');
    // Commit text and unlink the local binary in one transaction, including if
    // appending the diary later fails. A lost append receipt reuses the same ID.
    await patch(clip.digest, {result, file:null, phase:'recognized', error:''});
    clip = {...clip, result};
  }
  if (clip.phase !== 'saved') {
    const day = clip.start ? clip.start.slice(0,10) : date;
    const transcript = timedTranscript(clip, clip.result);
    active();
    await call('diary.appendInput', {content:transcript, date:day, inputId:'voice_' + clip.digest,
      source:'voice', expectedUser:user, expectedWorkspace:workspace}, 'web_voice_' + clip.digest + '_' + day.replaceAll('-',''));
    await patch(clip.digest, {phase:'saved', file:null, result:null, day, error:'', transcript, organizePending:true});
  }
  await invoke('voice.cleanup');
  await patch(clip.digest, {phase:'done', result:null, error:''});
}
