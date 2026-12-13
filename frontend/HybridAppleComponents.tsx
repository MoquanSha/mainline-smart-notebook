import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Article,
  CalendarBlank,
  Check,
  GearSix,
  Lightbulb,
  ListChecks,
  NotePencil,
  PencilSimple,
  Plus,
  PushPin,
  SidebarSimple,
  Sliders,
  Sparkle,
  Trash,
} from "@phosphor-icons/react";
import type { DailyTask, NotebookState, TodoColumn, ViewName } from "./types";
import packageMetadata from "../runtime/app/package.json";
import { ColumnPicker, collectColumns, columnStyle } from "./TodoColumns";
import { submitTodoOnCtrlEnter } from "./todoSubmitShortcut";

const brandIcon = new URL("../assets/mainline-notes.ico", import.meta.url).href;

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        macWindow?: {
          postMessage: (msg: string) => void;
        };
      };
    };
  }
}

export type ThemeStyle = "classic" | "apple-light" | "apple-dark" | "apple-auto";
export type ComposerMode = "classic-3row" | "collapsible" | "single-line";
export type TodoListStyle = "classic" | "apple-grouped";
export type TodoSplitMode = "single" | "multi";

export interface UiPreferences {
  themeStyle: ThemeStyle;
  composerMode: ComposerMode;
  todoListStyle: TodoListStyle;
  showTopColumnBar: boolean;
  autoAssignColumn: boolean;
  defaultComposerColumn: string;
  defaultTodoSplitMode: TodoSplitMode;
}

const UI_PREFS_KEY = "mainline-notebook.ui-preferences-v1";

const DEFAULT_UI_PREFS: UiPreferences = {
  themeStyle: "classic",
  composerMode: "classic-3row",
  todoListStyle: "classic",
  showTopColumnBar: false,
  autoAssignColumn: true,
  defaultComposerColumn: "__auto__",
  defaultTodoSplitMode: "single",
};

export function useUiPreferences() {
  const [prefs, setPrefs] = useState<UiPreferences>(() => {
    try {
      const raw = localStorage.getItem(UI_PREFS_KEY);
      if (!raw) return DEFAULT_UI_PREFS;
      const parsed = JSON.parse(raw) as Partial<UiPreferences>;
      const autoAssign = parsed.autoAssignColumn !== false;
      const defaultCol = typeof parsed.defaultComposerColumn === "string" && parsed.defaultComposerColumn
        ? parsed.defaultComposerColumn
        : (autoAssign ? "__auto__" : "__none__");
      return {
        themeStyle:
          parsed.themeStyle === "apple-light" ||
          parsed.themeStyle === "apple-dark" ||
          parsed.themeStyle === "apple-auto"
            ? parsed.themeStyle
            : "classic",
        composerMode:
          parsed.composerMode === "collapsible" || parsed.composerMode === "single-line"
            ? parsed.composerMode
            : "classic-3row",
        todoListStyle: parsed.todoListStyle === "apple-grouped" ? "apple-grouped" : "classic",
        showTopColumnBar: Boolean(parsed.showTopColumnBar),
        autoAssignColumn: defaultCol === "__auto__",
        defaultComposerColumn: defaultCol,
        defaultTodoSplitMode: parsed.defaultTodoSplitMode === "multi" ? "multi" : "single",
      };
    } catch {
      return DEFAULT_UI_PREFS;
    }
  });

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.uiTheme = prefs.themeStyle;
    try {
      localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
    } catch { /* ignore */ }

    const nativeAppearance =
      prefs.themeStyle === "apple-dark"
        ? "appearance:dark"
        : prefs.themeStyle === "apple-auto"
          ? "appearance:auto"
          : "appearance:light";
    window.webkit?.messageHandlers?.macWindow?.postMessage(nativeAppearance);
  }, [prefs]);

  const updatePrefs = (patch: Partial<UiPreferences>) => {
    setPrefs(prev => ({ ...prev, ...patch }));
  };

  return { prefs, updatePrefs };
}

const NORTH_STAR_RE = /^主线\s*[:：]\s*(.+)$/;
const palette = [
  ["靛蓝", "#5367d9"],
  ["松绿", "#287459"],
  ["琥珀", "#c57b1c"],
  ["紫罗兰", "#7c52cc"],
  ["青蓝", "#2678b5"],
  ["玫红", "#c84b6b"],
];

export function isNorthStarTodo(todo: DailyTask): boolean {
  return NORTH_STAR_RE.test((todo.title || "").trim());
}

export function extractNorthStarText(todo: DailyTask): string {
  const m = NORTH_STAR_RE.exec((todo.title || "").trim());
  return m ? m[1].trim() : todo.title.trim();
}

export function handleMacWindowDrag(e: ReactMouseEvent<HTMLElement>) {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target.closest("button, input, textarea, select, a, label, [role='button']")) return;
  window.webkit?.messageHandlers?.macWindow?.postMessage("drag");
}

