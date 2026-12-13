import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import QRCode from 'qrcode';
import { BookOpenText, NotePencil, CheckCircle, ArchiveBoxIcon as ArchiveBox, Check, GearSix, PushPin, DotsThree, CalendarBlank, ArrowClockwise, CaretLeft, CaretRight, Sparkle } from '@phosphor-icons/react';
import AccountAccess from './cloud-email.jsx';
import {useMobileWechat} from './mobile-wechat.jsx';
import { signOutCloudbase, deleteCloudbaseUser } from '@notebook-ui/cloudbase-client.js';
import LegalLinks from '@notebook-ui/legal.jsx';
import { JournalSections, CompletedHistory, DiaryContext, ProposalInbox, ArchiveRecords } from '@notebook-ui/web-features.jsx';
import WebTodoBoard from '@notebook-ui/web-todo-board.jsx';
import { TodoPageTitle } from '@notebook-shared/todo-board/frontend/TodoScrollNavigation';
import { submitTodoOnCtrlEnter } from '@notebook-shared/todo-board/frontend/todoSubmitShortcut';
import { emptyCache, openBrowserStore, synchronize, verifyColumnOrder } from '@notebook-cloud/sync-client.mjs';
import '@notebook-shared/vendor/markdown-it.js';
import '@notebook-ui/web.css';
import '@notebook-ui/web-parity.css';
import WebNoteComposer from '@notebook-ui/web-note-composer.jsx';
import VoiceDiary from '@notebook-ui/web-voice-diary.jsx';
import {voiceUploadOrigin} from './voice-target.mjs';
import {uploadAndroidVoice} from './voice-upload.mjs';
import './voice-diary.css';
import { WebSettings, DiaryOverview } from '@notebook-ui/web-parity.jsx';
import { compareTodos, reorderPayload, inverseTodo } from '@notebook-cloud/todo-presentation.mjs';

