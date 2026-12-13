import {useEffect, useRef, useState} from 'react';
import {ownerOf} from './cloud-session.mjs';

const storageKey='android-notebook.wechat-attempt.v1';
let port, lastResult;
const listeners=new Set();
const ready=new Set();

// Only NotebookActivity delivers this channel to the exact bundled cloud page.
// The server independently checks the login cookie, CSRF token, state and code.
window.addEventListener('message',event=>{
  if (event.data!=='mainline.wechat.mobile' || !event.ports?.[0] || (event.source && event.source!==window)) return;
  port?.close();
  port=event.ports[0];
  port.onmessage=e=>{
    let result;
    try { result=JSON.parse(e.data); } catch { return; }
    if (!/^[a-f0-9]{48}$/.test(result?.state||'') || typeof result.result!=='string') return;
    lastResult=result;
    listeners.forEach(fn=>fn());
  };
  port.postMessage(JSON.stringify({op:'ready'}));
  ready.forEach(fn=>fn());
});

function waitForPort() {
  if (port) return Promise.resolve(port);
  return new Promise((resolve,reject)=>{
    const got=()=>{ clearTimeout(timer); ready.delete(got); resolve(port); };
    const timer=setTimeout(()=>{ ready.delete(got); reject(new Error('请在主线笔记安卓 App 里使用微信授权。')); },2500);
    ready.add(got);
  });
}
function restored() {
  try {
    const saved=JSON.parse(localStorage.getItem(storageKey));
    if (/^[a-f0-9]{48}$/.test(saved?.state||'') && saved.expiresAt>Date.now() && ['login','bind'].includes(saved.intent) && typeof saved.owner==='string') return saved;
  } catch {}
  localStorage.removeItem(storageKey);
  return null;
}
const messages={
  WX_MOBILE_CANCELLED:'已取消微信授权。',
  WX_MOBILE_DENIED:'你已拒绝本次微信授权。',
  WX_MOBILE_NOT_INSTALLED:'手机上未检测到微信，可以安装微信后再试，或使用邮箱登录。',
  WX_MOBILE_LAUNCH_FAILED:'没有唤起微信，请检查微信是否已安装，以及开放平台登记的应用包名和签名。',
  WX_MOBILE_EXCHANGE_FAILED:'这次微信授权未完成，请重新授权。'
};