export function handleMacWindowDoubleClick(e: ReactMouseEvent<HTMLElement>) {
  const target = e.target as HTMLElement | null;
  if (target?.closest("button, input, textarea, select, a, label, [role='button']")) return;
  window.webkit?.messageHandlers?.macWindow?.postMessage("zoom");
}

type ActionFn = (name: string, payload?: Record<string, unknown>) => Promise<NotebookState>;

export function HybridSidebar({
  state,
  view,
  setView,
  selectedColumn,
  onSelectColumn,
  columns,
  openTodos,
  collapsed,
  setCollapsed,
  onAction,
}: {
  state: NotebookState;
  view: ViewName;
  setView: (v: ViewName) => void;
  selectedColumn: string;
  onSelectColumn: (colId: string) => void;
  columns: TodoColumn[];
  openTodos: DailyTask[];
  collapsed: boolean;
  setCollapsed: (v: boolean) => void;
  onAction: ActionFn;
}) {
  const pendingCount = state.proposals.filter(p => p.status === "pending").length;

  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [colName, setColName] = useState("");
  const [colColor, setColColor] = useState(palette[0][1]);
  const [colSaving, setColSaving] = useState(false);
  const [sessionColIds, setSessionColIds] = useState<Set<string>>(() => new Set());

  const startEditCol = (col?: TodoColumn) => {
    setEditingColId(col?.id || "");
    setColName(col?.name || "");
    setColColor(col?.color || palette[columns.length % palette.length][1]);
  };

  const saveColumn = async (e: FormEvent) => {
    e.preventDefault();
    if (editingColId === null || colSaving || !colName.trim()) return;
    setColSaving(true);
    try {
      const next = await onAction("todayTodo.saveColumn", {
        columnId: editingColId,
        name: colName.trim(),
        color: colColor,
      });
      const saved = collectColumns(next).find(c => c.name === colName.trim());
      if (saved) {
        setSessionColIds(prev => new Set(prev).add(saved.id));
        setView("todos");
        onSelectColumn(saved.id);
      }
      setEditingColId(null);
    } catch { /* toast handled upstream */ }
    finally {
      setColSaving(false);
    }
  };

  const deleteColumn = async () => {
    if (!editingColId || colSaving) return;
    const col = columns.find(c => c.id === editingColId);
    const count = openTodos.filter(t => t.todoColumn?.id === editingColId).length;
    const msg = count > 0
      ? `确定删除分栏「${col?.name || ""}」吗？栏内的 ${count} 条待办会保留在「今日待办」中。`
      : `确定删除空分栏「${col?.name || ""}」吗？`;
    if (!window.confirm(msg)) return;
    setColSaving(true);
    try {
      await onAction("todayTodo.deleteColumn", { columnId: editingColId });
      if (selectedColumn === editingColId) onSelectColumn("*");
      setEditingColId(null);
    } catch { /* toast handled upstream */ }
    finally {
      setColSaving(false);
    }
  };

  const knownColIds = new Set(columns.map(c => c.id));
  const unassignedCount = openTodos.filter(t => !t.todoColumn?.id || !knownColIds.has(t.todoColumn.id)).length;
  const sidebarColumns = columns.filter(c =>
    openTodos.some(t => t.todoColumn?.id === c.id) || selectedColumn === c.id || sessionColIds.has(c.id),
  );

  return (
    <aside className={`apple-sidebar ${collapsed ? "is-collapsed" : ""}`}>
      <div
        className="apple-sidebar-traffic-bar"
        onMouseDown={handleMacWindowDrag}
        onDoubleClick={handleMacWindowDoubleClick}
      >
        <div className="apple-traffic-spacer" aria-hidden="true" />
      </div>

      <div className="apple-brand-row">
        <button
          type="button"
          className="brand-mark apple-brand-mark"
          onClick={() => {
            setView("todos");
            onSelectColumn("*");
          }}
          aria-label="返回今日待办"
        >
          <img className="notebook-brand-icon" src={brandIcon} alt="" />
        </button>
        {!collapsed && (
          <div className="brand-copy apple-brand-copy">
            <strong>主线笔记</strong>
            <span>v{packageMetadata.version}</span>
          </div>
        )}
        <button
          type="button"
          className="apple-icon-btn apple-sidebar-toggle"
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
          onClick={() => setCollapsed(!collapsed)}
        >
          <SidebarSimple size={18} weight="regular" />
        </button>
      </div>

      {!collapsed ? (
        <>
          <nav className="apple-nav-group" aria-label="主要视图">
            <button
              type="button"
              className={`apple-nav-row ${view === "todos" && selectedColumn === "*" ? "is-active" : ""}`}
              onClick={() => {
                setView("todos");
                onSelectColumn("*");
              }}
            >
              <ListChecks size={18} weight={view === "todos" && selectedColumn === "*" ? "bold" : "regular"} />
              <span className="apple-nav-label">今日待办</span>
              {openTodos.length > 0 && <span className="apple-nav-count">{openTodos.length}</span>}
            </button>

            <button
              type="button"
              className={`apple-nav-row ${view === "journal" ? "is-active" : ""}`}
              onClick={() => setView("journal")}
            >
              <Lightbulb size={18} weight={view === "journal" ? "bold" : "regular"} />
              <span className="apple-nav-label">灵光一现</span>
              {pendingCount > 0 && <span className="apple-nav-count">{pendingCount}</span>}
            </button>

            <button
              type="button"
              className={`apple-nav-row ${view === "tasks" ? "is-active" : ""}`}
              onClick={() => setView("tasks")}
            >
              <Article size={18} weight={view === "tasks" ? "bold" : "regular"} />
              <span className="apple-nav-label">今日小记</span>
            </button>
          </nav>

          <div className="apple-sidebar-section-header">
            <span>分栏</span>
          </div>

          <div className="apple-sidebar-columns" role="list">
            {sidebarColumns.map(col => {
              const colCount = openTodos.filter(t => t.todoColumn?.id === col.id).length;
              const isSelected = view === "todos" && selectedColumn === col.id;
              return (
                <div key={col.id} className={`apple-col-row ${isSelected ? "is-active" : ""}`} role="listitem">
                  <button
                    type="button"
                    className="apple-col-select"
                    onClick={() => {
                      setView("todos");
                      onSelectColumn(col.id);
                    }}
                  >
                    <i className="apple-col-dot" style={{ backgroundColor: col.color }} aria-hidden="true" />
                    <span className="apple-col-name">{col.name}</span>
                    <span className="apple-col-count">{colCount}</span>
                  </button>
                  <button
                    type="button"
                    className="apple-col-edit-btn"
                    title={`编辑或删除「${col.name}」`}
                    aria-label={`编辑分栏 ${col.name}`}
                    onClick={e => {
                      e.stopPropagation();
                      startEditCol(col);
                    }}
                  >
                    <PencilSimple size={13} />
                  </button>
                </div>
              );
            })}

            {(unassignedCount > 0 || selectedColumn === "__unassigned__") && (
              <div className={`apple-col-row ${view === "todos" && selectedColumn === "__unassigned__" ? "is-active" : ""}`} role="listitem">
                <button
                  type="button"
                  className="apple-col-select"
                  onClick={() => {
                    setView("todos");
                    onSelectColumn("__unassigned__");
                  }}
                >
                  <i
                    className="apple-col-dot"
                    style={{ backgroundColor: "transparent", border: "1.5px solid var(--hy-muted)", boxSizing: "border-box" }}
                    aria-hidden="true"
                  />
                  <span className="apple-col-name">无分栏</span>
                  <span className="apple-col-count">{unassignedCount}</span>
                </button>
              </div>
            )}

            <button
              type="button"
              className="apple-new-col-btn"
              onClick={() => startEditCol()}
            >
              <Plus size={14} weight="regular" />
              <span>新建分栏</span>
            </button>
          </div>

          {editingColId !== null && (
            <form className="apple-col-popover" onSubmit={saveColumn}>
              <input
                type="text"
                placeholder="分栏名称"
                maxLength={32}
                autoFocus
                required
                value={colName}
                onChange={e => setColName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Escape") setEditingColId(null);
                }}
              />
              <div className="apple-col-swatches">
                {palette.map(([label, hex]) => (
                  <button
                    key={hex}
                    type="button"
                    title={label}
                    aria-pressed={colColor === hex}
                    style={{ backgroundColor: hex }}
                    onClick={() => setColColor(hex)}
                  >
                    {colColor === hex ? "✓" : ""}
                  </button>
                ))}
              </div>
              <div className="apple-col-popover-actions">
                <button type="submit" className="apple-btn-primary" disabled={colSaving || !colName.trim()}>
                  保存
                </button>
                {Boolean(editingColId) && (
                  <button type="button" className="apple-btn-danger" disabled={colSaving} onClick={() => void deleteColumn()}>
                    删除
                  </button>
                )}
                <button type="button" className="apple-btn-ghost" onClick={() => setEditingColId(null)}>
                  取消
                </button>
              </div>
            </form>
          )}

          <div className="apple-sidebar-spacer" />

          <div className="apple-sidebar-footer">
            <button
              type="button"
              className={`apple-nav-row apple-footer-settings ${view === "settings" ? "is-active" : ""}`}
              onClick={() => setView("settings")}
            >
              <GearSix size={18} weight={view === "settings" ? "fill" : "regular"} />
              <span className="apple-nav-label">设置与连接</span>
            </button>
          </div>
        </>
      ) : (
        <nav className="apple-nav-collapsed" aria-label="收起态导航">
          <button
            type="button"
            className={`apple-icon-btn ${view === "todos" ? "is-active" : ""}`}
            title="今日待办"
            onClick={() => {
              setView("todos");
              onSelectColumn("*");
            }}
          >
            <ListChecks size={19} />
          </button>
          <button
            type="button"
            className={`apple-icon-btn ${view === "journal" ? "is-active" : ""}`}
            title="灵光一现"
            onClick={() => setView("journal")}
          >
            <Lightbulb size={19} />
          </button>
          <button
            type="button"
            className={`apple-icon-btn ${view === "tasks" ? "is-active" : ""}`}
            title="今日小记"
            onClick={() => setView("tasks")}
          >
            <Article size={19} />
          </button>
          <div className="apple-sidebar-spacer" />
          <button
            type="button"
            className={`apple-icon-btn ${view === "settings" ? "is-active" : ""}`}
            title="设置与连接"
            onClick={() => setView("settings")}
          >
            <GearSix size={19} />
          </button>
        </nav>
      )}
    </aside>
  );
}

