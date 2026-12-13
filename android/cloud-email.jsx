import React, {useEffect, useState} from 'react';
import CloudbaseAccess from '@notebook-ui/account-access.jsx';

const labels = {password:'邮箱密码登录', login:'邮箱验证码登录', register:'注册个人空间', reset:'设置密码', bind:'绑定邮箱'};
export default function EmailAccess(props) {
  // Newer deployments advertise the SDK environment. The 1.1.61 test
  // service otherwise performs email verification via its same-origin API.
  return props.config?.env ? <CloudbaseAccess {...props}/> : <EmailForm {...props}/>;
}
function EmailForm({binding, request, onDone, onCancel}) {
  const [mode, setMode] = useState(binding ? 'bind' : 'password');
  const [email, setEmail] = useState(''), [password, setPassword] = useState('');
  const [captcha, setCaptcha] = useState(null), [answer, setAnswer] = useState('');
  const [challenge, setChallenge] = useState(''), [code, setCode] = useState('');
  const [until, setUntil] = useState(0), [now, setNow] = useState(Date.now());
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [message, setMessage] = useState('');
  useEffect(() => {
    let current = true;
    request('/api/auth/email/start', {}).then(() => {if(current)setReady(true);}).catch(e=>{if(current)setError(e.message);});
    return () => {current=false;};
  }, []);
  const remaining = Math.max(0,Math.ceil((until-now)/1000));
  useEffect(()=>{if(!remaining)return;const id=setTimeout(()=>setNow(Date.now()),1000);return()=>clearTimeout(id);},[remaining,now]);
  const address = email.trim().toLowerCase();
  const needsPassword = ['password','reset','register'].includes(mode);
  function reset(target) {
    setMode(target);setPassword('');setCaptcha(null);setAnswer('');setChallenge('');setCode('');setError('');setMessage('');
  }
  async function run(fn) {
    if(busy)return;
    setError('');setBusy(true);
    try{await fn();}catch(e){setError(e.message);}finally{setBusy(false);}
  }
  function picture() {return run(async()=>{setCaptcha(await request('/api/auth/email/captcha',{}));setAnswer('');});}
  function send() {return run(async()=>{
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Error('请填写有效的邮箱地址。');
    try {
      const reply=await request('/api/auth/email/code',{email:address,purpose:mode,captchaId:captcha.captchaId,captchaAnswer:answer.trim()});
      setChallenge(reply.challengeId);setNow(Date.now());setUntil(Date.now()+(reply.retryAfterMs || 60000));setMessage('请检查收件箱和垃圾箱。');
    } finally {setCaptcha(null);setAnswer('');}
  });}
  function submit(event) {event.preventDefault();return run(async()=>{
    const value=mode==='password' ? await request('/api/auth/email/password',{email:address,password,...(captcha?{captchaId:captcha.captchaId,captchaAnswer:answer.trim()}:{})}) :
      await request('/api/auth/email/verify',{challengeId:challenge,code:code.trim(),...(needsPassword?{password}:{})});
    setPassword('');setCode('');await onDone(value);
  });}
  return <section className="email-access" aria-label={labels[mode]}>
    {!binding && <div className="auth-tabs">{['password','login','register'].map(k=><button key={k} disabled={busy} aria-pressed={k===mode} onClick={()=>reset(k)}>{k==='password'?'密码登录':k==='login'?'验证码登录':'注册'}</button>)}</div>}
    <h2>{labels[mode]}</h2>
    <p className="muted">{binding?'验证邮箱后，两种登录方式都能打开当前笔记。':'电脑上已有微信笔记？请先用微信登录，再到设置中绑定邮箱。'}</p>
    <form onSubmit={submit}>
      <label>邮箱<input type="email" autoComplete="email" inputMode="email" required disabled={busy} value={email} onChange={e=>{setEmail(e.target.value);setChallenge('');setCode('');setMessage('');}}/></label>
      {needsPassword&&<label>密码<input type="password" required disabled={busy} value={password} autoComplete={mode==='password'?'current-password':'new-password'} onChange={e=>setPassword(e.target.value)}/></label>}
      {(mode!=='password'||captcha||/图形验证/.test(error))&&<div className="auth-verification">
        {captcha&&<><img src={captcha.image} alt="图形验证码"/><label>图形验证码<input autoComplete="off" value={answer} disabled={busy} onChange={e=>setAnswer(e.target.value)}/></label></>}
        <button type="button" disabled={!ready||busy||!address} onClick={picture}>{captcha?'换一张':'获取图形验证码'}</button>
        {mode!=='password'&&<button type="button" disabled={!ready||busy||!captcha||!answer.trim()||remaining>0} onClick={send}>{remaining?remaining+' 秒后可重发':'发送邮箱验证码'}</button>}
      </div>}
      {mode!=='password'&&<label>邮箱验证码<input required autoComplete="one-time-code" inputMode="numeric" maxLength={8} value={code} disabled={busy} onChange={e=>setCode(e.target.value)}/></label>}
      {error&&<p role="alert" className="error">{error}</p>}{message&&<p role="status">{message}</p>}
      <button className="primary" disabled={!ready||busy||(mode!=='password'&&!challenge)}>{binding?'验证并绑定当前空间':mode==='register'?'验证并注册':'登录'}</button>
    </form>
    {!binding&&<button className="auth-link" disabled={busy} onClick={()=>reset('reset')}>设置 / 重置密码</button>}
    <button className="auth-link" disabled={busy} onClick={onCancel}>{binding?'取消绑定':'返回登录方式'}</button>
  </section>;
}
