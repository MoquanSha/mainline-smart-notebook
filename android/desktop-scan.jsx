import React,{useEffect,useRef,useState} from 'react';
import jsQR from 'jsqr';

export default function DesktopScan({session,request,accountName,offline}) {
  const [stage,set]=useState('idle'), [notice,tell]=useState(''), [ticket,save]=useState(null);
  const video=useRef(null), epoch=useRef(0);
  function cancel(){epoch.current++;set('idle');save(null);tell('');}
  useEffect(()=>{const hide=()=>{if(document.hidden)cancel()};document.addEventListener('visibilitychange',hide);
    return ()=>{epoch.current++;document.removeEventListener('visibilitychange',hide)};},[]);
  function send(action,sessionId){return request('/api/desktop-login',{action,payload:{sessionId,expectedUser:session.userId,expectedWorkspace:session.workspaceId}});}
  useEffect(()=>{
    if(stage!=='scan')return;
    const current=epoch.current, canvas=document.createElement('canvas'), context=canvas.getContext('2d',{willReadFrequently:true});
    let closed=false,stream,timer;
    const stop=()=>{clearTimeout(timer);stream?.getTracks().forEach(t=>t.stop());};
    function fail(msg){if(!closed && current===epoch.current){set('idle');tell(msg);}}
    async function scan(){
      if(closed || current!==epoch.current)return;
      const el=video.current;
      if(el?.readyState>=2 && el.videoWidth){
        canvas.width=Math.min(840,el.videoWidth);canvas.height=Math.round(canvas.width*el.videoHeight/el.videoWidth);
        context.drawImage(el,0,0,canvas.width,canvas.height);
        const frame=context.getImageData(0,0,canvas.width,canvas.height);
        const code=jsQR(frame.data,frame.width,frame.height,{inversionAttempts:'dontInvert'});
        if(code){
          stop();
          const id=/^mainlinenotes:\/\/desktop-login\/([0-9a-f]{64})$/.exec(code.data)?.[1];
          if(!id){fail('请扫描电脑端「用主线笔记 App 扫码」生成的二维码。');return;}
          try{
            const info=await send('preview',id);
            if(!closed && current===epoch.current){save({id,...info});set('confirm');}
          } catch(e){fail(e.message);}
          return;
        }
      }
      timer=setTimeout(()=>scan().catch(()=>fail('扫描失败，请重新扫码。')),160);
    }
    (async()=>{try{
      stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if(closed || current!==epoch.current){stop();return}
      video.current.srcObject=stream;await video.current.play();await scan();
    }catch{fail('无法打开相机，请检查主线笔记的相机权限后重试。')}})();
    return ()=>{closed=true;stop();};
  },[stage]);
  async function approve(){
    const current=epoch.current;set('sending');
    try{await send('approve',ticket.id);if(current===epoch.current)tell('已确认，请回电脑查看。');}
    catch(e){if(current===epoch.current)tell(e.message);}
    finally{if(current===epoch.current){save(null);set('idle');}}
  }
  return <section>{stage==='idle'?<button disabled={offline} onClick={()=>{tell('');epoch.current++;set('scan')}}>扫码登录电脑</button>:
    <div>{stage==='scan'?<video ref={video} muted playsInline aria-label="扫描电脑二维码" style={{width:'100%',maxHeight:'36vh'}}/>:
      <><p>允许「{ticket?.deviceName}」登录并同步当前笔记空间「{accountName}」？</p>
      <button className="primary" disabled={stage==='sending'||offline} onClick={approve}>确认电脑登录</button></>}
    <button disabled={stage==='sending'} onClick={cancel}>取消</button></div>}
    {notice&&<p role="status">{notice}</p>}</section>;
}
