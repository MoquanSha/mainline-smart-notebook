import React, { useEffect, useRef, useState } from 'react';

async function prepareImage(file) {
  if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 10*1024*1024) throw new Error('请选择 10 MB 以内的 JPG、PNG 或 WebP 图片。');
  const bitmap=await createImageBitmap(file);
  try {
    let scale=Math.min(1,1600/Math.max(bitmap.width,bitmap.height)),blob;
    for(let attempt=0;attempt<5;attempt++) {
      const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.85));
      if(blob && blob.size<=550000)break;scale*=.75;
    }
    if(!blob || blob.size>550000)throw new Error('这张图片无法压缩到上传大小，请另选图片。');
    const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);});
    return {localId:crypto.randomUUID(),fileName:file.name,data,mimeType:'image/jpeg'};
  } finally { bitmap.close(); }
}

export default function WebNoteComposer({item,store,draftScope,call,mutate,busy}) {
  const key=draftScope+':todo-note:'+item.id;
  const [draft,setDraft]=useState({content:'',images:[]}),[working,setWorking]=useState(false),[loaded,setLoaded]=useState(false),[error,setError]=useState('');
  const latest=useRef(draft), serial=useRef(Promise.resolve());
  useEffect(()=>{let active=true;store.get(key).then(value=>{if(active){latest.current=value||{content:'',images:[]};setDraft(latest.current);setLoaded(true);}}).catch(e=>setError(e.message));return()=>{active=false;};},[key,store]);
  function save(value) { latest.current=value;setDraft(value);serial.current=serial.current.catch(()=>{}).then(()=>store.set(key,value));return serial.current; }
  async function choose(files) {
    if(working||!loaded)return;
    setWorking(true);setError('');
    try {const selected=[...files];if(selected.length+latest.current.images.length>6)throw new Error('每条笔记最多添加 6 张图片。');for(const file of selected){const image=await prepareImage(file);await save({...latest.current,images:[...latest.current.images,image]});}}
    catch(e){setError(e.message || '图片读取失败，文字仍保留。');}finally{setWorking(false);}
  }
  async function submit() {
    if(working||busy)return;setWorking(true);setError('');
    try {
      await serial.current;
      if(!latest.current.commentId)await save({...latest.current,commentId:'web_'+crypto.randomUUID().replaceAll('-','')});
      for(let index=0;index<latest.current.images.length;index++){
        const image=latest.current.images[index];if(image.uploaded)continue;
        const uploaded=await call('attachment.upload',{todoId:item.id,fileName:image.fileName,mimeType:image.mimeType,base64:image.data.split(',')[1]},'web_'+crypto.randomUUID().replaceAll('-',''));
        await save({...latest.current,images:latest.current.images.map((row,i)=>i===index?{...row,uploaded}:row)});
      }
      const value=latest.current;
      if(await mutate('todayTodo.commentAdd',{todoId:item.id,commentId:value.commentId,content:value.content,attachments:value.images.map(x=>x.uploaded),baseVersion:item.version}))await save({content:'',images:[]});
    }catch(e){setError(e.message || '上传未完成，文字和图片保留在本浏览器。');}finally{setWorking(false);}
  }
  return <div className="note-composer"><textarea aria-label="待办笔记" disabled={!loaded||working||busy} value={draft.content} onChange={e=>{void save({...latest.current,content:e.target.value}).catch(e=>setError(e.message));}} onPaste={e=>{const files=[...e.clipboardData.files];if(files.length){e.preventDefault();void choose(files);}}} placeholder="补充笔记，也可以粘贴图片…"/>
    {!!draft.images.length&&<div className="draft-images">{draft.images.map(image=><div key={image.localId}><img src={image.data} alt={image.fileName}/><button disabled={working||busy} onClick={()=>{void save({...latest.current,images:latest.current.images.filter(x=>x.localId!==image.localId)}).catch(e=>setError(e.message));}}>移除图片</button></div>)}</div>}
    <div className="settings-buttons"><label className="import">添加图片<input aria-label="添加笔记图片" disabled={!loaded||working||busy} type="file" multiple accept="image/jpeg,image/png,image/webp" onChange={e=>{void choose(e.target.files);e.target.value='';}}/></label><button disabled={!loaded||working||busy||(!draft.content.trim()&&!draft.images.length)} onClick={submit}>{working?'正在保存…':'保存笔记'}</button></div><small>图片会压缩后上传，最多 6 张；未提交的文字和图片保留在本浏览器。</small>{error&&<p role="alert" className="error">{error}</p>}
  </div>;
}
