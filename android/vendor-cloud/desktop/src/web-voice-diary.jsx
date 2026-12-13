import React, {useEffect, useMemo, useRef, useState} from 'react';
import {sha256} from '@noble/hashes/sha2.js';
import {recordingTime, sortClips, localRecordingTime, timedTranscript} from '../../web/voice-timeline.mjs';
import {processVoiceClip, putVoiceObject, requestId} from '../../web/voice-batch.mjs';

const accepted = /\.(ogg|opus|wav|mp3|m4a|aac|amr|spx)$/i;
const messages = {
  VOICE_NOT_CONFIGURED:'豆包语音尚未配置。已选录音保存在本机，开通后可继续。',
  VOICE_STORAGE_CONFIG:'私有录音存储尚不可用。已选录音保存在本机。',
  VOICE_PROVIDER_AUTH:'豆包语音授权未生效，请检查录音文件识别权限。',
  VOICE_REJECTED:'服务未能识别这段录音。', VOICE_SILENT:'这段录音里没有识别到语音。',
  VOICE_TEMPORARY:'识别服务暂时不可用，稍后可继续。', VOICE_UPLOAD_INCOMPLETE:'录音上传未完成，点继续即可重传。',
  OFFLINE:'当前离线。联网后回到此处，点继续处理。',
  RATE_LIMITED:'本次请求较多，请稍后继续。'
};
const phases = {ready:'待转写', uploading:'待上传', uploaded:'待提交转写', pending:'豆包转写中', recognized:'待写入原文',
  saved:'原文已写入，待清理临时录音', done:'已写入小记', retryCleanup:'待清理上一次上传'};
const interruption = () => new Error('处理已暂停，回到录音列表可继续。');

async function fingerprint(file, active) {
  const hash = sha256.create(), step = 1024 * 1024;
  try {
    for (let offset=0; offset<file.size; offset+=step) {
      active();
      hash.update(new Uint8Array(await file.slice(offset,offset+step).arrayBuffer()));
    }
    return Array.from(hash.digest(), byte => byte.toString(16).padStart(2,'0')).join('');
  } finally { hash.destroy(); }
}
function waitForResult(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(interruption()); return; }
    const cancel=()=>{clearTimeout(timer);reject(interruption());};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},ms);
    signal.addEventListener('abort',cancel,{once:true});
  });
}

export default function VoiceDiary(props) {
  const [expanded, setExpanded] = useState(false);
  const batch = <VoiceBatch key={JSON.stringify([props.user,props.workspace,props.date])} {...props}/>;
  if (!props.compact) return batch;
  return <details className="voice-import" onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>导入录音</summary>{expanded && batch}</details>;
}

