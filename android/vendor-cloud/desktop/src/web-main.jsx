import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import QRCode from 'qrcode';
import { BookOpenText, NotePencil, CheckCircle, ArchiveBoxIcon as ArchiveBox, ArrowCounterClockwise, CaretRight, Check, CaretDown, GearSix, ShieldCheck, PushPin, DotsSixVertical } from '@phosphor-icons/react';
import AccountAccess from './account-access.jsx';
import { signOutCloudbase, deleteCloudbaseUser } from './cloudbase-client.js';
import LegalLinks from './legal.jsx';
import { JournalSections, DiaryContext, ProposalInbox, ArchiveRecords } from './web-features.jsx';
import { emptyCache, openBrowserStore, synchronize, verifyColumnOrder } from '../../web/sync-client.mjs';
import '../shared/vendor/markdown-it.js';
import './web.css';
import './web-parity.css';
import WebNoteComposer from './web-note-composer.jsx';
import { WebSettings, DiaryOverview } from './web-parity.jsx';
import { inverseTodo } from '../../web/todo-presentation.mjs';
import WebTodoBoard from './web-todo-board.jsx';
import VoiceDiary from './web-voice-diary.jsx';
import { TodoPageTitle } from '../shared/todo-board/frontend/TodoScrollNavigation';

const base = import.meta.env.BASE_URL.replace(/\/$/, '');
const md = new globalThis.markdownit({ html: false, linkify: true, breaks: true });
const store = openBrowserStore(indexedDB);
const uid = () => 'web_' + crypto.randomUUID().replaceAll('-', '');
const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const NavIcon = ({ name }) => { const Icon = { todos: CheckCircle, journal: BookOpenText, diary: NotePencil, archive: ArchiveBox, settings: GearSix }[name]; return <Icon size={21} weight={name === 'todos' ? 'fill' : 'regular'} />; };
const live = row => !row.deletedAt && !row.trashedAt && !row.permanentlyPurgedAt;
const errorText = code => ({
  EMAIL_INVALID: '请填写有效的邮箱地址。', EMAIL_LOGIN_FAILED: '邮箱或密码不正确。',
  EMAIL_BINDING_CONFLICT: '该邮箱已关联另一个账号，请先使用原登录方式进入；本次没有合并或覆盖数据。',
  EMAIL_IDENTITY_INVALID: '邮箱身份尚未核验，请重新进行邮箱验证。',
  EMAIL_CHECK_SUBJECT: '身份校验失败（项目 A），请联系维护人员。', EMAIL_CHECK_STATUS_MISSING: '身份校验失败（项目 B1），请联系维护人员。', EMAIL_CHECK_STATUS: '身份校验失败（项目 B2），请联系维护人员。', EMAIL_CHECK_UNVERIFIED: '身份校验失败（项目 C），请联系维护人员。', EMAIL_CHECK_ADDRESS: '身份校验失败（项目 D），请联系维护人员。', EMAIL_CHECK_SUBJECT_MISMATCH: '身份校验失败（项目 E），请联系维护人员。',
  EMAIL_RATE_LIMITED: '验证操作较频繁，请稍后再试。',
  EMAIL_SEND_COOLDOWN: '邮件发送间隔不足 60 秒，请稍后再试。',
  EMAIL_SEND_DAILY: '该邮箱在 24 小时内已达到发送次数上限，请在首次发送后的 24 小时窗口结束后再试。',
  EMAIL_SEND_IP_LIMIT: '当前网络发送尝试过多，请等待约 10 分钟后重试。',
  EMAIL_SEND_ENV_LIMIT: '测试站的 24 小时邮件发送额度已用完，请稍后再试。',
  REGISTRATION_CLOSED: '当前暂未开放注册。',
  EMAIL_CHALLENGE_INVALID: '验证已过期或已使用，请重新获取验证码。',
  EMAIL_SERVICE_UNAVAILABLE: '邮箱服务暂时无法连接，请稍后重试或使用微信登录。',
  EMAIL_REQUEST_INVALID: '请检查填写内容，重新尝试。', SESSION_INVALID: '登录已过期，请重新登录。未上传内容仍保留在此浏览器。',
  PHONE_INVALID: '请填写中国大陆 11 位手机号。', PASSWORD_WEAK: '密码需 8～64 位，包含大小写字母、数字和符号。',
  PHONE_LOGIN_FAILED: '手机号或密码不正确。', PASSWORD_NOT_SET: '尚未设置密码，请使用验证码登录或设置密码。',
  ACCOUNT_NOT_REGISTERED: '请先注册；已有微信记录时，请先微信登录，再绑定邮箱或手机号。',
  ACCOUNT_ALREADY_REGISTERED: '该账号已注册，请切换到登录或设置密码。',
  PHONE_BINDING_CONFLICT: '这个手机号已关联其他账号，未更改任何空间或记录。',
  CAPTCHA_REQUIRED: '请完成图形验证。', CAPTCHA_INVALID: '图形验证未通过，请获取新图片。', CODE_INVALID: '验证码不正确，请核对后重试。',
  CODE_EXPIRED: '验证码已过期，请重新获取。', PHONE_CHALLENGE_INVALID: '验证已过期或已使用，请重新获取验证码。',
  PHONE_RATE_LIMITED: '验证较频繁，请稍后再试。短信发送间隔至少 60 秒。',
  PHONE_SERVICE_UNAVAILABLE: '手机号服务暂时无法连接，请稍后重试或使用微信登录。',
  FORBIDDEN: '当前账号已没有此空间的访问权限。', CONFLICT: '另一端已经修改这条记录，请同步后重新操作。',
  RECORD_DELETED: '另一端已删除这条记录，已停止覆盖。', RATE_LIMITED: '操作较频繁，请稍后再试。',
  LOGIN_RATE_LIMITED: '二维码生成较频繁，请稍后再试。', SERVICE_UNAVAILABLE: '云端暂时无法连接，原文和待上传内容已保留。',
  CLOUDBASE_TOKEN_INVALID: '登录凭证无效或已过期，请重新登录。', CLOUDBASE_SERVICE_UNAVAILABLE: '登录服务暂时无法连接，请稍后重试或使用微信登录。',
  IDENTITY_UNSUPPORTED: '这个登录账号没有可用的邮箱或手机号，无法进入个人空间。', AUTH_REQUEST_INVALID: '登录请求格式不正确，请刷新页面后重试。',
  LOGIN_SESSION_EXPIRED: '登录页面已过期，请刷新后重试。',
  ACCOUNT_DELETE_BLOCKED: '这个空间还有其他成员，或你还加入了其他空间，暂时不能在网页注销。请先移除成员或退出其他空间。',
  LOGIN_SERVICE_UNAVAILABLE: '微信登录服务暂时无法连接，请稍后重试。', VALIDATION: '内容未通过检查，请检查后重试。' }[code] || `操作未完成（${code || '网络连接失败'}），内容已保留。`);
