import React, {useCallback, useEffect, useRef, useState} from "react";
import {createRoot} from "react-dom/client";
import {ArchiveBoxIcon as ArchiveBox, ArrowCounterClockwise, BookOpenText, CheckCircle, GearSix, NotePencil} from "@phosphor-icons/react";
import {TodayTodoView, JournalView, DailyDiaryView, RecordsView} from "../frontend/App";
import type {NotebookState} from "../frontend/types";
import {applyLocal} from "./storage";
import {SaveNotice, savedMessage, useSaveNotice} from "./save-feedback";
import "../frontend/todo-columns.css";
import "./mobile.css";
import "./phone-capture.css";
import {JournalCardActions, dismissJournalSheet} from "./JournalCardActions";

const tabs = [
  {id:"todos",label:"今日待办",Icon:CheckCircle}, {id:"journal",label:"灵光一现",Icon:BookOpenText},
  {id:"diary",label:"今日小记",Icon:NotePencil}, {id:"records",label:"数据档案",Icon:ArchiveBox},
] as const;
type Tab = typeof tabs[number]["id"] | "settings";
function PhoneNotebook() {
  const [tab,setTab] = useState<Tab>("todos");
  const [book,setBook] = useState<NotebookState | null>(null);
  const [error,setError] = useState("");
  const [pending,setPending] = useState(0);
  const [notice, notify] = useSaveNotice();
  const scroll = useRef<HTMLDivElement>(null);
  const change = useCallback(async (action: string, payload: Record<string,unknown> = {}) => {
    setPending(n=>n+1); setError("");
    try {
      const next = await applyLocal(action,payload);
      setBook(next);
      if(action !== "mobile.open") notify(savedMessage(action, null, payload) + " · 本机");
      return next;
    }
    catch(e) { setError(e instanceof Error ? e.message : "手机未能保存，请重试"); throw e; }
    finally { setPending(n=>n-1); }
  },[notify]);
  useEffect(() => {
    let date = new Date().toDateString();
    const open = () => {void change("mobile.open").catch(()=>{});};
    const resume = () => {
      const today = new Date().toDateString();
      if (!document.hidden && date !== today) {date=today;open();}
    };
    open(); document.addEventListener("visibilitychange",resume);
    return () => document.removeEventListener("visibilitychange",resume);
  },[change]);
  useEffect(()=>{scroll.current?.scrollTo(0,0);},[tab]);
  useEffect(()=>{
    const back=()=>{if(dismissJournalSheet())return true;if(tab==="todos")return false;setTab("todos");return true;};
    Object.assign(window,{backInNotebook:back});
    return ()=>{Reflect.deleteProperty(window,"backInNotebook");};
  },[tab]);
  const openJournal = () => setTab("journal");
  const organize = async (ids?: string[]) => { await change("mobile.organize",{ids}); };
  const importText = async (file:File) => { await change("data.import",{text:await file.text(),filename:file.name}); };
  return <div className="phone-shell">
    <header className="phone-top"><img src="/icon.png" alt=""/><strong>主线笔记</strong>
      <small>本机笔记</small><div className="phone-actions">
      <button disabled={!book?.actionHistory.length || Boolean(pending)} aria-label="撤销" onClick={()=>void change("undo").catch(()=>{})}><ArrowCounterClockwise size={20}/></button>
      <button aria-label="设置与连接" aria-pressed={tab==="settings"} onClick={()=>setTab("settings")}><GearSix size={21}/></button>
    </div></header>
    <div className="phone-scroll" ref={scroll}>
      {error && <div className="phone-error" role="alert">{error}<button onClick={()=>book?setError(""):void change("mobile.open").catch(()=>{})}>{book?"关闭":"重试"}</button></div>}
      {!book && !error && <div className="phone-loading" role="status">正在打开本机笔记…</div>}
      {book && <>
        {tab==="todos" && <TodayTodoView state={book} onAction={change} localOnly uiPrefs={{ themeStyle: "classic", composerMode: "classic-3row", todoListStyle: "classic", showTopColumnBar: true, autoAssignColumn: true, defaultComposerColumn: "__auto__", defaultTodoSplitMode: "single" }}/>}
        {tab==="journal" && <JournalView state={book} busy={pending?"正在保存":""} onAction={change} onOrganize={organize} onImport={importText} MobileActions={JournalCardActions}/>}
        {tab==="diary" && <DailyDiaryView state={book} onAction={change} onGoJournal={openJournal}/>}
        {tab==="records" && <RecordsView state={book} onAction={change}/>}
        {tab==="settings" && <main className="wide-view phone-settings"><h1>设置与连接</h1>
          <h2>本地数据</h2><p>笔记保存在这台手机。卸载应用会清除此手机上的本地数据。</p>
          <h2>账号与同步</h2><p>使用电脑上的账号打开云端笔记。本机笔记单独保存在此手机。</p><a className="primary-button" href="https://YOUR_CLOUDBASE_DOMAIN/android-notebook/index.html">微信 / 邮箱登录</a>
          <h2>应用版本</h2><p>1.1.64 · 安卓版 14</p></main>}
      </>}
    </div>
    <SaveNotice notice={notice}/>
    <nav className="phone-tabs" aria-label="主要导航">{tabs.map(({id,label,Icon})=>
      <button key={id} aria-current={tab===id?"page":undefined} onClick={()=>setTab(id)}>
        <Icon size={21} weight={tab===id?"fill":"regular"}/><span>{label}</span></button>)}</nav>
  </div>;
}
createRoot(document.getElementById("root")!).render(<PhoneNotebook/>);
