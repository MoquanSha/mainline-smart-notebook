import React from "react";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowsDownUp,
  Check,
  CheckCircle,
  Folders,
  GearSix,
  Lightbulb,
  MagnifyingGlass,
  Notebook,
} from "@phosphor-icons/react";

export const pages = [
  ["todos", "今日待办", CheckCircle],
  ["journal", "灵光一现", Lightbulb],
  ["diary", "今日小记", Notebook],
  ["archive", "数据档案", Folders],
];

export function NotebookTop({
  tab,
  go,
  icon,
  status,
  busy,
  refresh,
  undo,
  searchOpen,
  onToggleSearch,
  onOpenSort,
  sortActive,
}) {
  if (tab === "settings") {
    return (
      <header className="notebook-top is-subpage">
        <button type="button" className="top-back-btn" aria-label="返回" onClick={() => go("todos")}>
          <ArrowLeft size={20} weight="bold" />
          <span>设置与连接</span>
        </button>
        <div className="header-actions">
          {refresh && (
            <button
              type="button"
              className={"sync-badge " + (status === "已同步" ? "synced" : status.startsWith("离线") ? "is-offline" : "")}
              aria-label="同步刷新"
              disabled={busy}
              onClick={refresh}
            >
              {status === "已同步" ? <Check size={13} weight="bold" /> : <ArrowClockwise size={13} className={busy ? "is-spinning" : ""} />}
              <span>{status}</span>
            </button>
          )}
        </div>
      </header>
    );
  }

  return (
    <header className="notebook-top">
      <button
        type="button"
        className="notebook-brand"
        aria-label="返回今日待办"
        onClick={() => go("todos")}
      >
        <span className="brand-icon-wrap"><img src={icon} alt="" /></span>
        <strong>主线笔记</strong>
      </button>
      <div className="header-actions">
        {refresh && (
          <button
            type="button"
            className={"sync-badge " + (status === "已同步" ? "synced" : status.startsWith("离线") ? "is-offline" : "")}
            aria-label="同步刷新"
            disabled={busy}
            onClick={refresh}
          >
            {status === "已同步" ? <Check size={13} weight="bold" /> : <ArrowClockwise size={13} className={busy ? "is-spinning" : ""} />}
            <span>{status}</span>
          </button>
        )}
        {!refresh && <small className="guest-status">本机</small>}
        {tab === "todos" && onToggleSearch && (
          <button
            type="button"
            className="top-icon"
            aria-label={searchOpen ? "关闭搜索" : "搜索待办"}
            aria-pressed={Boolean(searchOpen)}
            onClick={onToggleSearch}
          >
            <MagnifyingGlass size={19} weight={searchOpen ? "bold" : "regular"} />
          </button>
        )}
        {tab === "todos" && onOpenSort && (
          <button
            type="button"
            className="top-icon"
            aria-label="待办排序方式"
            aria-pressed={Boolean(sortActive)}
            onClick={onOpenSort}
          >
            <ArrowsDownUp size={19} weight={sortActive ? "bold" : "regular"} />
          </button>
        )}
        {undo && (
          <button type="button" className="top-icon" aria-label="撤销上一步" disabled={busy} onClick={undo}>
            <ArrowCounterClockwise size={19} />
          </button>
        )}
        <button
          type="button"
          className="top-icon"
          aria-label="设置与连接"
          onClick={() => go("settings")}
        >
          <GearSix size={20} />
        </button>
      </div>
    </header>
  );
}

export function NotebookNav({ tab, go, todoCount = 0 }) {
  if (tab === "settings") return null;
  return (
    <nav className="notebook-nav" aria-label="主要导航">
      {pages.map(([id, label, Icon]) => (
        <button
          key={id}
          type="button"
          aria-label={label}
          aria-current={tab === id ? "page" : undefined}
          onClick={() => go(id)}
        >
          <span className="nav-icon-pill">
            <Icon size={20} weight={tab === id ? "fill" : "regular"} />
            {id === "todos" && todoCount > 0 && (
              <em className="nav-badge" aria-label={`${todoCount} 项待办`}>
                {todoCount > 99 ? "99+" : todoCount}
              </em>
            )}
          </span>
          <span className="nav-label">{label}</span>
        </button>
      ))}
    </nav>
  );
}