function Markdown({ text }) { return <div className="markdown" dangerouslySetInnerHTML={{ __html: md.render(String(text || '')) }} />; }

function WebApp() {
  const [recommendationTools, setRecommendationTools] = useState(null);
  const [session, setSession] = useState(null), [csrf, setCsrf] = useState(''), [login, setLogin] = useState(null), [qr, setQr] = useState('');
  const [emailMode, setEmailMode] = useState(false), [bindingEmail, setBindingEmail] = useState(false);  const [favoriteDraft, setFavoriteDraft] = useState(false);
  const [targetDate, setTargetDate] = useState(today), [collapsed, setCollapsed] = useState(false), [undo, setUndo] = useState(null), [dragged, setDragged] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [cache, setCache] = useState(emptyCache), [pending, setPending] = useState([]);
  const [tab, setTab] = useState('todos'), [date, setDate] = useState(today), [text, setText] = useState(''), [filter, setFilter] = useState(''), [original, setOriginal] = useState(null), [account, setAccount] = useState(null);
  const csrfRef = useRef(''), sessionRef = useRef(null), cacheRef = useRef(emptyCache()), flight = useRef(null), lastRefresh = useRef(0), loginRef = useRef(null), pendingRef = useRef([]), generation = useRef(0);
  const draftEpoch = useRef(0);
  const mutationActive = useRef(false);
  const [orderRecord, setOrderRecord] = useState({});
  const orderFlight = useRef(null);
  const scope = value => `${value.userId}:${value.workspaceId}`;
  const orderKey = value => scope(value) + ':personal-column-order:' + JSON.stringify([value.userId, value.workspaceId]);
  function checkSession(epoch) {
    if (epoch !== generation.current || sessionRef.current?.status !== 'authenticated') throw new Error('账号已切换');
  }
  const updateSession = value => { sessionRef.current = value; setSession(value); csrfRef.current = value?.csrfToken || ''; setCsrf(csrfRef.current); };
  async function request(path, data) {
    const epoch = generation.current;
    const response = await fetch(base + path, { method: data === undefined ? 'GET' : 'POST', credentials: 'same-origin',
      headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Mainline-Client': 'web', 'X-CSRF-Token': csrfRef.current },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: AbortSignal.timeout(95000) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(errorText(result.error?.code || result.error)), { status: response.status, code: result.error?.code || result.error });
    if (result.csrfToken && epoch === generation.current) { csrfRef.current = result.csrfToken; setCsrf(result.csrfToken); }
    return result;
  }
  async function call(action, payload = {}, requestId = '') { const result = await request('/api/action', { action, payload, requestId }); return result.data; }
  function flushOrder() {
    const active = sessionRef.current, epoch = generation.current;
    if (active?.status !== 'authenticated') return;
    if (orderFlight.current?.epoch === epoch) {
      orderFlight.current.again = true;
      return orderFlight.current.promise;
    }
    const job = { epoch, again: true };
    orderFlight.current = job;
    const key = orderKey(active);
    job.promise = (async () => {
      while (job.again) {
        job.again = false;
        const record = await store.get(key) || {};
        checkSession(epoch);
        setOrderRecord(record);
        const edit = record.pending;
        if (!edit || !navigator.onLine) continue;
        const reply = await call('todayTodo.reorderColumns', { ...edit, expectedUser: active.userId, expectedWorkspace: active.workspaceId }, uid());
        checkSession(epoch);
        const order = verifyColumnOrder(reply.columnOrder, active.userId, active.workspaceId);
        if (!order.version) throw new Error('云端尚未保存分栏顺序');
        const next = await store.changeOrder(key, current => ({
          ...current, confirmed: (current.confirmed?.version || 0) > order.version ? current.confirmed : order,
          pending: current.pending?.writer === edit.writer && current.pending.sequence === edit.sequence ? null : current.pending
        }));
        checkSession(epoch);
        setOrderRecord(next);
        if (next.pending) job.again = true;
      }
    })().catch(e => { if (epoch === generation.current) setError(e.message); })
      .finally(() => { if (orderFlight.current === job) orderFlight.current = null; });
    return job.promise;
  }
  async function saveOrder(columns, seedOnly) {
    const epoch = generation.current, active = sessionRef.current;
    if (!active || active.userId !== session?.userId || active.workspaceId !== session?.workspaceId) throw new Error('账号已切换');
    checkSession(epoch);
    try {
      const next = await store.changeOrder(orderKey(active), current => {
        if (seedOnly && (current.confirmed?.version || current.pending || cacheRef.current.todoColumnOrder?.version)) return current;
        const writer = current.writer || crypto.randomUUID(), sequence = (current.sequence || 0) + 1;
        return { ...current, writer, sequence, pending: { writer, sequence, columns, seedOnly } };
      });
      checkSession(epoch);
      setOrderRecord(next);
      void flushOrder();
    } catch (e) { if (epoch === generation.current) setError(e.message); throw e; }
  }
  const refresh = useCallback(async (force = true) => {
    const active = sessionRef.current;
    if (!active || active.status !== 'authenticated') return;
    if (!force && mutationActive.current) return;
    if (flight.current) return flight.current;
    if (!force && Date.now() - lastRefresh.current < 15000) return;
    const version = generation.current, key = scope(active);
    flight.current = (async () => {
      setBusy(true);
      try {
        const scopedCall = (action, payload) => {
          if (version !== generation.current) throw new Error('账号已切换');
          return call(action, payload);
        };
        await flushOrder();
        checkSession(version);
        const next = await synchronize({ call: scopedCall, userId: active.userId, workspaceId: active.workspaceId, previous: cacheRef.current,
          save: value => version === generation.current ? store.set(key + ':cache', value) : undefined });
        if (version !== generation.current) return;
        cacheRef.current = next; setCache(next); setError(''); lastRefresh.current = Date.now();
      } catch (e) { if (version === generation.current) setError(e.message); }
      finally { if (version === generation.current) { setBusy(false); flight.current = null; } }
    })();
    return flight.current;
  }, []);
  async function enter(value) {
    const epoch = ++generation.current;
    flight.current = null; lastRefresh.current = 0; mutationActive.current = false;
    setOrderRecord({});
    cacheRef.current = emptyCache(); setCache(cacheRef.current); pendingRef.current = []; setPending([]); setAccount(null);
    setText(''); setUndo(null); updateSession(value); setLogin(null); loginRef.current = null; setEmailMode(false); setBindingEmail(false);
    const key = scope(value), [saved, queued, order] = await Promise.all([store.get(key + ':cache'), store.get(key + ':pending'), store.get(orderKey(value))]);
    const queue = queued || [];
    if (epoch !== generation.current) return;
    setOrderRecord(order || {});
    cacheRef.current = saved || emptyCache(); setCache(cacheRef.current); pendingRef.current = queue; setPending(queue);
    const current = await call('workspace.me');
    if (epoch !== generation.current) return;
    setAccount(current); await refresh();
  }
  useEffect(() => { request('/api/auth/session').then(value => value.status === 'authenticated' ? enter(value) : updateSession(value)).catch(e => { updateSession({ status: 'anonymous' }); setError(e.message); }); }, []);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') void refresh(false); };
    const online = () => { void refresh(true); };
    window.addEventListener('focus', visible); document.addEventListener('visibilitychange', visible); window.addEventListener('online', online);
    return () => { window.removeEventListener('focus', visible); document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', online); };
  }, [refresh]);
  useEffect(() => {
    if (!login) return;
    let timer, stopped = false;
    const poll = async () => {
      if (stopped || document.hidden) return;
      if (Date.parse(login.expiresAt) < Date.now()) { setError('二维码已过期，请重新生成'); return; }
      try {
        const result = await request('/api/auth/qr/poll', {});
        if (stopped) return;
        if (result.status === 'authenticated') { await enter(result); return; }
        timer = setTimeout(poll, Math.max(3000, result.retryAfterMs || 10000));
      } catch (e) { if (!stopped) setError(e.message); }
    };
    const resume = () => { clearTimeout(timer); if (!document.hidden) timer = setTimeout(poll, 3000); };
    timer = setTimeout(poll, login.retryAfterMs || 3000); document.addEventListener('visibilitychange', resume);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
  }, [login]);
  useEffect(() => {
    if (session?.status !== 'authenticated') return;
    let canceled = false;
    const epoch = draftEpoch.current;
    store.get(scope(session) + ':draft:' + tab + ':' + date).then(value => { if (!canceled && draftEpoch.current === epoch) setText(value || ''); }).catch(e => setError(e.message));
    return () => { canceled = true; };
  }, [tab, date, session?.userId, session?.workspaceId]);
  async function draft(value) { draftEpoch.current++; setText(value); try { await store.set(scope(session) + ':draft:' + tab + ':' + date, value); } catch (e) { setError(e.message); } }
  async function loginStart() {
    setBusy(true); setError('');
    try { const value = await request('/api/auth/qr', {}); loginRef.current = value; setQr(value.qrDataUrl || await QRCode.toDataURL(value.loginUrl, { width: 280, margin: 2 })); setLogin(value); }
    catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  async function saveQueue(queue, epoch) {
    checkSession(epoch);
    await store.set(scope(sessionRef.current) + ':pending', queue);
    checkSession(epoch); pendingRef.current = queue; setPending(queue);
  }
  async function send(operation, epoch) {
    checkSession(epoch);
    const result = await call(operation.action, operation.payload, operation.requestId);
    checkSession(epoch);
    await saveQueue(pendingRef.current.filter(item => item.requestId !== operation.requestId), epoch);
    if (operation.draftKey && await store.get(operation.draftKey) === operation.draftContent) {
      await store.set(operation.draftKey, '');
      checkSession(epoch);
      if (operation.draftKey === scope(sessionRef.current) + ':draft:' + tab + ':' + date) { draftEpoch.current++; setText(''); }
    }
    return result;
  }
  async function organizeSaved(action, payload, first, epoch) {
    let result = first;
    // Continue actual unfinished work only after a user action. No idle timer,
    // automatic model retries or duplicate concurrent organization requests.
    for (let part = 0; part < 8; part++) {
      checkSession(epoch);
      if (!result) result = await call(action, payload, uid());
      checkSession(epoch);
      const job = result.organizationJob;
      if (result.stale) throw new Error('另一端已经更新原文，请同步后再继续整理。');
      if (job?.status === 'failed') throw new Error('原文已上传，AI 整理暂未完成。可点“继续 / 重试整理”，不会重复添加原文。');
      if (!result.organizationPending || job?.status === 'complete') return;
      if (job?.status === 'running' || Number(job?.retryAfter || 0) > Date.now()) throw new Error('原文已上传，整理任务正在处理。稍后可点“继续 / 重试整理”。');
      result = null; payload = { ...payload, retry: false };
    }
    throw new Error('原文已上传，长文尚有待整理段落。请点“继续 / 重试整理”接着处理。');
  }
  async function mutate(action, payload, { clearDraft = false, organize = false, undoing = false, returnResult = false } = {}) {
    if (busy || mutationActive.current) return false;
    const epoch = generation.current;
    mutationActive.current = true;
    setBusy(true); setError('');
    const before = payload.todoId ? cacheRef.current.records.daily_tasks[payload.todoId] : null;
    const draftKey = scope(sessionRef.current) + ':draft:' + tab + ':' + date;
    const previous = clearDraft && pendingRef.current.find(item => item.action === action && item.draftKey === draftKey && item.draftContent === text);
    const operation = previous || { action, payload, organize, requestId: uid(), createdAt: new Date().toISOString(),
      ...(clearDraft ? { draftKey, draftContent: text } : {}) };
    try {
      if (!previous) await saveQueue([...pendingRef.current, operation], epoch);
      const saved = await send(operation, epoch);
      checkSession(epoch);
      // Save original first, then organize separately. Failure cannot undo save.
      if (organize) {
        const journal = action === 'journal.create';
        await organizeSaved(journal ? 'journal.organizationStep' : 'diary.organizationStep', journal ? { entryId: saved.id } : { date: payload.date }, null, epoch);
      }
      if (action.endsWith('.organizationStep')) await organizeSaved(action, payload, saved, epoch);
      checkSession(epoch);
      await refresh();
      checkSession(epoch);
      const after = payload.todoId ? cacheRef.current.records.daily_tasks[payload.todoId] : null;
      setUndo(undoing ? null : inverseTodo(action, payload, before, after));
      return returnResult ? saved : true;
    } catch (e) { if (epoch === generation.current) await refresh(); if (epoch === generation.current) setError(e.message); return false; }
    finally { if (epoch === generation.current) { mutationActive.current = false; setBusy(false); } }
  }
  async function retry() {
    if (mutationActive.current) return;
    const epoch = generation.current;
    mutationActive.current = true;
    setBusy(true); setError('');
    try {
      for (const operation of [...pendingRef.current]) {
        const saved = await send(operation, epoch);
        if (operation.organize) await organizeSaved(operation.action === 'journal.create' ? 'journal.organizationStep' : 'diary.organizationStep', operation.action === 'journal.create' ? { entryId: saved.id } : { date: operation.payload.date }, null, epoch);
        if (operation.action.endsWith('.organizationStep')) await organizeSaved(operation.action, operation.payload, saved, epoch);
      }
      checkSession(epoch); await refresh();
    } catch (e) { if (epoch === generation.current) await refresh(); if (epoch === generation.current) setError(e.message); }
    finally { if (epoch === generation.current) { mutationActive.current = false; setBusy(false); } }
  }
  async function logout() {
    if ((pending.length || orderRecord.pending) && !confirm('还有未上传内容，将保留在本浏览器当前账号下。确定退出吗？')) return;
    try {
      await request('/api/auth/logout', {}); await signOutCloudbase(); generation.current++;
      updateSession({ status: 'anonymous', capabilities: sessionRef.current?.capabilities });
      flight.current = null; mutationActive.current = false; setBusy(false);
      pendingRef.current = []; setPending([]); cacheRef.current = emptyCache(); setCache(cacheRef.current); setText(''); setAccount(null);
    }
    catch (e) { setError(e.message); }
  }
  async function deleteAccount(confirmText, password = '') {
    if (busy || mutationActive.current) return false;
    const active = sessionRef.current;
    mutationActive.current = true; setBusy(true); setError('');
    try {
      await call('account.delete', { confirmText }, uid());
      generation.current++;
      const notes = [];
      // The notebook data is gone; also remove the CloudBase login itself when the password was given.
      if (password) { try { await deleteCloudbaseUser(active?.capabilities?.cloudbase, password); } catch (e) { notes.push('笔记数据已删除，但登录账号未能注销：' + e.message); } }
      await signOutCloudbase();
      try { await store.clearPrefix(scope(active) + ':'); } catch (e) { notes.push(e.message); }
      if (notes.length) setError(notes.join(' '));
      pendingRef.current = []; setPending([]);
      cacheRef.current = emptyCache(); setCache(emptyCache()); setText(''); setAccount(null); setTab('todos');
      updateSession({ status: 'anonymous', capabilities: active?.capabilities });
      return true;
    } catch (e) { setError(e.message); return false; }
    finally { mutationActive.current = false; setBusy(false); }
  }
  async function exportData() {
    const contents = JSON.stringify({ exportedAt: new Date().toISOString(), ...cache.records, pending }, null, 2);
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = '主线笔记-导出.json'; link.click(); URL.revokeObjectURL(url);
  }
  const collections = Object.fromEntries(Object.entries(cache.records).map(([k, v]) => [k, Object.values(v).filter(live)]));
  const todos = collections.daily_tasks.filter(x => x.date === today() && x.status === 'planned');
  function changeTab(next) { window.scrollTo(0,0); setText(''); setTab(next); if (next === 'todos') setDate(today()); }
  const journals = collections.captures.sort((a, b) => String(b.journalDate || b.occurredAt).localeCompare(String(a.journalDate || a.occurredAt)));
  const days = collections.day_records.sort((a, b) => b.date.localeCompare(a.date));
  const day = days.find(x => x.date === date);
  const accountName = account?.workspaces?.find(x => x.id === session?.workspaceId)?.name || '个人空间';
  return <>
    {bindingEmail && <div className="modal-backdrop"><section><AccountAccess channel="email" config={session?.capabilities?.cloudbase} request={request} onDone={enter} binding onCancel={() => setBindingEmail(false)} /></section></div>}
    {session?.status !== 'authenticated' ? <main className="login"><div className="brand-icon"><BookOpenText size={27} /></div><p className="eyebrow">主线笔记 · 网页测试版</p><h1>你的记录，<br />随时接着写。</h1><p>今日待办、灵光一现、今日小记。<br />与手机和 Windows 共享同一个个人空间。</p>{!emailMode && qr && login ? <><img className="qr" src={qr} alt="主线笔记网页登录二维码" /><p>打开「主线随行笔记」小程序，<br /><strong>在账号页点「扫码登录电脑」</strong>，扫描这里的二维码并确认。</p><small>首次使用请先在小程序创建个人空间。</small></> : null}{emailMode ? <AccountAccess channel="email" config={session?.capabilities?.cloudbase} request={request} onDone={enter} onCancel={() => setEmailMode(false)} /> : <button className="primary" disabled={busy} onClick={loginStart}>{busy ? '正在准备…' : login ? '重新生成二维码' : '使用微信身份登录'}</button>}<p>{!emailMode && session?.capabilities?.email && <button disabled={busy} onClick={() => { setLogin(null); loginRef.current = null; setEmailMode(true); }}>邮箱登录 / 注册</button>}</p>{!emailMode && <p className="muted">手机号登录暂不支持。</p>}<p className="muted">无需填写服务器、邀请码或模型密钥</p>{!session && <p>正在检查登录状态…</p>}{error && <p role="alert" className="error">{error}</p>}<LegalLinks /></main> : <div className={"web-shell" + (collapsed ? " sidebar-collapsed" : "")}>
      <aside><div className="brand"><button className="brand-icon" aria-label="返回今日待办" onClick={()=>changeTab('todos')}><BookOpenText size={23}/></button><div className="brand-copy"><strong>主线笔记</strong><small>网页测试版</small></div><button className="collapse-toggle" aria-label={collapsed?'展开侧边栏':'收起侧边栏'} onClick={()=>setCollapsed(!collapsed)}>{collapsed?<CaretRight/>:<CaretDown/>}</button></div>
      <nav aria-label="主要导航">{[['todos','今日待办','今天要完成'],['journal','灵光一现','记录与确认'],['diary','今日小记','回想今天做了什么'],['archive','数据档案','查找原始来源']].map(([key,title,sub])=><button key={key} aria-label={title} title={title} className={tab===key?'selected':''} disabled={busy} onClick={()=>changeTab(key)}><span><NavIcon name={key}/></span><div>{title}<small>{sub}</small></div>{key==='todos'&&todos.length>0&&<span className="nav-count">{todos.length}</span>}</button>)}</nav>
      <div className="source-status"><small>记录来源</small><div><i/><span><strong>云端个人空间</strong><small>{accountName}</small></span></div><div><i/><span><strong>本地草稿</strong><small>{pending.length ? `${pending.length} 项等待上传` : '原文先保存，再同步'}</small></span></div></div>
      <button className={'settings-nav'+(tab==='settings'?' selected':'')} aria-label="设置与连接" title="设置与连接" onClick={()=>changeTab('settings')}><GearSix size={20}/><span>设置与连接</span></button><div className="privacy-note"><ShieldCheck size={18}/><small>原始记录保留，跨端接着写</small></div></aside>
      <div className="web-main"><header><span className="breadcrumb">主线笔记 <CaretRight size={14} /><strong>{tab !== 'todos' ? {journal:'灵光一现',diary:'今日小记',archive:'数据档案',settings:'设置与连接'}[tab] : <>{date === today() ? "今天 · " : ""}{date.replace(/^(\d+)-(\d+)-(\d+)$/, (_, y, m, d) => `${y}年${Number(m)}月${Number(d)}日`)}</>}</strong></span><div className="header-actions"><button disabled={busy} onClick={() => refresh()}><ArrowCounterClockwise size={17} />{busy ? "正在同步…" : "同步刷新"}</button><button disabled={busy || !undo} title="撤销最近一次完成、撤回完成或置顶操作；其他修改保留原文或可在回收站恢复" onClick={()=>undo && mutate(undo.action,undo.payload,{undoing:true})}><ArrowCounterClockwise size={17}/>撤销</button>{pending.length === 0 && lastRefresh.current > 0 && <span className="saved-pill"><Check size={14} />已同步</span>}</div></header><main className={"content content-" + tab}>{tab !== 'settings' && <div className="page-heading"><div><p className="eyebrow"><NavIcon name={tab} />{{todos:'今日待办',journal:'记录与留存',diary:'记录今天的感悟',archive:'查找原始来源'}[tab]}</p>{tab === 'todos' ? <TodoPageTitle /> : <h1>{{ journal: '灵光一现', diary: '今日小记', archive: '数据档案' }[tab]}</h1>}</div>{tab === "todos" ? <span className="todo-heading-actions"><span className="todo-recommend-slot" ref={setRecommendationTools} /><span className="todo-total">{todos.length} 项待完成</span></span> : <input aria-label="记录日期" disabled={busy} type="date" value={date} onChange={e => setDate(e.target.value || today())} />}</div>}
      <details className="sync-details"><summary>同步状态</summary><div role="status" className="sync-status">{cache.syncedAt ? `已接收云端内容 · ${new Date(cache.syncedAt).toLocaleTimeString('zh-CN')}` : '正在获取完整历史记录'} · 同一空间与手机、电脑互通</div></details>
      {error && <p role="alert" className="error">{error}</p>}{pending.length > 0 && <div className="pending"><span>{pending.length} 项等待上传，原文已保留在本浏览器</span><button onClick={retry} disabled={busy}>重试上传</button><details><summary>查看未上传内容</summary>{pending.map(x => <pre key={x.requestId}>{x.payload.content || JSON.stringify(x.payload)}</pre>)}</details></div>}
      {tab === 'diary' && <VoiceDiary key={JSON.stringify([scope(session),date])} date={date} user={session.userId} workspace={session.workspaceId} store={store} call={call} busy={busy}
        organize={day=>mutate('diary.organizationStep',{date:day,retry:true,expectedUser:session.userId,expectedWorkspace:session.workspaceId})}/>}
      {tab === 'journal' && <div className="composer-heading"><small>随手记录</small><h2>记一笔</h2></div>}{tab === 'diary' && <div className="composer-heading"><strong>我还想直接记下</strong><small>原文会保存，AI 轻整理后写进小记。</small></div>}
      {['journal','diary'].includes(tab) && <section className="composer"><textarea aria-label="记录内容" value={text} onChange={e => draft(e.target.value)} placeholder={tab === 'journal' ? '一个念头、一段记录，或者一份清单…' : '今天发生了什么？此刻有什么感受？按你的方式写下来，原文会一直保留。'} /><div className="composer-footer"><span>支持 Markdown · 原文保留</span>{tab === 'journal' && <button type="button" aria-pressed={favoriteDraft} onClick={() => setFavoriteDraft(!favoriteDraft)}>{favoriteDraft ? '★ 直接收藏' : '☆ 普通笔记'}</button>}{tab === 'journal' && <label className="import">导入 Markdown<input type="file" accept=".md,.txt" onChange={async e => { const file = e.target.files?.[0]; if (file) await draft(await file.text()); }} /></label>}{tab === 'journal' && <button disabled={busy || !text.trim()} onClick={()=>mutate('journal.create',{content:text,date,source:'manual',deferOrganization:true,favorite:favoriteDraft},{clearDraft:true})}>只记下来</button>}<button className="primary" disabled={busy || !text.trim()} onClick={() => mutate(tab === 'journal' ? 'journal.create' : 'diary.appendInput', { content: text, date, source: 'manual', ...(tab === 'journal' ? { deferOrganization: true, favorite: favoriteDraft } : {}), ...(tab === 'diary' ? { inputId: uid() } : {}) }, { clearDraft: true, organize: true })}>{tab === 'journal' ? '记下并整理' : 'AI 整理并写入'}</button></div></section>}
      {tab === 'todos' && <WebTodoBoard key={scope(session)} scope={scope(session)} day={today()} items={collections.daily_tasks} tasks={collections.tasks}
        refreshRecords={async () => {
          const previous = cacheRef.current;
          await refresh();
          return cacheRef.current !== previous;
        }}
        controlsTarget={recommendationTools} visibilityKey={JSON.stringify([session.userId, session.workspaceId, 'todo-recommendations-visible'])}
        catalog={cache.todoColumns || []} saveOrder={saveOrder} pendingOrder={orderRecord.pending}
        order={(orderRecord.confirmed?.version || 0) > (cache.todoColumnOrder?.version || 0) ? orderRecord.confirmed : cache.todoColumnOrder}
        saveCatalog={columns => { if (sessionRef.current?.userId === session.userId && sessionRef.current?.workspaceId === session.workspaceId) {
          const merged = new Map((cacheRef.current.todoColumns || []).map(column => [column.id, column]));
          for (const column of columns) {
            if (!merged.has(column.id) || column.updatedAt > merged.get(column.id).updatedAt) merged.set(column.id, column);
          }
          cacheRef.current = { ...cacheRef.current, todoColumns: [...merged.values()] }; setCache(cacheRef.current);
        } }}
        text={text} draft={draft} targetDate={targetDate} setTargetDate={setTargetDate} busy={busy} mutate={mutate}
        renderItem={(item, options) => <Todo key={item.id} item={item} mutate={mutate} busy={busy} call={call} draftScope={scope(session)}
          picker={options?.picker} dragged={dragged} onDrag={options ? setDragged : undefined}
          onMove={options?.onMove && ((from,to) => { setDragged(''); return options.onMove(from,to); })} />} />}
      {tab === 'journal' && <JournalSections key={scope(session)} items={journals} days={days} date={date} query={filter} setQuery={setFilter} mutate={mutate} busy={busy} Markdown={Markdown} setOriginal={setOriginal} />}
      {tab === 'diary' && <><div className="diary-refresh"><button disabled={busy || !day} onClick={()=>mutate('diary.organizationStep',{date,retry:true})}>AI 更新小记</button></div><DiaryOverview day={day} date={date} todos={collections.daily_tasks} Markdown={Markdown} setOriginal={setOriginal}/><DiaryContext items={collections.daily_tasks} date={date}/><details className="history"><summary>往日小记 · {days.length} 天</summary>{days.map(x=><button className="history-day" key={x.id} onClick={()=>setDate(x.date)}>{x.date}<span>{String(x.summary || x.manualInputs?.[0]?.content || '').slice(0,70)}</span></button>)}</details></>}
      {tab === 'settings' && <WebSettings session={session} accountName={accountName} pending={pending} cache={cache} refresh={()=>refresh()} busy={busy} exportData={exportData} logout={logout} deleteAccount={deleteAccount} bindEmail={()=>setBindingEmail(true)}/>}
      {tab === 'archive' && <><p>原文、整理稿和历史记录保存在同一个个人空间。灵光一现的历史独立于小记日期。</p><div className="stats">{[['待办', collections.daily_tasks.length], ['灵光一现', collections.captures.length], ['今日小记', days.length]].map(([name,n]) => <section key={name}><strong>{n}</strong><span>{name}</span></section>)}</div><ArchiveRecords collections={collections} Markdown={Markdown} setOriginal={setOriginal} /><button onClick={exportData}>导出已接收记录和待上传内容</button><Trash call={call} mutate={mutate} busy={busy} /></>}
      </main>{tab==='journal'&&<ProposalInbox key={scope(session)} call={call} mutate={mutate} busy={busy} Markdown={Markdown}/>}</div></div>}
    {original !== null && <div className="modal-backdrop" onClick={() => setOriginal(null)}><section role="dialog" aria-modal="true" aria-label="原文记录" onClick={e => e.stopPropagation()}><button className="close" onClick={() => setOriginal(null)}>关闭</button><h2>原文记录</h2><pre>{original}</pre><button onClick={async()=>{try{await navigator.clipboard.writeText(original);}catch{setError('复制失败，请选择原文手动复制。');}}}>复制原文</button></section></div>}
  </>;
}

function Todo({ item, mutate, busy, call, draftScope, dragged, onDrag, onMove, picker }) {
  const [previews, setPreviews] = useState({}), [photoError, setPhotoError] = useState('');
  async function preview() {
    const references = (item.comments || []).filter(live).flatMap(comment => (comment.attachments || []).filter(live).filter(x => x.fileID).map(attachment => ({ todoId: item.id, attachmentId: attachment.id, fileID: attachment.fileID })));
    if (references.length) { try { setPhotoError(''); const result = await call('attachment.previews', { references }); setPreviews(result); if (result.files?.some(x => !x.url)) setPhotoError('部分照片暂时无法读取，原引用已保留。'); } catch (e) { setPhotoError(e.message); } }
  }
  return <article id={onDrag ? 'today-todo-' + item.id : undefined} tabIndex={onDrag ? -1 : undefined} data-todo-id={item.id} onDragOver={e=>{if(onMove)e.preventDefault();}} onDrop={e=>{e.preventDefault();if(onMove)void onMove(dragged,item.id);}} className={'todo ' + (item.pinned ? 'pinned' : '') + (dragged===item.id ? ' dragging' : '')}><div className="todo-row">{onDrag&&<button className="drag-handle" aria-label={`拖动排序 ${item.title}`} disabled={busy || !onMove} draggable={!busy && Boolean(onMove)} onDragStart={e=>{onDrag(item.id);e.dataTransfer.setData("text/plain",item.id);}} onDragEnd={()=>onDrag('')}><DotsSixVertical size={18}/></button>}<button aria-label={item.status === 'done' ? '重新打开待办' : '完成待办'} className="check" disabled={busy || (item.status === 'done' && item.date !== today())} onClick={() => mutate(item.status === 'done' ? 'todayTodo.reopen' : 'todayTodo.complete', { todoId: item.id, baseVersion: item.version })}>{item.status === 'done' ? <Check size={16} /> : ''}</button><div><small>{item.status === 'done' ? `完成 ${String(item.completedAt || item.date).slice(0,10)}` : item.date === today() ? '今日' : item.date}{item.carriedFromId ? ' · 顺延' : ''}</small> {picker}<h3>{item.title}</h3>{item.description && item.description !== item.title && <p className="muted">{item.description}</p>}</div><div className="actions">{item.status === 'planned' && item.date === today() && <button disabled={busy} onClick={() => mutate('todayTodo.setPin', { todoId: item.id, pinned: !item.pinned, baseVersion: item.version })}><PushPin size={14} weight={item.pinned?'fill':'regular'}/>{item.pinned ? '已置顶' : '置顶'}</button>}{item.status !== 'done' && <button disabled={busy} onClick={() => mutate('todayTodo.defer', { todoId: item.id, baseVersion: item.version })}>明天</button>}<button disabled={busy} onClick={() => { if (confirm('将这条待办移到回收站？')) mutate('todayTodo.delete', { todoId: item.id, baseVersion: item.version }); }}>移除</button></div></div><details onToggle={e => { if (e.currentTarget.open) preview(); }}><summary>笔记 {(item.comments || []).filter(live).length || ''}</summary>{(item.comments || []).filter(live).map(comment => <div className="comment" key={comment.id}><Markdown text={comment.content || comment.rawContent} />{(comment.attachments || []).filter(live).map(att => { const url = previews.files?.find?.(x => x.attachmentId === att.id)?.url; return url ? <a key={att.id} href={url} target="_blank" rel="noreferrer"><img alt={att.fileName || '笔记照片'} src={url} /></a> : <span key={att.id}>{photoError ? '照片暂不可用' : '照片加载中'}</span>; })}<button disabled={busy} onClick={() => mutate('todayTodo.commentDelete', { todoId: item.id, commentId: comment.id, baseVersion: item.version })}>删除笔记</button></div>)}<>{photoError && <p className="error">{photoError}<button onClick={preview}>重新加载照片</button></p>}</><WebNoteComposer item={item} store={store} draftScope={draftScope} call={call} mutate={mutate} busy={busy}/></details></article>;
}
function Trash({ call, mutate, busy }) {
  const [items, setItems] = useState([]), [error, setError] = useState('');
  return <details className="history" onToggle={async e => { if (e.currentTarget.open) try { setItems((await call('trash.list')).items || []); } catch (e) { setError(e.message); } }}><summary>回收站</summary>{error && <p>{error}</p>}{items.map(item => <div key={item.id}><span>{item.title || item.date || item.id}</span><button disabled={busy} onClick={async () => { if(await mutate('trash.restore', { id: item.id, entityType: item.entityType, baseVersion: item.version, expectedTrashedAt: item.trashedAt })) setItems(rows=>rows.filter(row=>row.id!==item.id)); }}>恢复</button></div>)}</details>;
}
createRoot(document.getElementById('root')).render(<WebApp />);
