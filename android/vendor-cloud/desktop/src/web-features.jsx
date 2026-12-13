import React, { useRef, useState } from 'react';
import { Star, EyeSlash, Tray, CaretRight, MagnifyingGlass } from '@phosphor-icons/react';
import { isLive, recordDate, journalDate, journalBody, journalGroups, supplements, completedTodos } from '../../web/record-presentation.mjs';
import { CompletionCalendar } from './web-parity.jsx';

export function JournalCard({ item, mutate, busy, Markdown, setOriginal, MobileActions }) {
  const [text, setText] = useState(''), [expanded, setExpanded] = useState(false);
  const body = journalBody(item), notes = supplements(item);
  const long = body.length > 650 || body.split('\n').length > 12;
  const source = { manual: '手动记录', wechat: '小程序', wechat_mp: '小程序', desktop: '电脑', codex: 'Codex', import: '导入' }[item.source] || '笔记';
  const original = item.rawContent || item.content || '';
  const organize = () => mutate('journal.organizationStep', { entryId: item.id, retry: true });
  const favorite = () => mutate('capture.setFavorite', { id: item.id, favorited: !item.favoritedAt, baseVersion: item.version });
  const visibility = () => mutate(item.hiddenAt ? 'capture.restoreHidden' : 'capture.hide', { id: item.id, baseVersion: item.version });
  const trash = () => mutate('journal.delete', { entryId: item.id, baseVersion: item.version });
  const editor = !item.hiddenAt && <>
    <textarea aria-label="补充笔记" placeholder={MobileActions ? '写下想补充的内容…' : undefined} value={text} onChange={e => setText(e.target.value)} />
    <button type="button" className={MobileActions ? 'save-journal-supplement' : undefined} disabled={busy || !text.trim()} onClick={async () => {
      const submitted = text;
      if (await mutate('journal.append', { entryId: item.id, content: submitted, supplementId: 'web_' + crypto.randomUUID().replaceAll('-', '') })) {
        setText(current => current === submitted ? '' : current);
      }
    }}>保存补充</button>
  </>;
  return <article className={'record journal-card' + (item.favoritedAt ? ' favorite-record' : '') + (item.hiddenAt ? ' hidden-record' : '')}>
    <div className="record-meta"><span>{source} · {journalDate(item)} {String(item.occurredAt || '').includes('T') ? new Date(item.occurredAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''}</span>{(item.hiddenAt || item.favoritedAt) && <span>{item.hiddenAt ? '已隐藏' : '★ 已收藏'}</span>}</div>
    {item.journalTitle && <h3>{item.journalTitle}</h3>}
    <div className={long && !expanded ? 'record-content collapsed' : 'record-content'}><Markdown text={body} /></div>
    {long && <button className="text-action" onClick={() => setExpanded(!expanded)}>{expanded ? '收起全文' : '展开全文'}</button>}
    {!!item.checklistItems?.length && <div className="journal-checklist" aria-label="可勾选清单">{item.checklistItems.filter(isLive).map(row => <label key={row.id}>
      <input type="checkbox" checked={Boolean(row.done ?? row.checked)} disabled={busy || !!item.hiddenAt} onChange={event => mutate('journal.toggleItem', { entryId: item.id, itemId: row.id, done: event.target.checked, baseVersion: item.version })} /><span>{row.text || row.title || row.content}</span>
    </label>)}</div>}
    {!!notes.length && <section className="supplement-card" aria-label="补充笔记"><strong>补充笔记</strong>{notes.map((note, index) => <div key={note.id || index}><Markdown text={note.content} /><small>{note.createdAt ? new Date(note.createdAt).toLocaleString('zh-CN') : ''}</small></div>)}</section>}
    {item.organizationStatus === 'failed' && <p className="error">整理暂停，原文已保留。</p>}
    {MobileActions ? <MobileActions title={item.journalTitle || ''} original={original} markdown={body} busy={busy}
      favorite={!!item.favoritedAt} hidden={!!item.hiddenAt} supplement={editor} onFavorite={favorite}
      onOrganize={organize} onVisibility={(!item.favoritedAt || item.hiddenAt) ? visibility : undefined} onTrash={trash} /> : <>
    <div className="actions">
      <button onClick={() => setOriginal(original)}>查看原文</button>
      <button disabled={busy} onClick={organize}>重新整理</button>
      <button disabled={busy} onClick={favorite}>{item.favoritedAt ? '取消收藏' : '收藏'}</button>
      {(!item.favoritedAt || item.hiddenAt) && <button disabled={busy} onClick={visibility}>{item.hiddenAt ? '恢复显示' : '隐藏'}</button>}
      <details className="markdown-source"><summary>Markdown 源码</summary><pre>{body}</pre></details>
      <button disabled={busy} onClick={() => { if (confirm('将这条笔记移到回收站？15 天内可恢复。')) trash(); }}>移到回收站</button>
    </div>
    {editor && <details><summary>补充</summary>{editor}</details>}
    </>}
  </article>;
}

export function JournalSections({ items, days = [], date, query, setQuery, ...props }) {
  const groups = journalGroups(items, date, query), [historyDate, setHistoryDate] = useState('');
  const list = rows => rows.map(item => <JournalCard key={item.id} item={item} {...props} />);
  return <>
    <div className="journal-search-wrap"><MagnifyingGlass size={16} aria-hidden="true" /><input className="search" aria-label="搜索灵光一现" placeholder="搜索标题、原文和补充笔记…" value={query} onChange={e => setQuery(e.target.value)} /></div>
    {groups.favorites.length > 0 && <details className="record-group favorites-group"><summary><Star size={16} weight="fill" />收藏 <span>{groups.favorites.length}</span></summary>{list(groups.favorites)}</details>}
    <div className="section-title"><h2>{date === recordDate(new Date().toISOString()) ? '今天记下的' : date + ' 的记录'}</h2><span>{groups.today.length} 条</span></div>
    {groups.today.length ? list(groups.today) : <div className="empty">今天还没有记录，点右下角 + 随时记一笔。</div>}
    {groups.hidden.length > 0 && <details className="history"><summary><EyeSlash size={16} />隐藏记录 · {groups.hidden.length} 条</summary>{list(groups.hidden)}</details>}
    {groups.history.length > 0 && <details className="history" open={query ? true : undefined}><summary>历史笔记 · {groups.history.reduce((n, day) => n + day.entries.length, 0)} 条</summary>
      <label className="filter-row">按记录日期查看<select aria-label="历史笔记日期" value={historyDate} onChange={e => setHistoryDate(e.target.value)}><option value="">全部日期</option>{groups.history.map(day => <option key={day.date}>{day.date}</option>)}</select></label>
      {groups.history.filter(day => !historyDate || day.date === historyDate).map(day => <section key={day.date}><h3 className="history-date">{day.date}</h3>{list(day.entries)}</section>)}
    </details>}
  </>;
}

export function CompletedHistory({ items, render }) {
  const [date, setDate] = useState(''), [order, setOrder] = useState('newest');
  const all = completedTodos(items), dates = [...new Set(all.map(row => recordDate(row.completedAt)).filter(Boolean))];
  const rows = completedTodos(items, date); if (order === 'oldest') rows.reverse();
  return <section className="completion-history"><div className="section-title"><div><h2>完成记录</h2><small>默认显示全部，只有存在完成记录的日期可以选择</small></div><button onClick={()=>setDate('')}>查看全部 {all.length} 项</button></div>
    <CompletionCalendar dates={dates} value={date} onChange={setDate}/><div className="filter-row"><select aria-label="完成记录顺序" value={order} onChange={e => setOrder(e.target.value)}><option value="newest">最近完成在前</option><option value="oldest">较早完成在前</option></select></div>
    <div className="completed-scroll">{rows.length ? rows.map(render) : <p className="muted">这一天没有完成记录。</p>}</div>
  </section>;
}

export function DiaryContext({ items, date }) {
  const completed = completedTodos(items, date), added = items.filter(isLive).filter(row => recordDate(row.proposedAt || row.createdAt) === date && !row.carriedFromId && row.source !== 'carry_over');
  const notes = items.filter(isLive).flatMap(todo => (todo.comments || []).filter(isLive).filter(note => recordDate(note.createdAt) === date).map(note => ({ todo, note })));
  return <details className="history diary-context"><summary>待办补充 · 今天实际完成 {completed.length} 项</summary><p className="muted">你的感悟保留在小记正文，这里补充当天的待办变化。</p><div className="diary-context-grid"><section><h3>今天实际完成</h3>{completed.length ? <ul>{completed.map(row => <li key={row.id}>{row.title}</li>)}</ul> : <p className="muted">尚无完成记录</p>}</section><section><h3>今天新记下</h3><ul>{added.map(row => <li key={row.id}>{row.title}</li>)}</ul></section></div><details><summary>今天补充的待办笔记 · {notes.length}</summary>{notes.map(({ todo, note }) => <div key={todo.id + note.id}><strong>{todo.title}</strong><p>{note.content}</p></div>)}</details></details>;
}

export function ProposalInbox({ call, mutate, busy, Markdown }) {
  const [open,setOpen]=useState(false),[items,setItems]=useState([]),[loading,setLoading]=useState(false),[error,setError]=useState(''),[selected,setSelected]=useState([]),[notice,setNotice]=useState('');
  const inFlight=useRef(false);
  async function load(){
    if(inFlight.current)return;inFlight.current=true;setLoading(true);setError('');
    try{const result=await call('proposal.list');const rows=(result.proposals||[]).filter(isLive);setItems(rows);setSelected(ids=>ids.filter(id=>rows.some(row=>row.id===id&&row.status==='pending')));}catch(e){setError(e.message);}finally{inFlight.current=false;setLoading(false);}
  }
  async function decide(action,item,extra={}){
    if(await mutate(action,{id:item.id,baseVersion:Number(item.version||1),...(item.taskBaseVersion!==undefined?{taskBaseVersion:item.taskBaseVersion}:{}),...extra})){await load();return true;}return false;
  }
  async function applySelected(){
    const selections=items.filter(x=>selected.includes(x.id)&&x.status==='pending').map(x=>({id:x.id,baseVersion:Number(x.version||1),...(x.taskBaseVersion!==undefined?{taskBaseVersion:x.taskBaseVersion}:{})}));
    if(!selections.length)return;
    const result=await mutate('proposal.applyAll',{selections},{returnResult:true});
    if(result){setNotice(`已采用 ${result.applied||0} 项${result.failed?`，${result.failed} 项需重新检查，未强行覆盖`:''}`);await load();}
  }
  return <aside className={'proposal-rail'+(open?' is-open':'')}><button className="inbox-toggle" disabled={busy} aria-expanded={open} onClick={()=>{setOpen(!open);if(!open)void load();}}><Tray size={18}/><span>待确认建议</span><span className="proposal-toggle-hint">{open ? '收起' : '查看 AI 整理'}<CaretRight size={14} aria-hidden="true" /></span></button>{open&&<section className="proposal-panel" aria-label="待确认建议"><button className="close" onClick={()=>setOpen(false)}>关闭</button><h2>待确认</h2><p className="muted">查看或修改建议，确认后再写入待办或任务。</p>{loading&&<p role="status">正在读取…</p>}{error&&<p className="error">{error}<button onClick={load}>重试</button></p>}{notice&&<p role="status">{notice}</p>}{!loading&&!error&&!items.length&&<p>目前没有待确认内容。</p>}{items.some(x=>x.status==='pending')&&<div className="proposal-batch"><button disabled={busy||loading} onClick={()=>setSelected(items.filter(x=>x.status==='pending').slice(0,20).map(x=>x.id))}>选择前 20 项</button><button disabled={busy||loading||!selected.length} onClick={applySelected}>采用所选 {selected.length} 项</button><small>逐项校验版本，冲突项保留供你检查。</small></div>}{items.map(item=><ProposalItem key={item.id+':'+item.version} item={item} Markdown={Markdown} disabled={busy||loading} decide={decide} selected={selected.includes(item.id)} select={checked=>setSelected(ids=>checked?[...ids,item.id].slice(0,20):ids.filter(id=>id!==item.id))}/>)}</section>}</aside>;
}

function ProposalItem({item,Markdown,disabled,decide,selected,select}){
  const [editing,setEditing]=useState(false),[title,setTitle]=useState(item.title||''),[detail,setDetail]=useState(item.detail||'');
  return <article className="proposal-card"><small>{item.status==='deferred'?'稍后处理':'待确认'} · {item.type==='today_todo'?'今日待办建议':'整理建议'}</small>{item.status==='pending'&&<label className="proposal-select"><input type="checkbox" aria-label={`选择建议 ${item.title}`} checked={selected} disabled={disabled} onChange={e=>select(e.target.checked)}/>选择</label>}{editing?<><input aria-label="建议标题" maxLength={120} value={title} onChange={e=>setTitle(e.target.value)}/><textarea aria-label="建议说明" maxLength={5000} value={detail} onChange={e=>setDetail(e.target.value)}/></>:<><h3>{item.title}</h3><Markdown text={item.detail||item.reason||item.description||''}/></>}{item.sourcePreview&&<details><summary>查看来源</summary><p>{item.sourcePreview}</p></details>}<div className="actions">{editing?<><button disabled={disabled||!title.trim()} onClick={async()=>{if(await decide('proposal.update',item,{patch:{title:title.trim(),detail:detail.trim()}}))setEditing(false);}}>保存修改</button><button disabled={disabled} onClick={()=>setEditing(false)}>取消</button></>:<><button disabled={disabled} onClick={()=>setEditing(true)}>修改</button><button disabled={disabled} onClick={()=>decide('proposal.reject',item)}>忽略</button>{item.status==='deferred'?<button disabled={disabled} onClick={()=>decide('proposal.restore',item)}>恢复待确认</button>:<><button disabled={disabled} onClick={()=>decide('proposal.defer',item)}>稍后</button><button disabled={disabled} onClick={()=>decide('proposal.apply',item)}>采用</button></>}</>}</div></article>;
}

export function ArchiveRecords({ collections, Markdown, setOriginal }) {
  const [kind, setKind] = useState('captures'), [query, setQuery] = useState(''), [date, setDate] = useState('');
  const rows = (collections[kind] || []).filter(row => (!date || recordDate(row.journalDate || row.date || row.occurredAt || row.createdAt) === date) && JSON.stringify([row.title, row.journalTitle, row.content, row.rawContent, row.summary, (row.manualInputs||[]).map(x=>x.content), supplements(row)]).toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  return <section className="archive-records"><h2>查找原始记录</h2><div className="filter-row"><select aria-label="档案类型" value={kind} onChange={e => setKind(e.target.value)}><option value="captures">灵光一现</option><option value="daily_tasks">待办记录</option><option value="day_records">今日小记</option></select><input aria-label="档案日期" type="date" value={date} onChange={e => setDate(e.target.value)} /><button onClick={() => setDate('')}>全部日期</button></div><input className="search" aria-label="搜索数据档案" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索标题和原文…" /><p className="muted">{rows.length} 条记录</p>{rows.map(row => <details className="archive-row" key={row.id}><summary>{row.journalTitle || row.title || row.date || String(row.content || row.rawContent || '').slice(0, 60) || '原始记录'}<small> {recordDate(row.journalDate || row.date || row.occurredAt)}</small></summary><Markdown text={row.content || row.rawContent || row.summary || ''} />{supplements(row).map((note, index) => <div key={note.id || index}><strong>补充</strong><Markdown text={note.content} /></div>)}<button onClick={() => setOriginal(row.rawContent || row.content || (row.manualInputs || []).map(x => x.content).join('\n\n') || row.title || '')}>查看原文</button></details>)}</section>;
}
