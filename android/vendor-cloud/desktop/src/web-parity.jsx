import React, { useState } from 'react';
import { GearSix, ShieldCheck, CloudCheck, CaretLeft, CaretRight, CalendarBlank, DownloadSimple, Trash } from '@phosphor-icons/react';
import { recordDate } from '../../web/record-presentation.mjs';

export function CompletionCalendar({ dates, value, onChange }) {
  const [open, setOpen] = useState(false), [month, setMonth] = useState(() => (dates[0] || new Date().toISOString()).slice(0, 7));
  const [year, number] = month.split('-').map(Number), total = new Date(year, number, 0).getDate();
  const first = (new Date(year, number - 1, 1).getDay() + 6) % 7;
  function shift(delta) { const d = new Date(year, number - 1 + delta, 1); setMonth(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`); }
  return <div className="completion-calendar"><button className="calendar-toggle" aria-expanded={open} onClick={() => { if(!open && (value || dates[0])) setMonth((value || dates[0]).slice(0,7)); setOpen(!open); }}><CalendarBlank size={18} /><strong>{value || '按完成日期筛选'}</strong><span>{open ? '收起选择' : '展开选择'}</span></button>{open && <div className="calendar-panel"><div className="section-title"><button aria-label="上个月" onClick={() => shift(-1)}><CaretLeft /></button><strong>{year} 年 {number} 月</strong><button aria-label="下个月" onClick={() => shift(1)}><CaretRight /></button></div><div className="calendar-grid">{'一二三四五六日'.split('').map(day => <small key={day}>{day}</small>)}{Array.from({length:first},(_,i)=><span key={'pad'+i}/>)}{Array.from({length:total},(_,i)=>{const day=`${month}-${String(i+1).padStart(2,'0')}`;return <button key={day} disabled={!dates.includes(day)} aria-label={`完成于 ${day}`} aria-pressed={value===day} onClick={()=>onChange(day)}>{i+1}</button>;})}</div><button className="text-action" onClick={()=>onChange('')}>查看全部完成记录</button></div>}</div>;
}

const DELETE_CONFIRM = '注销我的账号';

function DeleteAccount({ busy, exportData, deleteAccount, askPassword }) {
  const [open, setOpen] = useState(false), [typed, setTyped] = useState(''), [password, setPassword] = useState('');
  return <section className="settings-card danger-card"><h2><Trash size={22}/>注销账号</h2>
    <p>注销会永久删除这个个人空间里的待办、小记、灵光一现、上传的照片，以及邮箱、微信的登录关联。删除后无法恢复，电脑端和小程序也无法再读取这些内容。</p>
    {!open ? <div className="settings-buttons"><button className="danger-button" disabled={busy} onClick={() => setOpen(true)}>我要注销账号</button></div>
      : <div className="delete-confirm"><p>建议先 <button className="text-action" onClick={exportData}>导出一份数据</button>。确认注销请在下方输入「{DELETE_CONFIRM}」。</p>
        <input aria-label="注销确认文字" value={typed} onChange={e => setTyped(e.target.value)} placeholder={DELETE_CONFIRM} autoComplete="off"/>
        {askPassword && <><p className="muted">填写登录密码，会同时注销腾讯云 CloudBase 上的登录账号；不填只删除笔记数据，该邮箱以后仍可重新注册。</p>
          <input aria-label="登录密码（可选）" type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="登录密码（可选）" autoComplete="current-password"/></>}
        <div className="settings-buttons"><button className="danger-button" disabled={busy || typed.trim() !== DELETE_CONFIRM} onClick={() => deleteAccount(typed.trim(), askPassword ? password : '')}>永久注销</button><button disabled={busy} onClick={() => { setOpen(false); setTyped(''); setPassword(''); }}>取消</button></div></div>}
  </section>;
}

export function WebSettings({ session, accountName, pending, cache, refresh, busy, exportData, logout, deleteAccount, bindEmail, phone = false, offline = false, syncReceipt = '' }) {
  const device = phone ? '这台手机' : '此浏览器';
  return <><div className="page-heading"><div><p className="eyebrow"><GearSix size={18}/>设置与连接</p><h1>让记录保持连接</h1></div></div>
    <section className="settings-card">
      <div className="mobile-sync-head">
        <span className="mobile-prefs-icon" aria-hidden="true"><CloudCheck size={19} weight="duotone" /></span>
        <div>
          <h2>账号与三端同步</h2>
          <p>与电脑端、小程序实时共享同一份笔记空间</p>
        </div>
        <span className={'saved-pill' + (offline ? ' is-offline' : '')}>{offline ? '离线' : '已连接'}</span>
      </div>
      <div className="settings-row"><span>同步空间</span><strong>{accountName}</strong></div>
      <div className="settings-row"><span>登录方式</span><strong>{session.authMethod === 'email' ? `邮箱 ${session.maskedEmail || ''}` : session.authMethod === 'phone' ? `手机 ${session.maskedPhone || ''}` : '微信身份登录'}</strong></div>
      <div className="settings-row"><span>最近同步</span><strong>{cache.syncedAt ? new Date(cache.syncedAt).toLocaleString('zh-CN') : '尚未同步'}</strong></div>
      {syncReceipt && <p className="last-sync-receipt">{syncReceipt}</p>}
      <div className="settings-row"><span>等待上传</span><strong>{pending.length} 项</strong></div>
      <div className="settings-buttons"><button disabled={busy} onClick={refresh}>同步刷新</button>{session.capabilities?.email && session.authMethod !== 'email' && <button disabled={busy} onClick={bindEmail}>绑定邮箱</button>}<button disabled={busy} onClick={logout}>退出 / 切换账号</button></div>
      <p className="muted">切换账号时，未上传的离线记录会自动保留在原账号。</p>
    </section>
    <section className="settings-card"><h2><ShieldCheck size={22}/>原文与数据保护</h2><p>原文先保存，再交给 AI 整理。断网时，待上传的记录和草稿保存在{device}。</p><div className="settings-buttons"><button onClick={exportData}><DownloadSimple size={16}/>导出已接收的记录和待上传内容</button></div></section>
    <section className="settings-card"><h2>AI 整理</h2><p>沿用当前空间的云端整理服务。灵光一现可以“只记下来”或“记下并整理”；今日小记保留用户原文，轻整理后补充当天完成的待办。</p><p className="muted">网站无需填写模型密钥。电脑端的本地模型、Codex 对话扫描、文件夹监控仍在 Windows 应用中设置。</p></section>
    {deleteAccount && <DeleteAccount busy={busy} exportData={exportData} deleteAccount={deleteAccount} askPassword={['email', 'phone'].includes(session.authMethod)}/>}
  </>;
}

export function DiaryOverview({ day, date, todos, Markdown, setOriginal }) {
  const inputs=(day?.manualInputs || []).filter(row=>!row.deletedAt);
  const done=todos.filter(row=>row.status==='done' && recordDate(row.completedAt)===date);
  const added=todos.filter(row=>recordDate(row.proposedAt || row.createdAt)===date && !row.carriedFromId);
  return <section className="diary-overview"><div className="section-title"><strong>一眼看完今天</strong><small>{day?.updatedAt ? new Date(day.updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })+' 更新' : '原文会一直保留'}</small></div>
    {day?.summary ? <Markdown text={day.summary}/> : inputs.length ? <Markdown text={inputs.map(x=>x.content).join('\n\n')}/> : <p className="muted">写下今天的感悟，整理稿会显示在这里。</p>}
    <div className="diary-stats"><span><strong>{inputs.length}</strong> 段原始记录</span><span><strong>{added.length}</strong> 条新待办</span><span><strong>{done.length}</strong> 条实际完成</span></div>
    {!!inputs.length && <div className="actions"><button onClick={()=>setOriginal(inputs.map(x=>x.content).join('\n\n'))}>查看全部原文</button><details><summary>Markdown 源码</summary><pre>{day?.summary || inputs.map(x=>x.content).join('\n\n')}</pre></details></div>}
    {day?.organizationStatus==='failed' && <p className="error">整理暂停，原文已保留，可以继续整理。</p>}
  </section>;
}