function VoiceBatch({date,user,workspace,storageScope,store,call,organize,busy,expectedOrigin,compact,onUpdated,uploadObject=putVoiceObject}) {
  const queue = useMemo(()=>store.voiceQueue({scope:storageScope || user+':'+workspace, user,workspace,date,
    migrateLegacy:!storageScope && ![user,workspace].some(id=>id.includes(':'))}),[store,storageScope,user,workspace,date]);
  const [rows, setRows]=useState([]), [ready,setReady]=useState(false), [working,setWorking]=useState(false);
  const [message,setMessage]=useState(''), [editing,setEditing]=useState(''), [correction,setCorrection]=useState('');
  const list=useRef([]), lifetime=useRef(null), locked=useRef(false);
  const wroteDiary=useRef(false);
  useEffect(()=>{
    const session = new AbortController();
    lifetime.current = session;
    queue.load().then(next=>{if(!session.signal.aborted){list.current=next;setRows(next);setReady(true);}})
      .catch(e=>{if(!session.signal.aborted)setMessage(e.message);});
    return ()=>session.abort();
  },[queue]);
  function active() {if (!lifetime.current || lifetime.current.signal.aborted) throw interruption();}
  function online() {
    active();
    if (!navigator.onLine) throw Object.assign(new Error(messages.OFFLINE),{code:'OFFLINE'});
    if (document.hidden) throw interruption();
  }
  function update(next) {active();list.current=next;setRows(next);}
  async function performCall(action,payload,id) {
    const value=await call(action,payload,id);
    if(action==='diary.appendInput') wroteDiary.current=true;
    return value;
  }
  async function organizeDay(day) {
    online();
    const saved=await organize(day);
    if(saved) wroteDiary.current=true;
    return saved;
  }
  async function patch(digest, values) {active();update(await queue.patch(digest,values));}
  async function task(work) {
    if (locked.current || !ready) return;
    locked.current = true; setWorking(true);setMessage('');
    try {
      const run = async () => {active();update(await queue.load());await work();};
      if (navigator.locks) {
        await navigator.locks.request('mainline-voice:'+JSON.stringify([user,workspace,date]),{ifAvailable:true},async lock=>{
          if (lock) await run(); else throw new Error('这一批录音正在另一个窗口处理。');
        });
      } else await run();
    } catch (e) {if(!lifetime.current.signal.aborted)setMessage(messages[e.code] || e.message);}
    finally {
      locked.current=false;
      if(!lifetime.current.signal.aborted) {
        setWorking(false);
        if(wroteDiary.current){wroteDiary.current=false;void onUpdated?.();}
      }
    }
  }
  async function add(files) {
    await task(async()=>{
      const notes=[];let count=0;
      for(const file of files) {
        active();
        if(!accepted.test(file.name)||!file.size||file.size>100*1024*1024) {notes.push(file.name+' 的格式或大小不支持');continue;}
        const digest=await fingerprint(file,active), stamp=await recordingTime(file);
        active();
        const result=await queue.add({digest,name:file.name,size:file.size,...stamp,phase:'ready',attempt:0,
          format:file.name.split('.').pop().toLowerCase().replace(/^opus$/,'ogg')},file);
        if(result.rows){update(result.rows);count++;}
        else notes.push(file.name+' 已在 '+result.otherDate+' 的录音列表中');
      }
      active();setMessage([count?'已在本机保存 '+count+' 段录音':'',...notes].filter(Boolean).join('。'));
    });
  }
  async function run(only) {
    await task(async()=>{
      online();
      const wanted=new Set(list.current.filter(c=>(!only||c.digest===only)&&c.phase!=='done').map(c=>c.digest));
      const failed=new Set(), session=lifetime.current;
      let pauseReason='',delay=2500;
      const deadline=Date.now()+120000;
      const needsProvider=c=>!['recognized','saved','done'].includes(c.phase) && !c.result;
      if(list.current.some(c=>wanted.has(c.digest)&&needsProvider(c))) {
        const status=await call('voice.status',{expectedUser:user,expectedWorkspace:workspace},requestId());
        online();
        if(!status.available) {
          pauseReason=messages[status.reason] || messages.VOICE_NOT_CONFIGURED;
          for(const c of list.current) if(needsProvider(c)) wanted.delete(c.digest);
        }
      }
      async function upload(grant,file,options) {
        online();
        const stop=new AbortController(), cancel=()=>stop.abort(), visibility=()=>{if(document.hidden)cancel();};
        session.signal.addEventListener('abort',cancel,{once:true});
        document.addEventListener('visibilitychange',visibility);
        window.addEventListener('offline',cancel,{once:true});
        try { await uploadObject(grant,file,{...options,expectedOrigin,signal:stop.signal}); }
        finally {
          session.signal.removeEventListener('abort',cancel);
          document.removeEventListener('visibilitychange',visibility);
          window.removeEventListener('offline',cancel);
        }
      }
      while(wanted.size) {
        for(const clip of sortClips(list.current).filter(c=>wanted.has(c.digest))) {
          online();
          try {
            await processVoiceClip(clip,{date,user,workspace,active:online,call:performCall,patch,getFile:queue.file,upload});
          } catch(e) {
            online();
            if (['VOICE_REJECTED','VOICE_SILENT'].includes(e.code)) {
              await patch(clip.digest,{phase:'retryCleanup',error:messages[e.code]});
              try {
                await processVoiceClip({...clip,phase:'retryCleanup'},{date,user,workspace,active:online,call,patch});
              } catch { /* A retry first removes the old cloud object. */ }
            } else {
              await patch(clip.digest,{error:messages[e.code] || e.message});
            }
            failed.add(clip.digest);wanted.delete(clip.digest);
            if(['OFFLINE','VOICE_NOT_CONFIGURED','VOICE_PROVIDER_AUTH','VOICE_STORAGE_CONFIG','RATE_LIMITED'].includes(e.code)) {
              pauseReason=messages[e.code];wanted.clear();break;
            }
            continue;
          }
          if(list.current.find(c=>c.digest===clip.digest)?.phase==='done') wanted.delete(clip.digest);
        }
        if(wanted.size){
          if(Date.now()>=deadline){pauseReason='豆包仍在处理，稍后点继续即可查看结果。';break;}
          await waitForResult(delay,session.signal);delay=Math.min(30000,delay*2);
        }
      }
      const pending=list.current.filter(c=>c.organizePending && (!only || c.digest===only));
      for(const day of new Set(pending.map(c=>c.day))) {
        online();
        if(!await organizeDay(day)) throw new Error('转写原文已保存，可继续整理。');
        for(const clip of list.current.filter(c=>c.organizePending&&c.day===day)) await patch(clip.digest,{organizePending:false});
      }
      active();setMessage(pauseReason || (failed.size?'已保留处理进度，可以单独重试失败的录音。':'本批转写与整理已完成。'));
    });
  }
  async function correct(clip) {
    const content=correction.trim();
    if(!content) return;
    await task(async()=>{
      online();const digest=await fingerprint(new Blob([content]),active);online();
      await performCall('diary.appendInput',{expectedUser:user,expectedWorkspace:workspace,date:clip.day,source:'voice',
        inputId:'fix_'+clip.digest.slice(0,32)+digest.slice(0,32),content:'关于「'+clip.name+'」录音的转写纠正：'+content},
        'web_fix_'+clip.digest.slice(0,24)+digest.slice(0,24));
      await patch(clip.digest,{correction:content,organizePending:true});setEditing('');
      if(await organizeDay(clip.day))await patch(clip.digest,{organizePending:false});
    });
  }
  const disabled=working||!ready;
  const unfinished=rows.some(c=>c.phase!=='done' || c.organizePending);
  return <section className="voice-diary" aria-label="录音日记">
    <div className="voice-tools">{!compact&&<strong>录音日记</strong>}
      <label className="import">选择录音<input type="file" multiple accept="audio/*,.ogg,.opus,.wav,.mp3,.m4a,.aac,.amr,.spx"
        disabled={disabled} onChange={e=>{const files=Array.from(e.target.files||[]);e.target.value='';void add(files);}}/></label>
      {rows.length>0 && <button className="primary" disabled={disabled||busy||!unfinished} onClick={()=>run()}>
        {working?'处理中…':rows.some(c=>c.phase!=='ready'||c.error)?'继续处理':'转写并整理'}</button>}</div>
    <small>可多选手机或手环导出的录音，每段最多 100 MB。豆包负责转写，小记按北京时间整理。</small>
    {rows.length>0&&<ul>{sortClips(rows).map(c=><li key={c.digest}>
      <strong>{c.name}</strong><small>{c.error || (c.phase==='done' && c.organizePending?'原文已写入，待整理':phases[c.phase])}</small>
      <div className="voice-time">{c.phase==='ready'?<label>{c.source || '录制时间'}<input type="datetime-local" step="1"
        aria-label={c.name+' 录制时间'} value={c.start || ''} disabled={disabled} onChange={e=>{
          const start=localRecordingTime(e.target.value);void task(()=>patch(c.digest,{start,source:start?'手动确认':'时间待确认'}));
        }}/></label>:<small>{c.start?.replace('T',' ') || '时间待确认'}</small>}</div>
      {c.error && <button disabled={disabled||busy} onClick={()=>run(c.digest)}>重试这段</button>}
      {c.phase==='ready' && <button disabled={disabled} onClick={()=>task(async()=>update(await queue.remove(c.digest)))}>移出</button>}
      {(c.transcript || c.result) && <details><summary>查看转写</summary>
        <pre className="voice-transcript">{c.transcript || timedTranscript(c,c.result)}</pre>
        {c.correction && <p>已补充的纠正　{c.correction}</p>}
        {c.transcript && (editing===c.digest?<><textarea aria-label="纠正转写" value={correction} onChange={e=>setCorrection(e.target.value)}/>
          <button disabled={disabled||busy||!correction.trim()} onClick={()=>correct(c)}>保存纠正并整理</button></>:
          <button disabled={disabled} onClick={()=>{setEditing(c.digest);setCorrection('');}}>补充纠正</button>)}</details>}</li>)}</ul>}
    {message&&<p role="status">{message}</p>}</section>;
}