import {AccountGate, ownerOf, pendingKey, removedSession, validatePage} from './cloud-session.mjs';
import {NotebookTop,NotebookNav} from './notebook-chrome.jsx';
import {SaveNotice, savedMessage, syncMessage, useSaveNotice} from './save-feedback';
import {useCloudColumns,assignCreatedColumn} from './cloud-columns.jsx';
import {ColumnPicker,TodoColumnBar} from '@notebook-shared/todo-board/frontend/TodoColumns';
import '@notebook-shared/todo-board/frontend/todo-columns.css';
import './cloud-mobile.css';
import './phone-capture.css';
import './mobile-polish.css';
import {JournalCardActions, dismissJournalSheet} from './JournalCardActions';
import {flushNativeCookies, useMobilePreferences} from './mobile-prefs.mjs';
import {AUTO_COLUMN, NONE_COLUMN, inferTodoColumnLocal, normalizeCloudColumn} from './smart-column-match.mjs';
import {MobileConfirmSheet, MobileFab, MobilePreferencesCard, MobileQuickAddSheet, MobileTodoActionSheet} from './MobileSheets.jsx';
import {DiaryEditorialView} from './DiaryEditorialView.jsx';
const base = '/mainline-test';
const md = new globalThis.markdownit({ html: false, linkify: true, breaks: true });
const store = openBrowserStore(indexedDB);
const guestUrl = 'https://notes-preview.invalid/index.html';
const uid = () => 'web_' + crypto.randomUUID().replaceAll('-', '');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const addOneDay = (dayStr) => {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
};
const formatTodosDate = () => {
  const now = new Date();
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
};
const haptic = (ms = 8) => { try { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(ms); } catch {} };
function shiftDay(dayStr, delta) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
function shortDateLabel(dayStr, todayStr) {
  if (dayStr === todayStr) return '今天 · ' + dayStr.slice(5).replace('-', '/');
  const [y, m, d] = String(dayStr).split('-').map(Number);
  return `${m}月${d}日`;
}
function MobileDateStepper({ value, todayStr, disabled, onChange }) {
  return (
    <div className="mobile-date-stepper" role="group" aria-label="切换记录日期">
      <button type="button" aria-label="前一天" disabled={disabled} onClick={() => onChange(shiftDay(value, -1))}>
        <CaretLeft size={15} weight="bold" />
      </button>
      <label className="mobile-date-label">
        <span>{shortDateLabel(value, todayStr)}</span>
        <input aria-label="记录日期" disabled={disabled} type="date" value={value} onChange={e => onChange(e.target.value || todayStr)} />
      </label>
      <button type="button" aria-label="后一天" disabled={disabled || value >= todayStr} onClick={() => onChange(shiftDay(value, 1))}>
        <CaretRight size={15} weight="bold" />
      </button>
    </div>
  );
}
function applyOptimisticCache(currentCache, action, payload, dayStr) {
  const daily = currentCache?.records?.daily_tasks;
  if (!daily || !payload?.todoId || !daily[payload.todoId]) return null;
  const item = daily[payload.todoId];
  const nowIso = new Date().toISOString();
  let patched = null;
  if (action === 'todayTodo.complete') {
    patched = { ...item, status: 'done', completedAt: nowIso, updatedAt: nowIso };
  } else if (action === 'todayTodo.reopen') {
    patched = { ...item, status: 'planned', completedAt: '', updatedAt: nowIso };
  } else if (action === 'todayTodo.setPin') {
    patched = { ...item, pinned: Boolean(payload.pinned), pinnedAt: payload.pinned ? nowIso : '', updatedAt: nowIso };
  } else if (action === 'todayTodo.assignColumn') {
    patched = { ...item, todoColumn: payload.todoColumn || null, columnAssignedAt: nowIso, updatedAt: nowIso };
  } else if (action === 'todayTodo.defer') {
    patched = { ...item, date: addOneDay(dayStr), updatedAt: nowIso };
  } else if (action === 'todayTodo.delete') {
    patched = { ...item, trashedAt: nowIso, updatedAt: nowIso };
  }
  if (!patched) return null;
  return {
    ...currentCache,
    records: {
      ...currentCache.records,
      daily_tasks: { ...daily, [payload.todoId]: patched },
    },
  };
}
const NavIcon = ({ name }) => { const Icon = { todos: CheckCircle, journal: BookOpenText, diary: NotePencil, archive: ArchiveBox, settings: GearSix }[name]; return <Icon size={21} weight={name === 'todos' ? 'fill' : 'regular'} />; };
const live = row => !row.deletedAt && !row.trashedAt && !row.permanentlyPurgedAt;
const errorText = code => ({
  WX_MOBILE_NOT_CONFIGURED:'移动应用微信登录尚未开通，可先用已绑定的邮箱登录。',
  WX_MOBILE_LINK_REQUIRED:'这个微信尚未关联已有笔记。请先用原来登录电脑的小程序验证一次。',
  WX_MOBILE_BIND_CONFLICT:'这个微信已关联其他笔记账号。请使用原来的微信或邮箱登录。',
  WX_MOBILE_STATE_INVALID:'这次授权不属于当前登录，请重新授权。',WX_MOBILE_ALREADY_SIGNED_IN:'请先退出当前账号，再切换微信账号。',
  WX_MOBILE_EXCHANGE_FAILED:'微信授权凭证已过期或已使用，请重新授权。',WX_MOBILE_PROVIDER_UNAVAILABLE:'暂时无法连接微信，请重新授权。',
  WX_CODE_NOT_CONFIGURED:'普通微信扫码尚待开通。可使用已绑定邮箱，或选择小程序内扫码。',WX_IP_NOT_ALLOWED:'微信要求先将云函数出口 IP 加入小程序后台白名单。',WX_APP_CREDENTIALS_INVALID:'微信制码服务的应用凭证无效。',WX_CODE_PERMISSION:'微信尚未授予此应用生成小程序码的权限。',WX_CONFIRMATION_PAGE_UNAVAILABLE:'微信体验版里没有找到登录确认页。',WX_CODE_UNAVAILABLE:'暂时无法向微信获取小程序码，请稍后重试。',
  MINI_PROGRAM_NOT_VERIFIED:'小程序完成主体认证后才能使用微信「扫一扫」登录。你可以先用已绑定的邮箱登录，或在「其他登录方式」中选择小程序内扫码。',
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

async function transport(path, data, csrf, signal) {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  signal.addEventListener('abort',cancel,{once:true});
  const timer = setTimeout(cancel,45000);
  try {
    if (!navigator.onLine) throw Object.assign(new Error('已离线'),{code:'OFFLINE'});
    const endpoint=path==='/android-wechat-code'?path:base+path;
    const response = await fetch(endpoint, {method:data===undefined?'GET':'POST', credentials:'same-origin',cache:'no-store',
      redirect:'error', headers:data===undefined?{}:{'Content-Type':'application/json','X-Mainline-Client':'web','X-CSRF-Token':csrf},
      ...(data===undefined?{}:{body:JSON.stringify(data)}),signal:stop.signal});
    const result = await response.json();
    if (!response.ok || result.ok === false) {
      const code = result.error?.code || result.error;
      const detail = code==='WX_CODE_PERMISSION' && result.reason==='MINI_PROGRAM_NOT_VERIFIED' ? result.reason : code;
      throw Object.assign(new Error(errorText(detail)),{status:response.status,code});
    }
    return result;
  } catch(e) {
    if (signal.aborted) throw removedSession();
    if (e.code && e.status) throw e;
    throw Object.assign(new Error('暂时连不上服务器，已保存的内容会在重新联网后同步。'),{code:'OFFLINE'});
  } finally {clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}
const gate = new AccountGate(localStorage,transport);
function WebApp() {
  const [prefs, updatePrefs] = useMobilePreferences();
  const [currentDay, setCurrentDay] = useState(today);
  const currentDayRef = useRef(currentDay);
  const [session, setSession] = useState(null), [login, setLogin] = useState(null), [qr, setQr] = useState('');
  const [emailMode, setEmailMode] = useState(false), [bindingEmail, setBindingEmail] = useState(false); const [favoriteDraft, setFavoriteDraft] = useState(false);
  const [targetDate, setTargetDate] = useState(today), [undo, setUndo] = useState(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [cache, setCache] = useState(emptyCache), [pending, setPending] = useState([]);
  const [tab, setTab] = useState('todos'), [date, setDate] = useState(today), [text, setText] = useState(''), [filter, setFilter] = useState(''), [original, setOriginal] = useState(null), [account, setAccount] = useState(null);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [todoSearchOpen, setTodoSearchOpen] = useState(false);
  const [sortSheetOpen, setSortSheetOpen] = useState(false);
  const [currentSortOrder, setCurrentSortOrder] = useState('original');
  const [activeBoardFilter, setActiveBoardFilter] = useState('*');
  const [boardColumns, setBoardColumns] = useState([]);
  const [actionSheetItem, setActionSheetItem] = useState(null);
  const [confirmReq, setConfirmReq] = useState(null);
  const [imeOpen, setImeOpen] = useState(false);
  const [pullPx, setPullPx] = useState(0);
  const pullTouchRef = useRef({ active: false, startY: 0, startX: 0, dist: 0 });
  const lastBackTapRef = useRef(0);
  const scrollContainerRef = useRef(null);
  const sessionRef = useRef(null), cacheRef = useRef(emptyCache()), lastRefresh = useRef(0), loginRef = useRef(null), pendingRef = useRef([]), generation = useRef(0);
  const [recommendationTools, setRecommendationTools] = useState(null);
  const [orderRecord, setOrderRecord] = useState({});
  const orderFlight = useRef(null);
  const orderKey = value => ownerOf(value) + ':personal-column-order:' + JSON.stringify([value.userId, value.workspaceId]);
  const draftEpoch = useRef(0);
  const mutationActive = useRef(false);
  const scope = ownerOf;
  const syncing = useRef(null), wake = useRef(null), retryTimer = useRef(0), retryCount = useRef(0);
  const [offline, setOffline] = useState(!navigator.onLine);
  const nativeWechat=useMobileWechat({session,request,enter,setError});
  const [linkOwner,setLinkOwner]=useState('');
  const [notice, notify] = useSaveNotice();
  const [lastSyncText, setLastSyncText] = useState('');
  function resetView() {
    notify(''); setLastSyncText('');
    setLinkOwner('');
    setOrderRecord({});
    delete window.takeNotebookExport;
    generation.current++; draftEpoch.current++; clearTimeout(retryTimer.current);retryCount.current=0;
    cacheRef.current=emptyCache();pendingRef.current=[];mutationActive.current=false;syncing.current=null;
    setCache(cacheRef.current);setPending([]);setText('');setOriginal(null);setFilter('');setFavoriteDraft(false);setUndo(null);
    setAccount(null);setTab('todos');setDate(currentDayRef.current);setTargetDate(currentDayRef.current);setBindingEmail(false);
    setQuickAddOpen(false);setTodoSearchOpen(false);setSortSheetOpen(false);setActionSheetItem(null);setConfirmReq(null);
    setLogin(null);loginRef.current=null;setQr('');setEmailMode(false);setBusy(false);lastRefresh.current=0;
  }
  function anonymous(capabilities, message='') {
    resetView();
    const value={status:'anonymous',capabilities:capabilities||{wechat:true,email:true}};
    sessionRef.current=value;setSession(value);setError(message);
  }
  async function request(path,data) {
    const lease=gate.lease();
    if(gate.isLocked()) await gate.finishLogout();
    const result=await gate.request(path,data,lease);
    if(result.csrfToken) gate.csrf=result.csrfToken;
    if(path.startsWith('/api/auth/')) flushNativeCookies();
    return result;
  }
  function sessionError(err,lease) {
    try{gate.check(lease);}catch{return;}
    if(['SESSION_INVALID','FORBIDDEN','REQUEST_TOKEN_REJECTED'].includes(err.code)) {
      const caps=sessionRef.current?.capabilities;gate.lock();anonymous(caps,errorText('SESSION_INVALID'));
    } else if(err.code!=='ACCOUNT_CHANGED') {
      if(err.code==='OFFLINE')setOffline(true);
      setError(err.message);
    }
  }
  async function call(action,payload={},requestId='') {
    const lease=gate.lease();
    try{return await gate.action(lease,action,payload,requestId);}
    catch(e){sessionError(e,lease);throw e;}
  }
  async function voiceCall(action,payload,id) {
    const lease=gate.lease();
    if(lease.owner!==scope(session)) throw removedSession();
    try { return await gate.action(lease,action,payload,id); }
    catch(e) {
      if(['SESSION_INVALID','FORBIDDEN','REQUEST_TOKEN_REJECTED'].includes(e.code)) sessionError(e,lease);
      throw e;
    }
  }
  async function organizeVoice(day) {
    const lease=gate.lease();
    if(lease.owner!==scope(session)) throw removedSession();
    await organizeSaved('diary.organizationStep',
      {date:day,retry:true,expectedUser:session.userId,expectedWorkspace:session.workspaceId},null,lease);
    return true;
  }
  function flushOrder() {
    const active = sessionRef.current, epoch = generation.current, lease = gate.lease();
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
        gate.check(lease);
        setOrderRecord(record);
        const edit = record.pending;
        if (!edit || !navigator.onLine) continue;
        await gate.verify(lease);
        const reply = await gate.action(lease,'todayTodo.reorderColumns', { ...edit, expectedUser: active.userId, expectedWorkspace: active.workspaceId }, uid());
        gate.check(lease);
        const order = verifyColumnOrder(reply.columnOrder, active.userId, active.workspaceId);
        if (!order.version) throw new Error('云端尚未保存分栏顺序');
        const next = await store.changeOrder(key, current => ({
          ...current, confirmed: (current.confirmed?.version || 0) > order.version ? current.confirmed : order,
          pending: current.pending?.writer === edit.writer && current.pending.sequence === edit.sequence ? null : current.pending
        }));
        gate.check(lease);
        setOrderRecord(next);
        if (next.pending) job.again = true;
      }
    })().catch(e => { if (epoch === generation.current) setError(e.message); return false; })
      .finally(() => { if (orderFlight.current === job) orderFlight.current = null; });
    return job.promise;
  }
  async function saveOrder(columns, seedOnly) {
    const epoch = generation.current, active = sessionRef.current, lease = gate.lease();
    if (!active || active.userId !== session?.userId || active.workspaceId !== session?.workspaceId) throw new Error('账号已切换');
    gate.check(lease);
    try {
      const next = await store.changeOrder(orderKey(active), current => {
        if (seedOnly && (current.confirmed?.version || current.pending || cacheRef.current.todoColumnOrder?.version)) return current;
        const writer = current.writer || crypto.randomUUID(), sequence = (current.sequence || 0) + 1;
        return { ...current, writer, sequence, pending: { writer, sequence, columns, seedOnly } };
      });
      gate.check(lease);
      setOrderRecord(next);
      void flushOrder();
    } catch (e) { if (epoch === generation.current) setError(e.message); throw e; }
  }
  async function pull(lease) {
    const old=cacheRef.current;
    let summary;
    const next=await synchronize({previous:old,userId:gate.session.userId,workspaceId:gate.session.workspaceId,
      call:async(action,payload)=>validatePage(await gate.action(lease,action,payload),gate.session?.workspaceId),
      onSummary:value=>{summary=value;},
      save:async value=>{gate.check(lease);await store.set(lease.owner+':cache',value);}
    });
    gate.check(lease);cacheRef.current=next;setCache(next);lastRefresh.current=Date.now();
    return summary;
  }
  function scheduleRetry(lease) {
    if(!pendingRef.current.length||document.hidden||retryCount.current>=4||!navigator.onLine)return;
    clearTimeout(retryTimer.current);
    retryTimer.current=setTimeout(()=>{try{gate.check(lease);void wake.current?.(true);}catch{}},Math.min(60000,3000*2**retryCount.current++));
  }
  async function refresh(force=true,verifiedLogin=null,announce=false) {
    if(!gate.session || document.hidden || mutationActive.current)return;
    if(syncing.current)return syncing.current;
    if(!force && Date.now()-lastRefresh.current<15000)return;
    const lease=gate.lease();
    if(!navigator.onLine){setOffline(true);if(announce)notify('当前离线，联网后会继续同步');return;}
    const work=(async()=>{
      setBusy(true);
      try{
        const verified=verifiedLogin||await gate.verify(lease);
        setOffline(false);
        const queued=[...pendingRef.current];
        for(const op of queued) await send(op,verified);
        const orderSaved=await flushOrder();
        gate.check(verified);
        const summary=await pull(verified);
        gate.check(verified);
        const message=syncMessage(summary,queued.length) + (orderSaved===false?' · 分栏尚待同步':'');
        setLastSyncText(message);
        if(announce || queued.length || (!summary.initial && (summary.added || summary.updated || summary.removed || summary.columnsChanged))) notify(message);
        if(orderSaved!==false)setError('');
        retryCount.current=0;clearTimeout(retryTimer.current);
      }catch(e){sessionError(e,lease);if(e.code==='OFFLINE')scheduleRetry(lease);}
      finally{if(lease.version===gate.version){setBusy(false);syncing.current=null;}}
    })();syncing.current=work;return work;
  }
  wake.current=refresh;
  async function enter(value,verified=true) {
    if(bindingEmail&&gate.session&&scope(value)!==scope(gate.session)) {
      gate.lock();anonymous(value.capabilities,'绑定返回的空间不一致，请重新登录。');return;
    }
    const lease=gate.activate(value,verified);
    resetView();sessionRef.current=null;setSession(null);setError('');
    const [saved,queue,order]=await Promise.all([store.get(lease.owner+':cache'),store.get(pendingKey(lease.owner)),store.get(orderKey(value))]);
    gate.check(lease);
    setOrderRecord(order || {});
    cacheRef.current=saved||emptyCache();setCache(cacheRef.current);
    pendingRef.current=queue||[];setPending(pendingRef.current);
    sessionRef.current=value;setSession(value);setOffline(!verified);
    if(verified){flushNativeCookies();await refresh(true,lease);}
  }
  useEffect(()=>{
    let current=true;
    async function open(){
      try{
        await gate.finishLogout();
        const value=await request('/api/auth/session');
        if(!current)return;
        if(scope(value))await enter(value);
        else{gate.storage.removeItem('android-notebook.last.v1');anonymous(value.capabilities);}
      }catch(e){
        if(!current)return;
        const last=e.code==='OFFLINE'&&gate.offline();
        if(last) await enter(last,false);
        else anonymous(null,e.message);
      }
    }
    void open();
    const checkRollover = () => {
      const latest = today();
      if (latest !== currentDayRef.current) {
        const prev = currentDayRef.current;
        currentDayRef.current = latest;
        setCurrentDay(latest);
        setDate(d => (d === prev ? latest : d));
        setTargetDate(d => (d < latest ? latest : d));
        if (gate.session && !document.hidden) void wake.current?.(true);
      }
    };
    const reconnect=()=>{checkRollover();if(document.hidden)return;if(gate.session){void wake.current?.(true);}else if(gate.isLocked()||!sessionRef.current){void open();}};
    const visible=()=>{checkRollover();if(!document.hidden&&gate.session)void wake.current?.(false);};
    const disconnected=()=>{setOffline(true);clearTimeout(retryTimer.current);};
    const dayTick = setInterval(checkRollover, 30000);
    window.addEventListener('online',reconnect);
    window.addEventListener('offline',disconnected);
    window.addEventListener('focus',visible);
    window.addEventListener('mainline-app-resume',visible);
    document.addEventListener('visibilitychange',visible);
    return()=>{
      current=false;clearInterval(dayTick);clearTimeout(retryTimer.current);
      window.removeEventListener('online',reconnect);
      window.removeEventListener('offline',disconnected);
      window.removeEventListener('focus',visible);
      window.removeEventListener('mainline-app-resume',visible);
      document.removeEventListener('visibilitychange',visible);
    };
  },[]);
  useEffect(() => {
    const vv = window.visualViewport;
    let focusEditable = false;
    const evaluate = () => {
      const shrunk = vv ? vv.height < window.innerHeight * 0.78 : false;
      setImeOpen(Boolean(shrunk || (focusEditable && vv && vv.height < window.innerHeight - 120)));
    };
    const onFocusIn = (e) => {
      const tag = e.target?.tagName;
      focusEditable = tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox', 'radio', 'date', 'color', 'file', 'button', 'submit'].includes(e.target.type));
      evaluate();
    };
    const onFocusOut = () => { focusEditable = false; window.setTimeout(evaluate, 80); };
    vv?.addEventListener('resize', evaluate);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      vv?.removeEventListener('resize', evaluate);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);
  useEffect(() => {
    if (!login) return;
    let timer, stopped = false, inFlight = false, failures = 0;
    const expires = Date.parse(login.expiresAt);
    function expired() {
      loginRef.current=null; setLogin(null); setQr(''); setError('二维码已过期，请重新生成。');
    }
    function schedule(delay) {
      clearTimeout(timer);
      if (stopped || document.hidden || !navigator.onLine) return;
      if (!Number.isFinite(expires) || expires <= Date.now()) { expired(); return; }
      timer = setTimeout(poll, Math.min(delay, expires - Date.now()));
    }
    async function poll() {
      if (stopped || inFlight || document.hidden || !navigator.onLine) return;
      if (expires <= Date.now()) { expired(); return; }
      inFlight = true;
      try {
        const result = await request('/api/auth/qr/poll', {});
        if (stopped) return;
        if (result.status === 'authenticated') {
          if(loginRef.current!==login)return;
          await enter(result);
          if(login.recover && scope(sessionRef.current)===scope(result))setLinkOwner(scope(result));
          return;
        }
        if (result.status !== 'waiting') { expired(); return; }
        failures = 0; setError('');
        schedule(Math.max(3000, result.retryAfterMs || 10000));
      } catch (e) {
        if (stopped) return;
        if (e.status === 410 || e.code === 'LOGIN_SESSION_EXPIRED') { expired(); return; }
        setError(e.message);
        if (e.code === 'OFFLINE') schedule(Math.min(30000, 3000 * 2 ** Math.min(failures++, 4)));
      } finally { inFlight = false; }
    }
    const resume = () => schedule(3000);
    const pause = () => { clearTimeout(timer); setError('当前离线，联网后会继续等待微信确认。'); };
    schedule(login.retryAfterMs || 3000);
    document.addEventListener('visibilitychange',resume);
    window.addEventListener('online',resume);
    window.addEventListener('offline',pause);
    return () => {
      stopped = true; clearTimeout(timer);
      document.removeEventListener('visibilitychange',resume);
      window.removeEventListener('online',resume);
      window.removeEventListener('offline',pause);
    };
  }, [login]);
  useEffect(() => {
    if (session?.status !== 'authenticated') return;
    let canceled = false;
    const epoch = draftEpoch.current;
    store.get(scope(session) + ':draft:' + tab + ':' + date).then(value => { if (!canceled && draftEpoch.current === epoch) setText(value || ''); }).catch(e => setError(e.message));
    return () => { canceled = true; };
  }, [tab, date, session?.userId, session?.workspaceId]);
  async function draft(value) { draftEpoch.current++; setText(value); try { await store.set(scope(session) + ':draft:' + tab + ':' + date, value); } catch (e) { setError(e.message); } }
  async function loginStart(legacy=false,recover=false) {
    if(busy)return;
    setBusy(true);setError('');setLogin(null);setQr('');
    const ticket={};loginRef.current=ticket;
    try {
      const value=await request(legacy?'/api/auth/qr':'/android-wechat-code',{});
      if(loginRef.current!==ticket)return;
      const image=value.qrDataUrl||((legacy||value.loginMode==='open_platform')&&value.loginUrl?await QRCode.toDataURL(value.loginUrl,{width:280,margin:3}):'');
      if(!image)throw Error('没有收到可扫描的微信登录码');
      if(loginRef.current===ticket){const issued={...value,recover};loginRef.current=issued;setQr(image);setLogin(issued);}
    }catch(e){if(loginRef.current===ticket)setError(e.message);}
    finally{if(loginRef.current===ticket||loginRef.current?.status==='waiting')setBusy(false);}
  }
  async function saveQueue(queue,lease) {
    gate.check(lease);await store.set(pendingKey(lease.owner),queue);gate.check(lease);pendingRef.current=queue;setPending(queue);
  }
  async function send(operation,lease,onSaved) {
    gate.check(lease);
    if(operation.owner!==lease.owner)throw new Error('待上传记录的账号不一致，已停止上传。');
    const result=await gate.action(lease,operation.action,operation.payload,operation.requestId);
    if(operation.columnId)assignCreatedColumn(lease.owner,(result.created||[result]).map(x=>x.id||x._id),operation.columnId);
    await saveQueue(pendingRef.current.filter(item=>item.requestId!==operation.requestId),lease);
    if(operation.draftKey && await store.get(operation.draftKey)===operation.draftContent){
      gate.check(lease);await store.set(operation.draftKey,'');gate.check(lease);
      if(operation.draftKey===lease.owner+':draft:'+tab+':'+date){draftEpoch.current++;setText('');}
    }
    gate.check(lease);
    if(operation.organize){
      onSaved?.();
      await organizeSaved(operation.action==='journal.create'?'journal.organizationStep':'diary.organizationStep',
        operation.action==='journal.create'?{entryId:result.id}:{date:operation.payload.date},null,lease);
    }
    if(operation.action.endsWith('.organizationStep'))await organizeSaved(operation.action,operation.payload,result,lease);
    return result;
  }
  async function organizeSaved(action, payload, first, lease) {
    let result = first;
    // Continue actual unfinished work only after a user action. No idle timer,
    // automatic model retries or duplicate concurrent organization requests.
    for (let part = 0; part < 8; part++) {
      if (!result) result = await gate.action(lease,action,payload,uid());
      const job = result.organizationJob;
      if (result.stale) throw new Error('另一端已经更新原文，请同步后再继续整理。');
      if (job?.status === 'failed') throw new Error('原文已上传，AI 整理暂未完成。可点“继续 / 重试整理”，不会重复添加原文。');
      if (!result.organizationPending || job?.status === 'complete') return;
      if (job?.status === 'running' || Number(job?.retryAfter || 0) > Date.now()) throw new Error('原文已上传，整理任务正在处理。稍后可点“继续 / 重试整理”。');
      result = null; payload = { ...payload, retry: false };
    }
    throw new Error('原文已上传，长文尚有待整理段落。请点“继续 / 重试整理”接着处理。');
  }
  async function mutate(action, payload, { clearDraft = false, organize = false, undoing = false, returnResult = false, autoMatchedColumn = '' } = {}) {
    if(!gate.session)return false;
    if(syncing.current){try{await syncing.current;}catch{}}
    if(mutationActive.current||!gate.session)return false;
    const lease=gate.lease();
    mutationActive.current=true;setBusy(true);setError('');
    const prevCache=cacheRef.current;
    const before=payload.todoId?cacheRef.current.records.daily_tasks[payload.todoId]:null;
    const optimistic=applyOptimisticCache(cacheRef.current,action,payload,currentDayRef.current);
    if(optimistic){
      cacheRef.current=optimistic;setCache(optimistic);haptic(8);
    }
    const draftKey=lease.owner+':draft:'+tab+':'+date;
    const previous=clearDraft&&pendingRef.current.find(x=>x.action===action&&x.draftKey===draftKey&&x.draftContent===text);
    const operation=previous||{owner:lease.owner,action,payload,organize,...(action==='todayTodo.add' && selectedColumn && !Array.isArray(cacheRef.current.todoColumns)?{columnId:selectedColumn}:{}),requestId:uid(),createdAt:new Date().toISOString(),
      ...(clearDraft?{draftKey,draftContent:text}:{})};
    try{
      if(!previous)await saveQueue([...pendingRef.current,operation],lease);
      if(!navigator.onLine){setOffline(true);notify('已存到本机，联网后上传');return false;}
      const valid=await gate.verify(lease);
      let saved;
      for(const item of [...pendingRef.current]){
        const current=item.requestId===operation.requestId;
        const result=await send(item,valid,current?()=>notify('原文已保存，正在整理'):undefined);
        if(current)saved=result;
      }
      const summary=await pull(valid);gate.check(valid);setLastSyncText(syncMessage(summary));setOffline(false);
      const after=payload.todoId?cacheRef.current.records.daily_tasks[payload.todoId]:null;
      setUndo(undoing?null:inverseTodo(action,payload,before,after));
      notify(undoing?'已撤销':savedMessage(action,saved,payload,autoMatchedColumn));
      return returnResult?saved:true;
    }catch(e){
      if(optimistic && e.code!=='OFFLINE' && lease.version===gate.version){
        cacheRef.current=prevCache;setCache(prevCache);
      }
      sessionError(e,lease);if(e.code==='OFFLINE' && lease.version===gate.version){
        notify(pendingRef.current.some(item=>item.requestId===operation.requestId)?'已存到本机，联网后重试':'已上传，联网后刷新列表');
        scheduleRetry(lease);
      }return false;
    }
    finally{if(lease.version===gate.version){mutationActive.current=false;setBusy(false);}}
  }
  async function retry(){await refresh(true,null,true);}
  async function performLogout() {
    const caps=sessionRef.current?.capabilities;
    nativeWechat.clear();gate.lock();anonymous(caps);setOffline(!navigator.onLine);
    try{await gate.finishLogout();}catch(e){if(gate.isLocked())setError('已在这台手机退出。联网后可登录其他账号。');}
  }
  async function logout() {
    if(pendingRef.current.length || orderRecord.pending){
      setConfirmReq({
        title: '切换账号前确认',
        message: '这次离线修改会留在当前账号，重新登录它时再上传。现在切换账号吗？',
        confirmLabel: '切换账号',
        danger: true,
        onConfirm: () => void performLogout(),
      });
      return;
    }
    await performLogout();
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
      gate.lock();anonymous(active?.capabilities);
      return true;
    } catch (e) { setError(e.message); return false; }
    finally { mutationActive.current = false; setBusy(false); }
  }
  async function exportData() {
    const contents = JSON.stringify({ exportedAt: new Date().toISOString(), ...cache.records, pending }, null, 2);
    if (location.pathname === '/android-notebook/index.html') {
      const lease = gate.lease();
      window.takeNotebookExport = () => {
        delete window.takeNotebookExport;
        gate.check(lease);
        return contents;
      };
      location.href = 'mainlinenotes://export/notebook';
      return;
    }
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = '主线笔记-导出.json'; link.click(); URL.revokeObjectURL(url);
  }
  const collections = Object.fromEntries(Object.entries(cache.records).map(([k, v]) => [k, Object.values(v).filter(live)]));
  const accountTodos = collections.daily_tasks.filter(x => x.date === currentDay && x.status === 'planned').sort(compareTodos);
  const catalog=Array.isArray(cache.todoColumns)?cache.todoColumns:null;
  const view=useCloudColumns(scope(session),accountTodos,catalog);
  const todos=view.ordered;
  const effectiveColumns = catalog ? (boardColumns.length ? boardColumns : catalog) : view.columns;
  const [composerColumn,setComposerColumn]=useState({owner:'',id:''});
  const selectedColumn=view.filter!=='*'?view.filter:(composerColumn.owner===scope(session)?composerColumn.id:'');
  function cloudColumn(id) {
    const column=view.columns.find(item=>item.id===id);
    return column && { ...column,id:column.id.startsWith('todo-column-')?column.id:'todo-column-'+column.id };
  }
  async function saveColumn(action,payload) {
    if (!catalog) return view.edit(action,payload);
    const existing=cloudColumn(payload.columnId);
    const saved=await mutate(action,{...payload,columnId:existing?.id||'todo-column-'+crypto.randomUUID(),
      previousUpdate:catalog.find(item=>item.id===existing?.id)?.updatedAt||''},{returnResult:true});
    if (!saved?.columns) throw Error(navigator.onLine?'分栏尚未同步，请查看同步状态。':'离线分栏已留在当前账号，联网后同步。');
    return {settings:{todoColumns:saved.columns},dailyTasks:[]};
  }
  function assignColumn(task,id) {
    if (!catalog) return view.assign([task.id],id);
    return mutate('todayTodo.assignColumn',{todoId:task.id,baseVersion:task.version,todoColumn:cloudColumn(id)||null});
  }
  const scheduled = collections.daily_tasks.filter(x => x.date > currentDay && x.status === 'planned').sort((a,b)=>a.date.localeCompare(b.date) || compareTodos(a,b));
  async function moveTodo(from, to) { const payload = reorderPayload(accountTodos, from, to, currentDay); if (payload) await mutate('todayTodo.reorder', payload); }
  function changeTab(next) {
    scrollContainerRef.current?.scrollTo(0,0);
    setActionSheetItem(null);
    setQuickAddOpen(false);
    setTodoSearchOpen(false);
    setSortSheetOpen(false);
    setTab(next);
    if (next === 'todos') setDate(currentDayRef.current);
  }
  const onScrollTouchStart = (e) => {
    const el = scrollContainerRef.current;
    if (!el || el.scrollTop > 2 || busy || e.touches.length !== 1) return;
    pullTouchRef.current = { active: true, startY: e.touches[0].clientY, startX: e.touches[0].clientX, dist: 0 };
  };
  const onScrollTouchMove = (e) => {
    const st = pullTouchRef.current;
    const el = scrollContainerRef.current;
    if (!st.active || !el || el.scrollTop > 2 || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - st.startY;
    const dx = Math.abs(e.touches[0].clientX - st.startX);
    if (dy <= 0 || dx > dy * 0.75) {
      if (st.dist > 0) { st.dist = 0; setPullPx(0); }
      return;
    }
    const damped = Math.min(82, Math.round(dy * 0.45));
    st.dist = damped;
    setPullPx(damped);
  };
  const onScrollTouchEnd = () => {
    const st = pullTouchRef.current;
    pullTouchRef.current = { active: false, startY: 0, startX: 0, dist: 0 };
    if (st.active && st.dist >= 54) {
      haptic(12);
      setPullPx(0);
      void retry();
    } else if (st.dist > 0) {
      setPullPx(0);
    }
  };
  const requestDeleteTodo = useCallback((item) => {
    setConfirmReq({
      title: '移到回收站？',
      message: `「${item.title}」将移入回收站，15 天内可在数据档案中随时恢复。`,
      confirmLabel: '移到回收站',
      danger: true,
      onConfirm: () => void mutate('todayTodo.delete', { todoId: item.id, baseVersion: item.version }),
    });
  }, [mutate]);
  useEffect(() => {
    function goBack() {
      if (confirmReq) { setConfirmReq(null); return true; }
      if (quickAddOpen) { setQuickAddOpen(false); return true; }
      if (sortSheetOpen) { setSortSheetOpen(false); return true; }
      if (actionSheetItem) { setActionSheetItem(null); return true; }
      if (dismissJournalSheet()) return true;
      if (original !== null) { setOriginal(null); return true; }
      if (bindingEmail) { setBindingEmail(false); return true; }
      if (emailMode) { setEmailMode(false); setError(''); return true; }
      if (login || loginRef.current) {
        loginRef.current = null;
        setLogin(null); setQr(''); setError(''); setBusy(false);
        return true;
      }
      if (todoSearchOpen) { setTodoSearchOpen(false); return true; }
      if (session?.status === 'authenticated' && tab !== 'todos') { changeTab('todos'); return true; }
      if (session?.status === 'authenticated') {
        const now = Date.now();
        if (now - lastBackTapRef.current > 2000) {
          lastBackTapRef.current = now;
          notify('再按一次返回退出主线笔记');
          return true;
        }
      }
      return false;
    }
    window.backInNotebook = goBack;
    return () => { if (window.backInNotebook === goBack) delete window.backInNotebook; };
  }, [confirmReq,quickAddOpen,sortSheetOpen,actionSheetItem,original,bindingEmail,emailMode,login,todoSearchOpen,session?.status,tab,notify]);
  const journals = collections.captures.sort((a, b) => String(b.journalDate || b.occurredAt).localeCompare(String(a.journalDate || a.occurredAt)));
  const days = collections.day_records.sort((a, b) => b.date.localeCompare(a.date));
  const day = days.find(x => x.date === date);
  const accountName = account?.workspaces?.find(x => x.id === session?.workspaceId)?.name || '个人空间';
  return <>
    {bindingEmail && <div className="modal-backdrop"><section><AccountAccess channel="email" config={session?.capabilities?.cloudbase} request={request} onDone={async()=>enter(await request('/api/auth/session'))} binding onCancel={() => setBindingEmail(false)} /></section></div>}
    {!session ? <main className="login loading-login" role="status">正在打开笔记…</main> : session.status!=='authenticated' ? <main className="login">
      <div className="login-identity"><img src="./icon.png" alt=""/><strong>主线笔记</strong></div>
      {emailMode ? <AccountAccess channel="email" config={session.capabilities?.cloudbase} request={request} onDone={enter} onCancel={()=>setEmailMode(false)} /> :
      <><h1>{qr?(login?.recover?'验证原来的笔记账号':'扫码登录'):'登录主线笔记'}</h1>
        {!qr&&<p className="login-description">用电脑上的账号，继续写同一份笔记。</p>}
        {qr&&<div className="scan-code"><img className="qr" src={qr} alt="主线笔记微信登录二维码"/>
          <p>{login?.loginMode==='mini_program_scanner'?'打开「主线随行笔记」，在账号页选择「扫描电脑登录二维码」。':'打开微信「扫一扫」，扫描并确认登录。'}</p>
          <small>{login?.loginMode==='mini_program_scanner'?'先截屏保存此码。在小程序的扫描页点「相册」，选刚才的截图并确认，随后返回主线笔记 App。':'在同一台手机上，可以截屏后从相册识别。'}</small></div>}
        {nativeWechat.needsLink&&!qr&&<button className="primary login-primary" disabled={busy} onClick={()=>{void loginStart(true,true);}}>用原小程序找回笔记</button>}
        {session.capabilities?.mobileWechat&&<button className="primary login-primary" disabled={busy||nativeWechat.work||nativeWechat.waiting} onClick={()=>{setLogin(null);loginRef.current=null;setQr('');void nativeWechat.start('login');}}>{nativeWechat.waiting?'等待微信授权':nativeWechat.work?'正在打开微信…':'微信一键登录'}</button>}
        {nativeWechat.waiting&&<button className="login-secondary" disabled={nativeWechat.work} onClick={nativeWechat.clear}>取消微信授权</button>}
        {nativeWechat.notice&&<p role="status">{nativeWechat.notice}</p>}
        {nativeWechat.notice&&nativeWechat.waiting&&<button className="login-secondary" disabled={nativeWechat.work} onClick={nativeWechat.retry}>重试授权结果</button>}
        {session.capabilities?.email&&<button className={session.capabilities.mobileWechat?'login-secondary':'primary login-primary'} disabled={busy||nativeWechat.work} onClick={()=>{nativeWechat.clear();setLogin(null);loginRef.current=null;setQr('');setError('');setEmailMode(true);}}>邮箱登录 / 注册</button>}
        <details className="other-logins" open={!session.capabilities?.email&&!session.capabilities?.mobileWechat||undefined}><summary>其他登录方式</summary><button disabled={busy||nativeWechat.work} onClick={()=>{nativeWechat.clear();void loginStart(false);}}>微信扫一扫</button><button disabled={busy||nativeWechat.work} onClick={()=>{nativeWechat.clear();void loginStart(true);}}>小程序内扫码</button></details>
      </>}{error&&<p role="alert" className="error">{error}</p>}
      <a className="local-notebook" href={guestUrl}>打开本机笔记</a><LegalLinks/></main> :
      <div key={scope(session)} className={'web-shell android-workspace' + (imeOpen ? ' ime-open' : '') + (tab === 'settings' ? ' is-settings-view' : '')}>
        <NotebookTop
          tab={tab}
          go={changeTab}
          icon="./icon.png"
          status={offline?(pending.length?'离线 · 待传 '+pending.length:'离线'):busy?(mutationActive.current?'保存中':'同步中'):pending.length?'待同步 '+pending.length:cache.ready?'已同步':'同步'}
          busy={busy}
          refresh={retry}
          undo={undo?()=>mutate(undo.action,undo.payload,{undoing:true}):null}
          searchOpen={todoSearchOpen}
          onToggleSearch={() => setTodoSearchOpen(v => !v)}
          onOpenSort={() => setSortSheetOpen(true)}
          sortActive={currentSortOrder !== 'original'}
        />
        <div
          ref={scrollContainerRef}
          className="web-main notebook-content view-scroll"
          onTouchStart={onScrollTouchStart}
          onTouchMove={onScrollTouchMove}
          onTouchEnd={onScrollTouchEnd}
        >
        {pullPx > 6 && (
          <div className={'ptr-indicator' + (pullPx >= 54 ? ' is-ready' : '')} style={{ height: pullPx + 'px' }} role="status">
            <ArrowClockwise size={15} className={pullPx >= 54 ? 'is-spinning' : ''} />
            <span>{pullPx >= 54 ? '松开立即同步' : '下拉同步刷新'}</span>
          </div>
        )}
        <main className={"content content-" + tab}>
        {linkOwner && linkOwner===scope(session) && tab!=='settings' && <section className="scan-code link-reminder" aria-label="关联手机微信">
          <p>已进入原笔记。核对下面的待办后，可以把手机微信绑定到这个空间。</p>
          <button className="primary" disabled={busy||offline||nativeWechat.work||nativeWechat.waiting} onClick={()=>{changeTab('settings');setLinkOwner('');void nativeWechat.start('bind');}}>确认是我的笔记，绑定微信</button>
          <button onClick={()=>setLinkOwner('')}>稍后再绑</button></section>}
        {tab === 'todos' && (
          <div className="mobile-todos-header">
            <h1>今天要完成什么</h1>
            <time className="mobile-todos-date" dateTime={currentDay}>{formatTodosDate()}</time>
          </div>
        )}
        {tab !== 'settings' && tab !== 'todos' && (
          <div className="page-heading mobile-sub-heading">
            <h1>{{journal:'灵光一现',diary:'今日小记',archive:'数据档案'}[tab]}</h1>
            {tab === 'diary' ? (
              <div className="mobile-diary-head-actions">
                <MobileDateStepper value={date} todayStr={currentDay} disabled={busy} onChange={setDate} />
                <button type="button" className="mobile-inline-ai-btn" disabled={busy || !day} onClick={() => mutate('diary.organizationStep', { date, retry: true })}>
                  <Sparkle size={14} weight="fill" />
                  <span>AI 更新</span>
                </button>
              </div>
            ) : (
              <MobileDateStepper value={date} todayStr={currentDay} disabled={busy} onChange={setDate} />
            )}
          </div>
        )}
      {offline && <div className="offline-note" role="status">离线 · 正在使用此账号在手机上保存的笔记</div>}<details hidden className="sync-details"><summary>同步状态</summary><div role="status" className="sync-status">{cache.syncedAt ? `已接收云端内容 · ${new Date(cache.syncedAt).toLocaleTimeString('zh-CN')}` : '正在获取完整历史记录'} · 与电脑使用同一个个人空间</div></details>
      {error && <p role="alert" className="error">{error}</p>}{pending.length > 0 && <div className="pending"><span>{pending.length} 项等待上传，原文已保留在这台手机</span><button onClick={retry} disabled={busy}>重试上传</button><details><summary>查看未上传内容</summary>{pending.map(x => <pre key={x.requestId}>{x.payload.content || JSON.stringify(x.payload)}</pre>)}</details></div>}
      {tab === 'todos' && catalog && <WebTodoBoard key={'todos:' + scope(session)} scope={scope(session)} day={currentDay} items={collections.daily_tasks} tasks={collections.tasks}
        prefs={prefs} onFilterChange={setActiveBoardFilter} onColumnsReady={setBoardColumns} searchOpen={todoSearchOpen} setSearchOpen={setTodoSearchOpen}
        sortSheetOpen={sortSheetOpen} setSortSheetOpen={setSortSheetOpen} onSortChange={setCurrentSortOrder}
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
        busy={busy} mutate={mutate}
        renderItem={(item, options) => <Todo key={item.id} item={item} currentDay={currentDay} mutate={mutate} busy={busy} call={call} draftScope={scope(session)}
          onOpenActions={(openNotesFn) => setActionSheetItem({ item, options, openNotesFn })} />} />}
      {tab==='todos'&&!catalog&&<TodoColumnBar columns={view.columns} todos={view.all} filter={view.filter} setFilter={view.select} onAction={saveColumn} allowCreatedOrder={false} order={view.grouped ? 'column' : 'original'} chooseOrder={value=>view.chooseOrder(value==='column')} moveColumn={view.moveColumn}/>}
      {tab === 'todos' && !catalog && <>{todos.length ? <div className="todo-list">{todos.map((item, idx) => <Todo key={item.id} item={item} currentDay={currentDay} mutate={mutate} busy={busy} call={call} draftScope={scope(session)} onOpenActions={(openNotesFn) => setActionSheetItem({ item, options: { columns: view.columns, onAssignColumn: id => assignColumn(item, id), canMoveUp: idx > 0, canMoveDown: idx < todos.length - 1, onMoveUp: () => idx > 0 && moveTodo(item.id, todos[idx - 1].id), onMoveDown: () => idx < todos.length - 1 && moveTodo(item.id, todos[idx + 1].id) }, openNotesFn })} />)}</div> : <div className="empty">今天的待办已清空，点右下角 + 写下一件新的事。</div>}{scheduled.length>0 && <details className="scheduled mobile-subtle-drawer"><summary>已预约 {scheduled.length} 项</summary>{scheduled.map(item=><div key={item.id}><time>{item.date}</time><strong>{item.title}</strong><button disabled={busy} onClick={()=>mutate('todayTodo.delete',{todoId:item.id,baseVersion:item.version})}>取消</button></div>)}</details>}<details className="history mobile-subtle-drawer completed-drawer"><summary>历史归档与完成记录</summary><CompletedHistory items={collections.daily_tasks} render={item => <Todo key={item.id} item={item} currentDay={currentDay} mutate={mutate} busy={busy} call={call} draftScope={scope(session)} onOpenActions={(openNotesFn) => setActionSheetItem({ item, options: { columns: view.columns }, openNotesFn })} />} /></details><details className="history mobile-subtle-drawer"><summary>以往待办</summary>{collections.daily_tasks.filter(x => x.date < currentDay && x.status === 'planned').map(item => <Todo key={item.id} item={item} currentDay={currentDay} mutate={mutate} busy={busy} call={call} draftScope={scope(session)} onOpenActions={(openNotesFn) => setActionSheetItem({ item, options: { columns: view.columns }, openNotesFn })} />)}</details></>}
      {tab === 'journal' && <JournalSections key={'journal:' + scope(session)} items={journals} days={days} date={date} query={filter} setQuery={setFilter} mutate={mutate} busy={busy} Markdown={Markdown} setOriginal={setOriginal} MobileActions={JournalCardActions} />}
      {tab === 'diary' && <><DiaryEditorialView day={day} date={date} todos={collections.daily_tasks} Markdown={Markdown} setOriginal={setOriginal}/>
        <section className="composer mobile-diary-composer">
          <textarea aria-label="记录内容" value={text} onChange={e=>draft(e.target.value)}
            placeholder="补写今天的小记，原文保留并由 AI 轻整理…"/>
          <div className="composer-footer"><span>原文保留 · AI 轻整理</span>
            <button className="primary" disabled={busy||!text.trim()} onClick={()=>mutate('diary.appendInput',
              {content:text,date,source:'manual',inputId:uid()},
              {clearDraft:true,organize:true})}>写入小记</button>
          </div>
        </section>
        <VoiceDiary key={JSON.stringify([scope(session),date])} compact date={date} user={session.userId}
        workspace={session.workspaceId} storageScope={scope(session)} store={store} call={voiceCall} organize={organizeVoice}
        busy={busy} expectedOrigin={voiceUploadOrigin} uploadObject={uploadAndroidVoice} onUpdated={()=>refresh(true)}/><DiaryContext items={collections.daily_tasks} date={date}/><details className="history mobile-subtle-drawer"><summary>往日小记 · {days.length} 天</summary>{days.map(x=><button className="history-day is-editorial" key={x.id} onClick={()=>setDate(x.date)}><div className="history-day-head"><strong>{x.headline && !['今日小记','当天回顾','今天的小记'].includes(x.headline) ? x.headline : x.date}</strong><time>{x.date}</time></div><span>{String(x.summary || x.manualInputs?.[0]?.content || '').replace(/\n+/g, ' · ').slice(0,90)}</span></button>)}</details></>}
      {tab === 'settings' && <><MobilePreferencesCard prefs={prefs} onUpdate={updatePrefs} columns={effectiveColumns} />
        <WebSettings phone offline={offline} syncReceipt={lastSyncText} session={session} accountName={accountName} pending={pending} cache={cache} refresh={retry} busy={busy||nativeWechat.work} exportData={exportData} logout={logout} deleteAccount={deleteAccount} bindEmail={()=>{nativeWechat.clear();setBindingEmail(true);}}/>
        <DesktopScan key={'scan:' + scope(session)} session={session} accountName={accountName} request={request} offline={offline}/>
        {session.capabilities?.mobileWechat&&<button className="login-secondary" disabled={busy||nativeWechat.work} onClick={()=>nativeWechat.waiting?nativeWechat.clear():nativeWechat.start('bind')}>{nativeWechat.waiting?'取消微信授权':'绑定此微信'}</button>}
        {nativeWechat.notice&&<p role="status">{nativeWechat.notice}</p>}{nativeWechat.notice&&nativeWechat.waiting&&<button className="login-secondary" disabled={nativeWechat.work} onClick={nativeWechat.retry}>重试授权结果</button>}
        <a className="local-notebook" href={guestUrl}>打开本机笔记</a>
        <p className="mobile-version-footer">主线笔记 v1.1.64 · 安卓版 14</p></>}
      {tab === 'archive' && <><p>原文、整理稿和历史记录保存在同一个个人空间。灵光一现的历史独立于小记日期。</p><div className="stats">{[['待办', collections.daily_tasks.length], ['灵光一现', collections.captures.length], ['今日小记', days.length]].map(([name,n]) => <section key={name}><strong>{n}</strong><span>{name}</span></section>)}</div><ArchiveRecords collections={collections} Markdown={Markdown} setOriginal={setOriginal} /><button onClick={exportData}>导出已接收记录和待上传内容</button><Trash call={call} mutate={mutate} busy={busy} /></>}
      {tab==='journal'&&<ProposalInbox key={'proposal:' + scope(session)} call={call} mutate={mutate} busy={busy} Markdown={Markdown}/>}
      </main></div>
        <MobileFab
          label={tab === 'journal' ? '快速记一笔灵感' : '快速新增待办'}
          hidden={!(tab === 'todos' || tab === 'journal') || quickAddOpen || sortSheetOpen || Boolean(actionSheetItem) || Boolean(confirmReq)}
          onClick={() => { haptic(8); setQuickAddOpen(true); }}
        />
        <NotebookNav tab={tab} go={changeTab} todoCount={accountTodos.length}/>
        <SaveNotice notice={notice} onUndo={undo && !busy ? () => void mutate(undo.action, undo.payload, { undoing: true }) : null}/>
        <MobileQuickAddSheet
          open={quickAddOpen}
          mode={tab === 'journal' ? 'journal' : 'todos'}
          day={currentDay}
          columns={effectiveColumns}
          existingTodos={collections.daily_tasks}
          activeFilter={activeBoardFilter}
          defaultComposerColumn={prefs.defaultComposerColumn}
          defaultTodoSplitMode={prefs.defaultTodoSplitMode}
          busy={busy}
          onClose={() => setQuickAddOpen(false)}
          onSubmitTodo={async ({ content, date: todoDate, todoColumn, autoMatched, splitMode, batches }) => {
            if (Array.isArray(batches) && batches.length > 1) {
              for (const batch of batches) {
                const ok = await mutate(
                  'todayTodo.add',
                  { content: batch.content, date: todoDate, source: 'manual', splitMode, ...(batch.todoColumn ? { todoColumn: batch.todoColumn } : {}) },
                  { autoMatchedColumn: batch.autoMatched ? batch.todoColumn?.name : '' },
                );
                if (!ok) return false;
              }
              return true;
            }
            return mutate(
              'todayTodo.add',
              { content, date: todoDate, source: 'manual', ...(splitMode ? { splitMode } : {}), ...(todoColumn ? { todoColumn } : {}) },
              { autoMatchedColumn: autoMatched ? todoColumn?.name : '' },
            );
          }}
          onSubmitJournal={({ content, date: jDate, favorite, organize }) =>
            mutate('journal.create', { content, date: jDate, source: 'manual', deferOrganization: true, favorite }, { organize })}
        />
        <MobileTodoActionSheet
          item={actionSheetItem?.item || null}
          columns={actionSheetItem?.options?.columns || effectiveColumns}
          isToday={actionSheetItem?.item?.date === currentDay}
          canMoveUp={Boolean(actionSheetItem?.options?.canMoveUp)}
          canMoveDown={Boolean(actionSheetItem?.options?.canMoveDown)}
          busy={busy}
          onClose={() => setActionSheetItem(null)}
          onAssignColumn={(colId) => {
            const it = actionSheetItem?.item;
            if (!it) return;
            if (actionSheetItem?.options?.onAssignColumn) {
              void actionSheetItem.options.onAssignColumn(colId);
            } else {
              void mutate('todayTodo.assignColumn', {
                todoId: it.id,
                baseVersion: it.version,
                todoColumn: normalizeCloudColumn(effectiveColumns.find(c => c.id === colId)) || null,
              });
            }
          }}
          onTogglePin={() => {
            const it = actionSheetItem?.item;
            if (it) void mutate('todayTodo.setPin', { todoId: it.id, pinned: !it.pinned, baseVersion: it.version });
          }}
          onDefer={() => {
            const it = actionSheetItem?.item;
            if (it) void mutate('todayTodo.defer', { todoId: it.id, baseVersion: it.version });
          }}
          onMoveUp={() => actionSheetItem?.options?.onMoveUp?.()}
          onMoveDown={() => actionSheetItem?.options?.onMoveDown?.()}
          onOpenNotes={() => actionSheetItem?.openNotesFn?.()}
          onDelete={() => {
            const it = actionSheetItem?.item;
            if (it) requestDeleteTodo(it);
          }}
        />
        <MobileConfirmSheet request={confirmReq} onClose={() => setConfirmReq(null)} />
      </div>}
    {original !== null && <div className="modal-backdrop" onClick={() => setOriginal(null)}><section role="dialog" aria-modal="true" aria-label="原文记录" onClick={e => e.stopPropagation()}><button className="close" onClick={() => setOriginal(null)}>关闭</button><h2>原文记录</h2><pre>{original}</pre><button onClick={async()=>{try{await navigator.clipboard.writeText(original);}catch{setError('复制失败，请选择原文手动复制。');}}}>复制原文</button></section></div>}
  </>;
}

function Todo({ item, currentDay, mutate, busy, call, draftScope, onOpenActions }) {
  const [previews, setPreviews] = useState({}), [photoError, setPhotoError] = useState('');
  const [notesOpen, setNotesOpen] = useState(false);
  const panelId = useId();
  const comments = (item.comments || []).filter(live);
  const done = item.status === 'done';
  const isToday = item.date === currentDay;
  function toggleNotes() {
    setNotesOpen(open => {
      const next = !open;
      if (next) void preview();
      return next;
    });
  }
  function openNotes() {
    setNotesOpen(true);
    void preview();
  }
  async function preview() {
    const references = (item.comments || []).filter(live).flatMap(comment => (comment.attachments || []).filter(live).filter(x => x.fileID).map(attachment => ({ todoId: item.id, attachmentId: attachment.id, fileID: attachment.fileID })));
    if (references.length) { try { setPhotoError(''); const result = await call('attachment.previews', { references }); setPreviews(result); if (result.files?.some(x => !x.url)) setPhotoError('部分照片暂时无法读取，原引用已保留。'); } catch (e) { setPhotoError(e.message); } }
  }
  return <article id={isToday && !done ? 'today-todo-'+item.id : undefined} tabIndex={isToday && !done ? -1 : undefined} data-todo-id={item.id}
    className={'todo phone-todo' + (item.pinned ? ' pinned' : '') + (done ? ' is-done' : '')}>
    <div className="todo-row">
      <button aria-label={done?'重新打开待办':'完成待办'} className="check" disabled={busy || (done && !isToday)}
        onClick={()=>mutate(done?'todayTodo.reopen':'todayTodo.complete',{todoId:item.id,baseVersion:item.version})}>
        <span>{done && <Check size={14} weight="bold"/>}</span></button>
      <div className="todo-copy" onClick={toggleNotes}>
        <h3>{item.title}</h3>
        {item.description && item.description!==item.title && <p className="muted">{item.description}</p>}
        {(item.pinned || done || !isToday || item.carriedFromId || item.todoColumn?.name || comments.length > 0) && (
          <div className="todo-meta">
            {item.pinned && <small className="pin-label"><PushPin size={11} weight="fill"/>已置顶</small>}
            {done ? <small>完成 {String(item.completedAt||item.date).slice(0,10)}</small> : !isToday && <small>{item.date}</small>}
            {item.carriedFromId && <small className="carry-badge">顺延</small>}
            {item.todoColumn?.name && (
              <span className="todo-col-badge">
                <i style={{ background: item.todoColumn.color || '#5261cd' }} aria-hidden="true" />
                {item.todoColumn.name}
              </span>
            )}
            {comments.length > 0 && (
              <span className="todo-note-badge">
                <NotePencil size={12} />
                {comments.length}
              </span>
            )}
          </div>
        )}
      </div>
      <button className="todo-tool todo-more-btn" type="button" aria-label={'更多操作 · '+item.title} title="更多操作"
        onClick={() => { haptic(6); onOpenActions?.(openNotes); }}><DotsThree size={22} weight="bold"/></button>
    </div>
    <div id={panelId+'-notes'} className="task-notes" hidden={!notesOpen}>
      {comments.map(comment=><div className="comment" key={comment.id}><Markdown text={comment.content||comment.rawContent}/>
        {(comment.attachments||[]).filter(live).map(att=>{
          const url=previews.files?.find?.(x=>x.attachmentId===att.id)?.url;
          return url ? <a key={att.id} href={url} target="_blank" rel="noreferrer"><img alt={att.fileName||'笔记照片'} src={url}/></a> :
            <span key={att.id}>{photoError?'照片暂不可用':'照片加载中'}</span>;
        })}<button disabled={busy} onClick={()=>mutate('todayTodo.commentDelete',{todoId:item.id,commentId:comment.id,baseVersion:item.version})}>删除笔记</button></div>)}
      {photoError && <p className="error">{photoError}<button onClick={preview}>重新加载照片</button></p>}
      <WebNoteComposer item={item} store={store} draftScope={draftScope} call={call} mutate={mutate} busy={busy}/>
    </div>
  </article>;
}
function Trash({ call, mutate, busy }) {
  const [items, setItems] = useState([]), [error, setError] = useState('');
  return <details className="history" onToggle={async e => { if (e.currentTarget.open) try { setItems((await call('trash.list')).items || []); } catch (e) { setError(e.message); } }}><summary>回收站</summary>{error && <p>{error}</p>}{items.map(item => <div key={item.id}><span>{item.title || item.date || item.id}</span><button disabled={busy} onClick={async () => { if(await mutate('trash.restore', { id: item.id, entityType: item.entityType, baseVersion: item.version, expectedTrashedAt: item.trashedAt })) setItems(rows=>rows.filter(row=>row.id!==item.id)); }}>恢复</button></div>)}</details>;
}
createRoot(document.getElementById('root')).render(<WebApp />);
import DesktopScan from './desktop-scan.jsx';