export function HybridTodoComposer({
  mode,
  defaultComposerColumn = "__auto__",
  defaultTodoSplitMode = "single",
  isUnassignedView = false,
  inputRef,
  today,
  columns,
  activeColumn,
  disabled,
  onAddTodo,
}: {
  mode: ComposerMode;
  defaultComposerColumn?: string;
  defaultTodoSplitMode?: TodoSplitMode;
  isUnassignedView?: boolean;
  inputRef: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  today: string;
  columns: TodoColumn[];
  activeColumn?: TodoColumn;
  disabled: boolean;
  onAddTodo: (content: string, date: string, columnId: string, autoAssign: boolean, splitMode: TodoSplitMode) => Promise<void>;
}) {
  const resolvedDefault =
    defaultComposerColumn === "__none__" ||
    defaultComposerColumn === "__auto__" ||
    columns.some(c => c.id === defaultComposerColumn)
      ? defaultComposerColumn
      : "__auto__";
  const resolvedSplitDefault: TodoSplitMode = defaultTodoSplitMode === "multi" ? "multi" : "single";

  const textareaId = useId();
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [targetDate, setTargetDate] = useState(today);
  const [draftColumn, setDraftColumn] = useState(resolvedDefault);
  const [splitMode, setSplitMode] = useState<TodoSplitMode>(resolvedSplitDefault);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    setDraftColumn(resolvedDefault);
  }, [resolvedDefault]);

  useEffect(() => {
    setSplitMode(resolvedSplitDefault);
  }, [resolvedSplitDefault]);

  useEffect(() => {
    setTargetDate(prev => (prev < today ? today : prev));
  }, [today]);

  const trimmedDraft = draft.trim();
  const nonEmptyLineCount = trimmedDraft
    ? trimmedDraft.split(/\r?\n+/).map(s => s.trim()).filter(Boolean).length
    : 0;
  const looksMultiHint =
    nonEmptyLineCount >= 2 ||
    /[；;。！？]/.test(trimmedDraft.slice(0, -1)) ||
    /(?:另外|还有|其次|接着|然后|顺便|同时|以及)/.test(trimmedDraft) ||
    (trimmedDraft.match(/[，,]/g)?.length ?? 0) >= 2;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || submitting || disabled) return;
    setSubmitting(true);
    try {
      let colId = "";
      let autoAssign = false;
      if (isUnassignedView) {
        colId = "";
        autoAssign = false;
      } else if (activeColumn) {
        colId = activeColumn.id;
        autoAssign = false;
      } else if (draftColumn === "__auto__") {
        colId = "";
        autoAssign = true;
      } else if (draftColumn === "__none__") {
        colId = "";
        autoAssign = false;
      } else {
        colId = draftColumn;
        autoAssign = false;
      }
      await onAddTodo(text, targetDate, colId, autoAssign, splitMode);
      setDraft("");
      setTargetDate(today);
      setDraftColumn(resolvedDefault);
      setSplitMode(resolvedSplitDefault);
      if (mode === "collapsible") setExpanded(false);
    } finally {
      setSubmitting(false);
    }
  };

  // Mode 1 (Default): Original Always-Open 3-Row Composer with refined card borders
  if (mode === "classic-3row" || (mode === "collapsible" && (expanded || Boolean(draft.trim())))) {
    return (
      <form
        ref={formRef}
        className="todo-capture hybrid-classic-composer"
        onSubmit={e => void submit(e)}
        onBlur={e => {
          if (mode === "collapsible" && !e.currentTarget.contains(e.relatedTarget as Node | null) && !draft.trim()) {
            setExpanded(false);
          }
        }}
      >
        <div className="todo-entry-field">
          <div className="todo-entry-header">
            <label htmlFor={textareaId} className="todo-entry-title">新增待办</label>
            <div className="todo-split-toggle" role="radiogroup" aria-label="待办识别方式">
              <button
                type="button"
                role="radio"
                aria-checked={splitMode === "single"}
                className={`todo-split-pill${splitMode === "single" ? " is-active" : ""}`}
                title="整段内容作为 1 条待办保存，不会自动拆开"
                onClick={() => setSplitMode("single")}
              >
                单条事项
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={splitMode === "multi"}
                className={`todo-split-pill${splitMode === "multi" ? " is-active" : ""}`}
                title="一次写下多件事时，自动拆分为多条待办"
                onClick={() => setSplitMode("multi")}
              >
                多条拆分
              </button>
            </div>
          </div>
          <textarea
            id={textareaId}
            ref={inputRef as React.RefObject<HTMLTextAreaElement>}
            aria-label="添加今日待办"
            placeholder={
              splitMode === "single"
                ? activeColumn
                  ? `在「${activeColumn.name}」中写下一件事（整段保留为 1 条，不会自动拆分）`
                  : "写下一件事（整段保留为 1 条待办，不会自动拆分）"
                : activeColumn
                  ? `在「${activeColumn.name}」中一次写下多件事，支持换行、逗号或口语连写`
                  : "一次写下多件事，支持换行、逗号、分号或口语连写，系统会拆成多条待办"
            }
            rows={3}
            value={draft}
            disabled={submitting}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (mode === "collapsible" && e.key === "Escape" && !draft.trim()) {
                setExpanded(false);
                e.currentTarget.blur();
                return;
              }
              submitTodoOnCtrlEnter(e);
            }}
          />
          {trimmedDraft && (
            <div className="todo-split-hint" role="status">
              {splitMode === "single" ? (
                <>
                  <span>将保留为 <strong>1 条</strong> 待办</span>
                  {looksMultiHint && (
                    <button
                      type="button"
                      className="todo-split-switch-link"
                      onClick={() => setSplitMode("multi")}
                    >
                      {nonEmptyLineCount >= 2 ? `检测到 ${nonEmptyLineCount} 行，切为多条拆分？` : "包含多件事？切为多条拆分"}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <span>将按多条智能拆分加入</span>
                  <button
                    type="button"
                    className="todo-split-switch-link"
                    onClick={() => setSplitMode("single")}
                  >
                    其实只是一件事？改为单条
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <div className="todo-capture-actions">
          <label className="todo-entry-option">
            <span>日期</span>
            <input
              aria-label={targetDate === today ? "加入今天" : "预约日期"}
              type="date"
              min={today}
              value={targetDate}
              onChange={e => setTargetDate(e.target.value || today)}
            />
          </label>
          {columns.length > 0 && (
            <div className="todo-entry-option">
              <span>分栏</span>
              {isUnassignedView ? (
                <span className="todo-column-destination">无分栏</span>
              ) : activeColumn ? (
                <span className="todo-column-destination">{activeColumn.name}</span>
              ) : (
                <ColumnPicker
                  columns={columns}
                  label="新待办加入分栏"
                  value={draftColumn}
                  onChange={setDraftColumn}
                  inComposer
                  composerSpecialOptions
                />
              )}
            </div>
          )}
          <button
            className="primary-button"
            type="submit"
            title="⌘ + Enter / Ctrl + Enter"
            disabled={submitting || disabled || !draft.trim()}
          >
            {targetDate === today
              ? splitMode === "multi"
                ? "拆分并加入"
                : "加入待办"
              : splitMode === "multi"
                ? "拆分并预约"
                : "预约待办"}
          </button>
        </div>
      </form>
    );
  }

  // Mode 2 (Collapsed state of "collapsible") or Mode 3 ("single-line")
  return (
    <form
      ref={formRef}
      className={`apple-quick-capture ${expanded || draft ? "is-expanded" : ""}`}
      onSubmit={e => void submit(e)}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !draft.trim()) {
          setExpanded(false);
        }
      }}
    >
      <div className="apple-quick-capture-row">
        <Plus size={17} className="apple-quick-plus" aria-hidden="true" />
        <input
          ref={inputRef as React.RefObject<HTMLInputElement>}
          type="text"
          value={draft}
          disabled={submitting}
          placeholder={
            splitMode === "single"
              ? activeColumn
                ? `在「${activeColumn.name}」中添加单条待办…`
                : "添加单条待办（不拆分）…"
              : activeColumn
                ? `在「${activeColumn.name}」中输入多件事，自动拆分…`
                : "输入多件事，自动拆分为多条待办…"
          }
          aria-label="添加今日待办"
          onFocus={() => setExpanded(true)}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape" && !draft.trim()) {
              setExpanded(false);
              e.currentTarget.blur();
              return;
            }
            submitTodoOnCtrlEnter(e);
          }}
        />
        {!expanded && !draft ? (
          <kbd className="apple-keycap">⌘N</kbd>
        ) : (
          <div className="apple-quick-inline-tools">
            <div className="todo-split-toggle is-compact" role="radiogroup" aria-label="待办识别方式">
              <button
                type="button"
                role="radio"
                aria-checked={splitMode === "single"}
                className={`todo-split-pill${splitMode === "single" ? " is-active" : ""}`}
                onClick={() => setSplitMode("single")}
              >
                单条
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={splitMode === "multi"}
                className={`todo-split-pill${splitMode === "multi" ? " is-active" : ""}`}
                onClick={() => setSplitMode("multi")}
              >
                多条
              </button>
            </div>
            {!activeColumn && !isUnassignedView && columns.length > 0 && (
              <ColumnPicker
                columns={columns}
                label="选择分栏"
                value={draftColumn}
                onChange={setDraftColumn}
                inComposer
                composerSpecialOptions
              />
            )}
            <label className="apple-date-chip" title="选择执行日期">
              <CalendarBlank size={13} />
              <input
                type="date"
                min={today}
                value={targetDate}
                onChange={e => setTargetDate(e.target.value || today)}
              />
            </label>
            <button
              type="submit"
              className="apple-btn-primary apple-quick-submit"
              disabled={!draft.trim() || submitting || disabled}
            >
              {targetDate > today ? "预约" : splitMode === "multi" ? "拆分添加" : "添加"}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}

export function HybridTodoGroupCard({
  columnId,
  title,
  color,
  northStar,
  todos,
  columns,
  showColumnPicker,
  onAction,
  renderCommentSection,
}: {
  columnId?: string;
  title?: string;
  color: string;
  northStar?: DailyTask;
  todos: DailyTask[];
  columns: TodoColumn[];
  showColumnPicker: boolean;
  onAction: ActionFn;
  renderCommentSection: (todo: DailyTask, open: boolean) => React.ReactNode;
}) {
  const [openCommentIds, setOpenCommentIds] = useState<Set<string>>(() => new Set());
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [addingSubItem, setAddingSubItem] = useState(false);
  const [subItemDraft, setSubItemDraft] = useState("");

  const toggleComment = (id: string) => {
    setOpenCommentIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const resolvedColId = columnId ?? todos[0]?.todoColumn?.id ?? northStar?.todoColumn?.id ?? "";

  const saveNorthStarGoal = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = goalDraft.trim().replace(/^主线\s*[:：]\s*/, "");
    setEditingGoal(false);
    if (!cleaned) return;
    await onAction("todayTodo.add", {
      content: `主线: ${cleaned}`,
      columnId: resolvedColId,
      splitMode: "single",
    });
    setGoalDraft("");
  };

  const saveSubItem = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = subItemDraft.trim();
    if (!cleaned) {
      setAddingSubItem(false);
      return;
    }
    setAddingSubItem(false);
    await onAction("todayTodo.add", {
      content: cleaned,
      columnId: resolvedColId,
      splitMode: "single",
    });
    setSubItemDraft("");
  };

  return (
    <section
      className="apple-inset-group"
      style={columnStyle(color) as CSSProperties}
      aria-label={title || "待办事项"}
    >
      {(title || northStar) && (
        <header className="apple-group-header">
          {title && (
            <div className="apple-group-title">
              <Sparkle size={15} weight="fill" className="apple-group-sparkle" aria-hidden="true" />
              <h2>{title}</h2>
            </div>
          )}
          {northStar ? (
            <div className="apple-north-star-pill" title="本栏长期主线目标（点击右侧勾号可标记达成）">
              <span>主线目标 · {extractNorthStarText(northStar)}</span>
              <button
                type="button"
                className="apple-north-star-done"
                title="标记此主线目标已完成"
                onClick={() => void onAction("todayTodo.complete", { todoId: northStar.id })}
              >
                <Check size={11} weight="bold" />
              </button>
            </div>
          ) : (
            title && !editingGoal && (
              <button
                type="button"
                className="apple-set-goal-btn"
                onClick={() => setEditingGoal(true)}
              >
                + 主线目标
              </button>
            )
          )}
        </header>
      )}

      {editingGoal && (
        <form
          className="apple-goal-inline-form"
          onSubmit={e => void saveNorthStarGoal(e)}
        >
          <input
            type="text"
            value={goalDraft}
            autoFocus
            placeholder="输入本栏阶段主线目标，如：完成论文ABC"
            onChange={e => setGoalDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape") setEditingGoal(false);
            }}
          />
          <button type="submit" className="apple-btn-primary">设为目标</button>
          <button type="button" className="apple-btn-ghost" onClick={() => setEditingGoal(false)}>取消</button>
        </form>
      )}

      {todos.length > 0 ? (
        <div className="apple-todo-rows">
          {todos.map(todo => {
            const notes = todo.comments || [];
            const lastNoteText = (notes.at(-1)?.rawContent || notes.at(-1)?.content || "").trim();
            const isNotesOpen = openCommentIds.has(todo.id);
            const rowColor = todo.todoColumn?.color || color || "#5367d9";

            return (
              <article
                key={todo.id}
                id={`today-todo-${todo.id}`}
                tabIndex={-1}
                style={{ "--row-accent": rowColor } as CSSProperties}
                className={`apple-todo-row ${todo.pinned ? "is-pinned" : ""} ${todo.priority === "high" ? "is-urgent" : ""}`}
              >
                <div className="apple-todo-row-main">
                  <button
                    type="button"
                    className="apple-circle-check"
                    aria-label={`完成：${todo.title}`}
                    title="标记完成"
                    onClick={() => void onAction("todayTodo.complete", { todoId: todo.id })}
                  >
                    <Check size={11} weight="bold" />
                  </button>

                  <div className="apple-todo-body" onClick={() => notes.length > 0 && toggleComment(todo.id)}>
                    <div className="apple-todo-title-line">
                      <strong>{todo.title}</strong>
                      {todo.pinned && <PushPin size={12} weight="fill" className="apple-pinned-badge" aria-label="已置顶" />}
                    </div>

                    {(notes.length > 0 || (todo.description && todo.description !== todo.title)) && (
                      <div className="apple-todo-submeta">
                        {notes.length > 0 && (
                          <button
                            type="button"
                            className="apple-note-pill"
                            onClick={e => {
                              e.stopPropagation();
                              toggleComment(todo.id);
                            }}
                          >
                            {lastNoteText
                              ? `${lastNoteText.replace(/\s+/g, " ").slice(0, 42)}${lastNoteText.length > 42 ? "…" : ""}`
                              : `笔记 ${notes.length}`}
                          </button>
                        )}
                        {todo.description && todo.description !== todo.title && (
                          <span className="apple-desc-snippet">{todo.description}</span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="apple-todo-hover-actions">
                    {showColumnPicker && columns.length > 0 && (
                      <ColumnPicker
                        columns={columns}
                        label={`移动分栏：${todo.title}`}
                        value={todo.todoColumn?.id || ""}
                        groupShowsName
                        onChange={colId => void onAction("todayTodo.assignColumn", { todoId: todo.id, columnId: colId })}
                      />
                    )}
                    <button
                      type="button"
                      className={`apple-row-icon-btn ${todo.pinned ? "is-active" : ""}`}
                      title={todo.pinned ? "取消置顶" : "置顶"}
                      aria-label={todo.pinned ? "取消置顶" : "置顶"}
                      onClick={() => void onAction("todayTodo.togglePin", { todoId: todo.id })}
                    >
                      <PushPin size={19} weight={todo.pinned ? "fill" : "regular"} />
                    </button>
                    <button
                      type="button"
                      className="apple-row-icon-btn"
                      title="顺延到明天"
                      aria-label="顺延到明天"
                      onClick={() => void onAction("todayTodo.defer", { todoId: todo.id })}
                    >
                      <CalendarBlank size={19} />
                    </button>
                    <button
                      type="button"
                      className={`apple-row-icon-btn ${isNotesOpen ? "is-active" : ""}`}
                      title="查看或添加进展笔记"
                      aria-label="进展笔记"
                      onClick={() => toggleComment(todo.id)}
                    >
                      <NotePencil size={19} />
                    </button>
                    <button
                      type="button"
                      className="apple-row-icon-btn is-danger"
                      title="移除此待办"
                      aria-label="移除"
                      onClick={() => void onAction("todayTodo.delete", { todoId: todo.id })}
                    >
                      <Trash size={19} />
                    </button>
                  </div>
                </div>

                {isNotesOpen && (
                  <div className="apple-todo-notes-drawer">
                    {renderCommentSection(todo, true)}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      ) : northStar ? (
        addingSubItem ? (
          <form className="apple-goal-inline-form" onSubmit={e => void saveSubItem(e)}>
            <input
              type="text"
              value={subItemDraft}
              autoFocus
              placeholder={`为「${title || "本栏"}」拆解一条今日具体动作…`}
              onChange={e => setSubItemDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Escape") setAddingSubItem(false);
              }}
            />
            <button type="submit" className="apple-btn-primary">添加</button>
            <button type="button" className="apple-btn-ghost" onClick={() => setAddingSubItem(false)}>取消</button>
          </form>
        ) : (
          <button
            type="button"
            className="apple-north-star-breakdown"
            onClick={() => setAddingSubItem(true)}
          >
            <Plus size={13} />
            <span>拆解一条今日具体动作…</span>
          </button>
        )
      ) : (
        <p className="apple-group-empty">本栏当前没有待执行的事项</p>
      )}
    </section>
  );
}

export function UiPreferencesCard({
  prefs,
  columns = [],
  onUpdate,
}: {
  prefs: UiPreferences;
  columns?: TodoColumn[];
  onUpdate: (patch: Partial<UiPreferences>) => void;
}) {
  const effectiveDefaultCol =
    prefs.defaultComposerColumn === "__none__" ||
    prefs.defaultComposerColumn === "__auto__" ||
    columns.some(c => c.id === prefs.defaultComposerColumn)
      ? prefs.defaultComposerColumn
      : "__auto__";

  return (
    <section className="settings-card">
      <div className="settings-card-heading">
        <div className="settings-icon"><Sliders size={22} weight="duotone" /></div>
        <div>
          <h2>界面与交互偏好</h2>
          <p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--muted)" }}>
            自由切换原版经典风格或苹果外观，所有修改实时生效并保存在本机。
          </p>
        </div>
      </div>

      <div className="settings-rows">
        <label className="settings-row">
          <span>
            <strong>整体配色与主题风格</strong>
            <small>默认保留原版蓝紫与暖白纸面，也可切换苹果清透浅色、深色或跟随系统</small>
          </span>
          <select
            value={prefs.themeStyle}
            onChange={e => onUpdate({ themeStyle: e.target.value as ThemeStyle })}
          >
            <option value="classic">原版经典配色（默认）</option>
            <option value="apple-light">苹果清透浅色（#F5F5F7 分组）</option>
            <option value="apple-dark">苹果深色模式</option>
            <option value="apple-auto">跟随 macOS 系统深浅色</option>
          </select>
        </label>

        <label className="settings-row">
          <span>
            <strong>待办列表展示样式</strong>
            <small>默认采用原版经典待办卡片（支持拖拽排序与右侧悬浮大图标），也可切换为分栏主线分组卡片</small>
          </span>
          <select
            value={prefs.todoListStyle}
            onChange={e => onUpdate({ todoListStyle: e.target.value as TodoListStyle })}
          >
            <option value="classic">原版经典待办列表 + 悬浮图标（默认）</option>
            <option value="apple-grouped">苹果分栏分组 + 主线横幅卡片</option>
          </select>
        </label>

        <label className="settings-row">
          <span>
            <strong>「新增待办」输入框形态</strong>
            <small>常驻大框可直接多行粘贴拆条；自动伸缩条平时收成一行省空间，点击或按 ⌘N 展开多行</small>
          </span>
          <select
            value={prefs.composerMode}
            onChange={e => onUpdate({ composerMode: e.target.value as ComposerMode })}
          >
            <option value="classic-3row">常驻三行大框 + 整理并加入（默认）</option>
            <option value="collapsible">自动伸缩速记条（点击展开多行拆条）</option>
            <option value="single-line">极简纯单行速记条（敲一句加一条）</option>
          </select>
        </label>

        <label className="settings-row">
          <span>
            <strong>新增待办默认分栏</strong>
            <small>设置「新增待办」下拉框默认选中哪一项；你仍可在每次输入时临时切换为无分栏或指定分栏</small>
          </span>
          <select
            value={effectiveDefaultCol}
            onChange={e => {
              const val = e.target.value;
              onUpdate({
                defaultComposerColumn: val,
                autoAssignColumn: val === "__auto__",
              });
            }}
          >
            <option value="__auto__">自动匹配分栏（默认）</option>
            <option value="__none__">无分栏</option>
            {columns.map(c => (
              <option key={c.id} value={c.id}>固定分栏：{c.name}</option>
            ))}
          </select>
        </label>

        <label className="settings-row">
          <span>
            <strong>新增待办默认识别方式</strong>
            <small>决定输入框默认按「单条事项」还是「多条拆分」处理；你仍可在每次输入时一键临时切换</small>
          </span>
          <select
            value={prefs.defaultTodoSplitMode}
            onChange={e => onUpdate({ defaultTodoSplitMode: e.target.value as TodoSplitMode })}
          >
            <option value="single">单条事项（默认整段记 1 条，绝不误拆）</option>
            <option value="multi">多条拆分（默认把一段话拆成多条待办）</option>
          </select>
        </label>

        <label className="settings-row">
          <span>
            <strong>同时显示右侧顶部分栏胶囊条</strong>
            <small>关闭时仅保留左侧边栏分栏直达，开启后右侧上方额外显示可长按拖拽排序的分栏条</small>
          </span>
          <input
            className="switch"
            type="checkbox"
            checked={prefs.showTopColumnBar}
            onChange={e => onUpdate({ showTopColumnBar: e.target.checked })}
          />
        </label>
      </div>
    </section>
  );
}
