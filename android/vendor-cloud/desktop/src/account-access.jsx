import React, { useEffect, useRef, useState } from 'react';
import { cloudbaseAuth, checked } from './cloudbase-client.js';

// Email or phone sign-in through the official CloudBase Web SDK. CloudBase
// sends the codes, checks passwords, shows its own captcha when needed and
// resets passwords. The site only exchanges the resulting token for a session.
const LABEL = { email: '邮箱', phone: '手机号' };
const STRONG = value => value.length >= 8 && value.length <= 64 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value) && /[^a-zA-Z0-9\s]/.test(value);

function normalize(channel, value) {
  const text = value.trim();
  if (channel === 'email') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text)) throw new Error('请填写有效的邮箱地址。');
    return text.toLowerCase();
  }
  const digits = text.replace(/[ -]/g, '').replace(/^\+86/, '');
  if (!/^1[3-9][0-9]{9}$/.test(digits)) throw new Error('请填写中国大陆 11 位手机号。');
  return '+86 ' + digits;
}

export default function AccountAccess({ channel, config, request, onDone, binding = false, onCancel }) {
  const [mode, setMode] = useState(binding ? 'code' : 'password');
  const [id, setId] = useState(''), [password, setPassword] = useState(''), [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState(''), [retryAt, setRetryAt] = useState(0), [tick, setTick] = useState(Date.now());
  const [ready, setReady] = useState(binding), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState('');
  const verify = useRef(null);
  useEffect(() => {
    if (binding) return undefined;
    let stopped = false;
    request('/api/auth/cloudbase/start', {}).then(() => { if (!stopped) setReady(true); }).catch(e => { if (!stopped) setError(e.message); });
    return () => { stopped = true; };
  }, []);
  useEffect(() => { if (!retryAt) return undefined; const timer = setInterval(() => setTick(Date.now()), 1000); return () => clearInterval(timer); }, [retryAt]);
  const remaining = Math.max(0, Math.ceil((retryAt - tick) / 1000));
  const needsCode = mode !== 'password', newPassword = ['register', 'reset'].includes(mode);

  function switchMode(value) { setMode(value); setPassword(''); setCode(''); setSentTo(''); verify.current = null; setError(''); setMessage(''); }

  async function sendCode() {
    setBusy(true); setError(''); setMessage('');
    try {
      const target = normalize(channel, id);
      if (newPassword && !STRONG(password)) throw new Error('密码需 8～64 位，包含大小写字母、数字和符号。');
      const auth = await cloudbaseAuth(config);
      if (mode === 'register') verify.current = checked(await auth.signUp({ [channel]: target, password })).verifyOtp;
      else if (mode === 'reset') { const { updateUser } = checked(await auth.resetPasswordForEmail(target)); verify.current = ({ token }) => updateUser({ nonce: token, password }); }
      else verify.current = checked(await auth.signInWithOtp({ [channel]: target })).verifyOtp;
      setSentTo(target); setTick(Date.now()); setRetryAt(Date.now() + 60000);
      setMessage(channel === 'email' ? '验证码已发送，请检查收件箱和垃圾箱。' : '验证码已发送，请查看手机短信。');
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const target = normalize(channel, id);
      const auth = await cloudbaseAuth(config);
      if (mode === 'password') checked(await auth.signInWithPassword({ [channel]: target, password }));
      else {
        if (!verify.current || sentTo !== target) throw new Error('请先获取验证码。');
        checked(await verify.current({ token: code.trim() }));
      }
      const accessToken = checked(await auth.getSession())?.session?.access_token;
      if (!accessToken) throw new Error('登录服务没有返回登录凭证，请重试。');
      const intent = binding ? 'bind' : mode === 'reset' ? 'reset' : mode === 'password' ? 'login' : 'register';
      const value = await request('/api/auth/cloudbase/exchange', { accessToken, intent });
      setPassword(''); setCode(''); await onDone(value);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  const title = binding ? `绑定${LABEL[channel]}` : { password: `${LABEL[channel]}密码登录`, code: `${LABEL[channel]}验证码登录`, register: '注册个人空间', reset: '忘记 / 设置密码' }[mode];
  return <section className={channel + '-access'} aria-label={title}>
    {!binding && <div className="auth-tabs">{[['password', '密码登录'], ['code', '验证码登录'], ['register', '注册']].map(([key, label]) => <button key={key} type="button" aria-pressed={mode === key} disabled={busy} onClick={() => switchMode(key)}>{label}</button>)}</div>}
    <h2>{title}</h2>
    <p className="muted">{binding ? `验证${LABEL[channel]}后，继续使用当前个人空间和已有记录。`
      : mode === 'code' ? '没有注册过的账号，验证成功后会自动创建个人空间。已有微信记录时，请先微信登录，再在设置里绑定。'
      : mode === 'register' ? '已有微信记录？请先用微信登录，再在设置里绑定，沿用原来的个人空间。'
      : `使用已注册或已绑定的${LABEL[channel]}进入个人空间。`}</p>
    <form onSubmit={submit}>
      <label>{LABEL[channel]}<input required type={channel === 'email' ? 'email' : 'tel'} inputMode={channel === 'email' ? 'email' : 'tel'} autoComplete={channel === 'email' ? 'email' : 'tel-national'}
        maxLength={channel === 'email' ? 254 : 20} value={id} disabled={busy} placeholder={channel === 'email' ? 'you@example.com' : '中国大陆 11 位手机号'}
        onChange={e => { setId(e.target.value); setSentTo(''); setMessage(''); }} /></label>
      {(!needsCode || newPassword) && <label>{mode === 'password' ? '密码' : '设置密码'}<input aria-label={mode === 'password' ? '密码' : '设置密码'} required type="password"
        autoComplete={mode === 'password' ? 'current-password' : 'new-password'} maxLength={64} value={password} disabled={busy} onChange={e => setPassword(e.target.value)} />
        {newPassword && <small>8～64 位，包含大小写字母、数字和符号。</small>}</label>}
      {needsCode && <div className="auth-verification">
        <button type="button" disabled={!ready || busy || !id || remaining > 0 || (newPassword && !password)} onClick={sendCode}>{remaining > 0 ? `${remaining} 秒后可重发` : sentTo ? '重新发送验证码' : '发送验证码'}</button>
        <label>验证码<input required inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} disabled={busy} onChange={e => setCode(e.target.value)} /></label>
      </div>}
      {message && <p role="status">{message}</p>}{error && <p role="alert" className="error">{error}</p>}
      <button className="primary" type="submit" disabled={!ready || busy || (needsCode && !sentTo)}>{busy ? '正在处理…' : binding ? '验证并绑定当前空间' : mode === 'register' ? '验证并创建个人空间' : mode === 'reset' ? '保存密码并登录' : '登录'}</button>
    </form>
    {!binding && mode !== 'reset' && <button type="button" className="auth-link" disabled={busy} onClick={() => switchMode('reset')}>忘记 / 设置密码</button>}
    {onCancel && <button type="button" className="auth-link" disabled={busy} onClick={onCancel}>{binding ? '取消绑定' : '返回微信登录'}</button>}
    <p className="muted auth-provider">验证码、密码和图形验证由腾讯云 CloudBase 身份认证处理。</p>
  </section>;
}