export function useMobileWechat({session,request,enter,setError}) {
  const [ticket,setTicket]=useState(restored);
  const [working,setWorking]=useState(false);
  const [notice,setNotice]=useState('');
  const [needsLink,setNeedsLink]=useState(false);
  const current=useRef(ticket), version=useRef(0), starting=useRef(false), finishing=useRef(false);
  const live=useRef(null);
  live.current={session,request,enter,setError};
  function clear() {
    const old=current.current;
    if (old) {
      port?.postMessage(JSON.stringify({op:'clear',state:old.state}));
      if (lastResult?.state===old.state) lastResult=null;
    }
    version.current++;
    current.current=null;
    starting.current=false;finishing.current=false;
    localStorage.removeItem(storageKey);
    setTicket(null); setWorking(false); setNotice('');
    setNeedsLink(false);
  }
  async function receive() {
    const old=current.current,result=lastResult,ctx=live.current;
    if (!ctx.session) return;
    if (!old) {
      if (result && !starting.current) {
        port?.postMessage(JSON.stringify({op:'clear',state:result.state}));
        lastResult=null;
      }
      return;
    }
    if (old.expiresAt<=Date.now()) { clear(); ctx.setError('这次微信授权已过期，请重新授权。'); return; }
    if (ownerOf(ctx.session)!==old.owner) { clear(); return; }
    if (!result || result.state!==old.state || finishing.current) return;
    if (result.result!=='ok') { clear();ctx.setError(messages[result.result]||messages.WX_MOBILE_EXCHANGE_FAILED);return; }
    if (!navigator.onLine) { setNotice('微信已授权，联网后继续。'); return; }
    const epoch=version.current;
    finishing.current=true;setWorking(true);
    try {
      if (old.recover && old.intent==='login') {
        const currentSession=await ctx.request('/api/auth/session');
        if (ownerOf(currentSession)) {
          const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(old.state));
          const expected=[...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('');
          if (version.current!==epoch) return;
          if (currentSession.mobileAttempt!==expected) throw new Error('登录账号已变化，请重新选择登录方式。');
          clear();await ctx.enter(currentSession);return;
        }
      }
      const value=await ctx.request('/api/auth/wechat/mobile/finish',{intent:old.intent,state:old.state,code:result.code});
      if (version.current!==epoch || current.current!==old || ownerOf(live.current.session)!==old.owner) return;
      if (old.intent==='bind') {
        if (value.status!=='bound' || value.userId!==ctx.session.userId || value.workspaceId!==ctx.session.workspaceId) throw new Error('绑定返回的账号不一致，请重新登录。');
        clear();setNotice('微信已绑定到当前笔记账号。');
      } else {
        if (!ownerOf(value)) throw new Error('未收到有效的微信登录结果。');
        clear();await ctx.enter(value);
      }
    } catch(error) {
      if (epoch!==version.current) return;
      if (error.code==='OFFLINE') {
        old.recover=true;localStorage.setItem(storageKey,JSON.stringify(old));
        setNotice('连接中断，恢复网络后继续微信授权。');return;
      }
      clear();setNeedsLink(old.intent==='login' && error.code==='WX_MOBILE_LINK_REQUIRED');ctx.setError(error.message);
    } finally {
      if (epoch===version.current) { finishing.current=false;setWorking(starting.current); }
    }
  }
  const onReceive=useRef(receive);
  onReceive.current=receive;
  useEffect(()=>{
    const wake=()=>{if (!document.hidden) void onReceive.current();};
    listeners.add(wake);
    window.addEventListener('online',wake);
    document.addEventListener('visibilitychange',wake);
    return ()=>{listeners.delete(wake);window.removeEventListener('online',wake);document.removeEventListener('visibilitychange',wake);};
  },[]);
  const scope=ownerOf(session), loaded=!!session;
  useEffect(()=>{ if(loaded) void onReceive.current(); },[scope,loaded,ticket?.state]);
  useEffect(()=>{
    if (!ticket) return;
    const timer=setTimeout(()=>{if(current.current===ticket) void onReceive.current();},Math.max(0,ticket.expiresAt-Date.now()+10));
    return ()=>clearTimeout(timer);
  },[ticket]);

  async function start(intent) {
    if (starting.current || finishing.current || current.current) return;
    const ctx=live.current;
    ctx.setError('');setNotice('');
    if (!ctx.session?.capabilities?.mobileWechat) {
      ctx.setError('这个版本的移动应用微信登录尚未开通。可以先用已绑定的邮箱登录。');
      return;
    }
    const owner=ownerOf(ctx.session);
    if ((intent==='bind')!==Boolean(owner)) return;
    const epoch=++version.current;
    starting.current=true;setWorking(true);
    try {
      const channel=await waitForPort();
      const value=await ctx.request('/api/auth/wechat/mobile/start',{intent});
      if (epoch!==version.current || ownerOf(live.current.session)!==owner) return;
      const expiresAt=Date.parse(value.expiresAt);
      if (!/^wx[a-f0-9]{16}$/.test(value.appId||'') || !/^[a-f0-9]{48}$/.test(value.state||'') || !(expiresAt>Date.now())) throw new Error('收到的微信授权请求无效。');
      const next={state:value.state,intent,owner,expiresAt};
      localStorage.setItem(storageKey,JSON.stringify(next));current.current=next;setTicket(next);
      channel.postMessage(JSON.stringify({op:'start',appId:value.appId,state:value.state,expiresAt}));
    } catch(error) {
      if (epoch===version.current) {clear();ctx.setError(error.message);}
    } finally {
      if (epoch===version.current) { starting.current=false;setWorking(finishing.current); }
    }
  }
  return {start,clear,retry:receive,waiting:!!ticket,work:working,notice,needsLink};
}
