import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CalendarBlank,
  Check,
  NotePencil,
  Plus,
  PushPin,
  SlidersHorizontal,
  Sparkle,
  Star,
  Trash,
  X,
} from "@phosphor-icons/react";
import {
  AUTO_COLUMN,
  NONE_COLUMN,
  UNASSIGNED_FILTER,
  inferTodoColumnLocal,
  normalizeCloudColumn,
} from "./smart-column-match.mjs";
import {
  SPLIT_MULTI,
  SPLIT_SINGLE,
  looksLikeMultiTodo,
  prepareSingleTodo,
  splitTodosMulti,
} from "./todo-split.mjs";

function addDays(baseDay, delta) {
  const [y, m, d] = String(baseDay).split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + delta);
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function MobileConfirmSheet({ request, onClose }) {
  if (!request) return null;
  const { title, message, confirmLabel = "确认", cancelLabel = "取消", danger = true, onConfirm } = request;
  return (
    <div className="mobile-sheet-backdrop" role="presentation" onClick={onClose}>
      <section
        className="mobile-sheet mobile-confirm-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title || "确认操作"}
        onClick={e => e.stopPropagation()}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true" />
        <h3 className="mobile-sheet-title">{title}</h3>
        {message && <p className="mobile-sheet-desc">{message}</p>}
        <div className="mobile-confirm-actions">
          <button
            type="button"
            className={danger ? "mobile-sheet-btn is-danger" : "mobile-sheet-btn is-primary"}
            onClick={() => {
              onClose();
              onConfirm?.();
            }}
          >
            {confirmLabel}
          </button>
          <button type="button" className="mobile-sheet-btn is-cancel" onClick={onClose}>
            {cancelLabel}
          </button>
        </div>
      </section>
    </div>
  );
}

export function MobileSortSheet({ open, value, hasColumns, onSelect, onClose }) {
  if (!open) return null;
  const options = [
    { id: "original", label: "原有顺序", desc: "置顶项在前，按手动顺序排列" },
    ...(hasColumns ? [{ id: "column", label: "按分栏分组", desc: "相同分栏的待办聚在一起展示" }] : []),
    { id: "createdDesc", label: "最新创建在前", desc: "刚刚添加的待办排在最上方" },
    { id: "created", label: "最早创建在前", desc: "先处理积压最久的事项" },
  ];
  return (
    <div className="mobile-sheet-backdrop" role="presentation" onClick={onClose}>
      <section
        className="mobile-sheet mobile-sort-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="选择待办排序方式"
        onClick={e => e.stopPropagation()}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true" />
        <header className="mobile-sheet-header">
          <h3>排列方式</h3>
          <button type="button" className="mobile-sheet-close" aria-label="关闭" onClick={onClose}>
            <X size={18} weight="bold" />
          </button>
        </header>
        <div className="mobile-sort-list">
          {options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={"mobile-sort-option" + (value === opt.id ? " is-active" : "")}
              onClick={() => {
                onSelect(opt.id);
                onClose();
              }}
            >
              <div>
                <strong>{opt.label}</strong>
                <span>{opt.desc}</span>
              </div>
              {value === opt.id && <Check size={18} weight="bold" />}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

export function MobileQuickAddSheet({
  open,
  mode, // "todos" | "journal"
  day,
  columns = [],
  existingTodos = [],
  activeFilter = "*",
  defaultComposerColumn = AUTO_COLUMN,
  defaultTodoSplitMode = SPLIT_SINGLE,
  busy = false,
  onClose,
  onSubmitTodo,
  onSubmitJournal,
}) {
  const [value, setValue] = useState("");
  const [dateValue, setDateValue] = useState(day);
  const [showCustomDate, setShowCustomDate] = useState(false);
  const [columnChoice, setColumnChoice] = useState(defaultComposerColumn);
  const [splitMode, setSplitMode] = useState(defaultTodoSplitMode === SPLIT_MULTI ? SPLIT_MULTI : SPLIT_SINGLE);
  const [favorite, setFavorite] = useState(false);
  const inputRef = useRef(null);
  const wasOpenRef = useRef(false);

  const tomorrow = useMemo(() => addDays(day, 1), [day]);
  const dayAfter = useMemo(() => addDays(day, 2), [day]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setDateValue(day);
    setShowCustomDate(false);
    setSplitMode(defaultTodoSplitMode === SPLIT_MULTI ? SPLIT_MULTI : SPLIT_SINGLE);
    if (activeFilter === UNASSIGNED_FILTER) {
      setColumnChoice(NONE_COLUMN);
    } else if (activeFilter && activeFilter !== "*" && columns.some(c => c.id === activeFilter)) {
      setColumnChoice(activeFilter);
    } else if (
      defaultComposerColumn === AUTO_COLUMN ||
      defaultComposerColumn === NONE_COLUMN ||
      columns.some(c => c.id === defaultComposerColumn)
    ) {
      setColumnChoice(defaultComposerColumn);
    } else {
      setColumnChoice(AUTO_COLUMN);
    }
    const t = window.setTimeout(() => inputRef.current?.focus(), 80);
    return () => window.clearTimeout(t);
  }, [open, day, activeFilter, defaultComposerColumn, defaultTodoSplitMode, columns]);

  const multiAnalysis = useMemo(
    () => (mode === "todos" ? looksLikeMultiTodo(value) : { multiLikely: false, items: [] }),
    [mode, value],
  );
  const multiCount = multiAnalysis.items.length;

  const predictedColumn = useMemo(() => {
    if (mode !== "todos" || columnChoice !== AUTO_COLUMN || !value.trim()) return null;
    return inferTodoColumnLocal(value, columns, existingTodos);
  }, [mode, columnChoice, value, columns, existingTodos]);

  if (!open) return null;

  const submitTodo = async (e) => {
    e?.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    const targetDate = dateValue || day;
    let ok = true;

    if (splitMode === SPLIT_MULTI) {
      const items = splitTodosMulti(trimmed);
      if (!items.length) return;
      if (columnChoice === AUTO_COLUMN && items.length > 1) {
        // Group split items by their individually inferred column (preserving order).
        const batches = [];
        for (const item of items) {
          const matched = normalizeCloudColumn(inferTodoColumnLocal(item, columns, existingTodos));
          const colKey = matched?.id || "";
          const prev = batches[batches.length - 1];
          if (prev && prev.colKey === colKey) {
            prev.items.push(item);
          } else {
            batches.push({ colKey, todoColumn: matched, autoMatched: Boolean(matched), items: [item] });
          }
        }
        ok = await onSubmitTodo({
          content: items.join("\n"),
          date: targetDate,
          todoColumn: batches.length === 1 ? batches[0].todoColumn : null,
          autoMatched: batches.length === 1 ? batches[0].autoMatched : false,
          splitMode: SPLIT_MULTI,
          batches: batches.map(b => ({
            content: b.items.join("\n"),
            todoColumn: b.todoColumn,
            autoMatched: b.autoMatched,
          })),
        });
      } else {
        let chosenCol = null;
        let autoMatched = false;
        if (columnChoice === AUTO_COLUMN) {
          chosenCol = normalizeCloudColumn(inferTodoColumnLocal(items[0], columns, existingTodos));
          autoMatched = Boolean(chosenCol);
        } else if (columnChoice !== NONE_COLUMN) {
          chosenCol = normalizeCloudColumn(columns.find(c => c.id === columnChoice));
        }
        ok = await onSubmitTodo({
          content: items.join("\n"),
          date: targetDate,
          todoColumn: chosenCol,
          autoMatched,
          splitMode: SPLIT_MULTI,
        });
      }
    } else {
      const prepared = prepareSingleTodo(trimmed);
      let chosenCol = null;
      let autoMatched = false;
      if (columnChoice === AUTO_COLUMN) {
        chosenCol = normalizeCloudColumn(inferTodoColumnLocal(prepared, columns, existingTodos));
        autoMatched = Boolean(chosenCol);
      } else if (columnChoice !== NONE_COLUMN) {
        chosenCol = normalizeCloudColumn(columns.find(c => c.id === columnChoice));
      }
      ok = await onSubmitTodo({
        content: prepared,
        date: targetDate,
        todoColumn: chosenCol,
        autoMatched,
        splitMode: SPLIT_SINGLE,
      });
    }

    if (ok !== false) {
      setValue("");
      onClose();
    }
  };

  const submitJournal = async (organize) => {
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    const ok = await onSubmitJournal({ content: trimmed, date: day, favorite, organize });
    if (ok !== false) {
      setValue("");
      setFavorite(false);
      onClose();
    }
  };

  const submitLabel =
    splitMode === SPLIT_MULTI && multiCount > 1
      ? dateValue === day
        ? `拆分并添加 ${multiCount} 条待办`
        : `拆分并预约 ${multiCount} 条`
      : dateValue === day
        ? "添加到今天"
        : dateValue === tomorrow
          ? "添加到明天"
          : `预约到 ${dateValue.slice(5)}`;

  return (
    <div className="mobile-sheet-backdrop" role="presentation" onClick={onClose}>
      <section
        className="mobile-sheet mobile-quick-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={mode === "todos" ? "快速新增待办" : "快速记一笔灵感"}
        onClick={e => e.stopPropagation()}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true" />
        <header className="mobile-sheet-header">
          <h3>{mode === "todos" ? "新增待办" : "记一笔灵光一现"}</h3>
          <button type="button" className="mobile-sheet-close" aria-label="关闭" onClick={onClose}>
            <X size={18} weight="bold" />
          </button>
        </header>

        <form onSubmit={submitTodo}>
          <textarea
            ref={inputRef}
            className="mobile-quick-input"
            rows={2}
            value={value}
            onChange={e => setValue(e.target.value)}
            placeholder={
              mode === "todos"
                ? splitMode === SPLIT_SINGLE
                  ? "写下一件事（整段保留为 1 条待办，不拆分）…"
                  : "一次写下多件事，可用换行、逗号或口语连写，会自动拆成多条…"
                : "记下一个念头、一段摘录，或一份清单…"
            }
          />

          {mode === "todos" ? (
            <>
              <div className="mobile-quick-row mobile-split-row" role="group" aria-label="待办识别方式">
                <span className="mobile-quick-label">条目</span>
                <div className="mobile-segmented is-compact" role="radiogroup" aria-label="待办识别方式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={splitMode === SPLIT_SINGLE}
                    className={splitMode === SPLIT_SINGLE ? "is-active" : ""}
                    onClick={() => setSplitMode(SPLIT_SINGLE)}
                  >
                    单条事项
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={splitMode === SPLIT_MULTI}
                    className={splitMode === SPLIT_MULTI ? "is-active" : ""}
                    onClick={() => setSplitMode(SPLIT_MULTI)}
                  >
                    多条拆分
                  </button>
                </div>
              </div>

              {value.trim() && (
                <div className="mobile-split-hint" role="status">
                  {splitMode === SPLIT_SINGLE ? (
                    <>
                      <span>将保留为 1 条待办</span>
                      {multiAnalysis.multiLikely && (
                        <button
                          type="button"
                          className="mobile-split-switch"
                          onClick={() => setSplitMode(SPLIT_MULTI)}
                        >
                          识别到 {multiCount} 件事，切为多条？
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <span>{multiCount > 1 ? `将拆分为 ${multiCount} 条待办` : "多条模式 · 可用逗号/换行分隔多件事"}</span>
                      <button
                        type="button"
                        className="mobile-split-switch"
                        onClick={() => setSplitMode(SPLIT_SINGLE)}
                      >
                        改为单条
                      </button>
                    </>
                  )}
                </div>
              )}
              <div className="mobile-quick-row" role="group" aria-label="选择日期">
                <span className="mobile-quick-label">日期</span>
                <div className="mobile-chip-strip">
                  {[
                    { label: "今天", val: day },
                    { label: "明天", val: tomorrow },
                    { label: "后天", val: dayAfter },
                  ].map(opt => (
                    <button
                      key={opt.val}
                      type="button"
                      className={"mobile-pill" + (dateValue === opt.val && !showCustomDate ? " is-active" : "")}
                      onClick={() => {
                        setDateValue(opt.val);
                        setShowCustomDate(false);
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={"mobile-pill" + (showCustomDate || (dateValue !== day && dateValue !== tomorrow && dateValue !== dayAfter) ? " is-active" : "")}
                    onClick={() => setShowCustomDate(v => !v)}
                  >
                    <CalendarBlank size={14} />
                    <span>{dateValue !== day && dateValue !== tomorrow && dateValue !== dayAfter ? dateValue.slice(5) : "选日期"}</span>
                  </button>
                </div>
              </div>

              {showCustomDate && (
                <div className="mobile-custom-date">
                  <input
                    type="date"
                    aria-label="自定义预约日期"
                    min={day}
                    value={dateValue}
                    onChange={e => setDateValue(e.target.value || day)}
                  />
                </div>
              )}

              {columns.length > 0 && (
                <div className="mobile-quick-row is-wrap-row" role="group" aria-label="选择分栏">
                  <div className="mobile-quick-col-head">
                    <span className="mobile-quick-label">分栏</span>
                    {columnChoice === AUTO_COLUMN && predictedColumn && (
                      <span className="mobile-auto-hint" role="status">
                        将自动归入
                        <i className="mobile-dot" style={{ background: predictedColumn.color || "#5261cd" }} aria-hidden="true" />
                        {predictedColumn.name}
                      </span>
                    )}
                  </div>
                  <div className="mobile-chip-wrap">
                    <button
                      type="button"
                      className={"mobile-pill" + (columnChoice === AUTO_COLUMN ? " is-active" : "")}
                      onClick={() => setColumnChoice(AUTO_COLUMN)}
                    >
                      <Sparkle size={13} weight="fill" />
                      <span>自动匹配</span>
                    </button>
                    <button
                      type="button"
                      className={"mobile-pill" + (columnChoice === NONE_COLUMN ? " is-active" : "")}
                      onClick={() => setColumnChoice(NONE_COLUMN)}
                    >
                      <i className="mobile-dot is-hollow" aria-hidden="true" />
                      <span>无分栏</span>
                    </button>
                    {columns.map(col => (
                      <button
                        key={col.id}
                        type="button"
                        className={
                          "mobile-pill" +
                          (columnChoice === col.id
                            ? " is-active"
                            : columnChoice === AUTO_COLUMN && predictedColumn?.id === col.id
                              ? " is-auto-predicted"
                              : "")
                        }
                        onClick={() => setColumnChoice(col.id)}
                      >
                        <i className="mobile-dot" style={{ background: col.color || "#5261cd" }} aria-hidden="true" />
                        <span>{col.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <button
                type="submit"
                className="mobile-sheet-btn is-primary"
                disabled={busy || !value.trim()}
              >
                {submitLabel}
              </button>
            </>
          ) : (
            <div className="mobile-journal-quick-actions">
              <button
                type="button"
                className={"mobile-pill" + (favorite ? " is-active" : "")}
                aria-pressed={favorite}
                onClick={() => setFavorite(f => !f)}
              >
                <Star size={15} weight={favorite ? "fill" : "regular"} />
                <span>{favorite ? "直接收藏" : "普通笔记"}</span>
              </button>
              <div className="mobile-journal-submit-row">
                <button
                  type="button"
                  className="mobile-sheet-btn is-cancel"
                  disabled={busy || !value.trim()}
                  onClick={() => void submitJournal(false)}
                >
                  只记下来
                </button>
                <button
                  type="button"
                  className="mobile-sheet-btn is-primary"
                  disabled={busy || !value.trim()}
                  onClick={() => void submitJournal(true)}
                >
                  记下并整理
                </button>
              </div>
            </div>
          )}
        </form>
      </section>
    </div>
  );
}

export function MobileTodoActionSheet({
  item,
  columns = [],
  isToday = false,
  canMoveUp = false,
  canMoveDown = false,
  busy = false,
  onClose,
  onAssignColumn,
  onTogglePin,
  onDefer,
  onMoveUp,
  onMoveDown,
  onOpenNotes,
  onDelete,
}) {
  if (!item) return null;
  const done = item.status === "done";
  const currentColId = item.todoColumn?.id || "";

  return (
    <div className="mobile-sheet-backdrop" role="presentation" onClick={onClose}>
      <section
        className="mobile-sheet mobile-todo-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`操作待办：${item.title}`}
        onClick={e => e.stopPropagation()}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true" />
        <header className="mobile-sheet-header">
          <div className="mobile-sheet-title-wrap">
            <h3 className="mobile-sheet-todo-title">{item.title}</h3>
          </div>
          <button type="button" className="mobile-sheet-close" aria-label="关闭" onClick={onClose}>
            <X size={18} weight="bold" />
          </button>
        </header>

        {columns.length > 0 && item.entryKind === "today_todo" && (
          <div className="mobile-sheet-section">
            <span className="mobile-sheet-section-label">分栏归属</span>
            <div className="mobile-chip-wrap">
              <button
                type="button"
                className={"mobile-pill" + (!currentColId ? " is-active" : "")}
                disabled={busy}
                onClick={() => {
                  onClose();
                  onAssignColumn?.("");
                }}
              >
                <i className="mobile-dot is-hollow" aria-hidden="true" />
                <span>无分栏</span>
                {!currentColId && <Check size={13} weight="bold" />}
              </button>
              {columns.map(col => (
                <button
                  key={col.id}
                  type="button"
                  className={"mobile-pill" + (currentColId === col.id ? " is-active" : "")}
                  disabled={busy}
                  onClick={() => {
                    onClose();
                    onAssignColumn?.(col.id);
                  }}
                >
                  <i className="mobile-dot" style={{ background: col.color || "#5261cd" }} aria-hidden="true" />
                  <span>{col.name}</span>
                  {currentColId === col.id && <Check size={13} weight="bold" />}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mobile-action-grid">
          {!done && isToday && (
            <button
              type="button"
              className={"mobile-tile-btn" + (item.pinned ? " is-active" : "")}
              disabled={busy}
              onClick={() => {
                onClose();
                onTogglePin?.();
              }}
            >
              <PushPin size={21} weight={item.pinned ? "fill" : "regular"} />
              <span>{item.pinned ? "取消置顶" : "置顶"}</span>
            </button>
          )}
          {!done && (
            <button
              type="button"
              className="mobile-tile-btn"
              disabled={busy}
              onClick={() => {
                onClose();
                onDefer?.();
              }}
            >
              <CalendarBlank size={21} />
              <span>推迟明天</span>
            </button>
          )}
          <button
            type="button"
            className="mobile-tile-btn"
            onClick={() => {
              onClose();
              onOpenNotes?.();
            }}
          >
            <NotePencil size={21} />
            <span>{(item.comments || []).filter(c => !c.deletedAt && !c.trashedAt).length > 0 ? `笔记 (${(item.comments || []).filter(c => !c.deletedAt && !c.trashedAt).length})` : "补充笔记"}</span>
          </button>
          <button
            type="button"
            className="mobile-tile-btn is-danger"
            disabled={busy}
            onClick={() => {
              onClose();
              onDelete?.();
            }}
          >
            <Trash size={21} />
            <span>删除</span>
          </button>
        </div>

        {!done && (canMoveUp || canMoveDown) && (
          <div className="mobile-action-pair">
            <button
              type="button"
              className="mobile-action-item"
              disabled={busy || !canMoveUp}
              onClick={() => {
                onClose();
                onMoveUp?.();
              }}
            >
              <ArrowUp size={18} />
              <span>上移一位</span>
            </button>
            <button
              type="button"
              className="mobile-action-item"
              disabled={busy || !canMoveDown}
              onClick={() => {
                onClose();
                onMoveDown?.();
              }}
            >
              <ArrowDown size={18} />
              <span>下移一位</span>
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

export function MobilePreferencesCard({ prefs, onUpdate, columns = [] }) {
  const validDefault =
    prefs.defaultComposerColumn === AUTO_COLUMN ||
    prefs.defaultComposerColumn === NONE_COLUMN ||
    columns.some(c => c.id === prefs.defaultComposerColumn)
      ? prefs.defaultComposerColumn
      : AUTO_COLUMN;

  return (
    <section className="settings-card mobile-prefs-card" aria-label="界面与交互偏好">
      <div className="mobile-prefs-head">
        <span className="mobile-prefs-icon" aria-hidden="true">
          <SlidersHorizontal size={19} weight="duotone" />
        </span>
        <div>
          <h2>界面与交互偏好</h2>
          <p>仅保存在本机，实时生效且不影响云端同步。</p>
        </div>
      </div>

      <div className="mobile-pref-row">
        <div className="mobile-pref-copy">
          <strong>新增待办默认分栏</strong>
          <span>点右下角「+」时的默认归属方式</span>
        </div>
        <div className="mobile-chip-strip" role="radiogroup" aria-label="新增待办默认分栏">
          <button
            type="button"
            role="radio"
            aria-checked={validDefault === AUTO_COLUMN}
            className={"mobile-pill" + (validDefault === AUTO_COLUMN ? " is-active" : "")}
            onClick={() => onUpdate({ defaultComposerColumn: AUTO_COLUMN })}
          >
            <Sparkle size={13} weight="fill" />
            <span>自动匹配</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={validDefault === NONE_COLUMN}
            className={"mobile-pill" + (validDefault === NONE_COLUMN ? " is-active" : "")}
            onClick={() => onUpdate({ defaultComposerColumn: NONE_COLUMN })}
          >
            <i className="mobile-dot is-hollow" aria-hidden="true" />
            <span>无分栏</span>
          </button>
          {columns.map(col => (
            <button
              key={col.id}
              type="button"
              role="radio"
              aria-checked={validDefault === col.id}
              className={"mobile-pill" + (validDefault === col.id ? " is-active" : "")}
              onClick={() => onUpdate({ defaultComposerColumn: col.id })}
            >
              <i className="mobile-dot" style={{ background: col.color || "#5261cd" }} aria-hidden="true" />
              <span>{col.name}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mobile-pref-inline">
        <div className="mobile-pref-copy">
          <strong>新增待办默认识别方式</strong>
          <span>每次输入仍可一键临时切换</span>
        </div>
        <div className="mobile-segmented is-compact" role="radiogroup" aria-label="新增待办默认识别方式">
          {[
            { id: SPLIT_SINGLE, label: "单条事项" },
            { id: SPLIT_MULTI, label: "多条拆分" },
          ].map(opt => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={(prefs.defaultTodoSplitMode || SPLIT_SINGLE) === opt.id}
              className={(prefs.defaultTodoSplitMode || SPLIT_SINGLE) === opt.id ? "is-active" : ""}
              onClick={() => onUpdate({ defaultTodoSplitMode: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mobile-pref-row">
        <div className="mobile-pref-copy">
          <strong>主题外观</strong>
        </div>
        <div className="mobile-segmented" role="radiogroup" aria-label="主题外观">
          {[
            { id: "classic", label: "经典浅" },
            { id: "apple-light", label: "清透浅" },
            { id: "apple-dark", label: "深色" },
            { id: "apple-auto", label: "随系统" },
          ].map(opt => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={prefs.themeStyle === opt.id}
              className={prefs.themeStyle === opt.id ? "is-active" : ""}
              onClick={() => onUpdate({ themeStyle: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mobile-pref-inline">
        <div className="mobile-pref-copy">
          <strong>AI 推荐展示</strong>
        </div>
        <div className="mobile-segmented is-compact" role="radiogroup" aria-label="AI 推荐展示方式">
          {[
            { id: "collapsed", label: "精简条" },
            { id: "expanded", label: "展开" },
          ].map(opt => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={prefs.aiPanelDefault === opt.id}
              className={prefs.aiPanelDefault === opt.id ? "is-active" : ""}
              onClick={() => onUpdate({ aiPanelDefault: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mobile-pref-inline">
        <div className="mobile-pref-copy">
          <strong>列表间距</strong>
        </div>
        <div className="mobile-segmented is-compact" role="radiogroup" aria-label="待办列表密度">
          {[
            { id: "comfortable", label: "舒适" },
            { id: "compact", label: "紧凑" },
          ].map(opt => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={prefs.todoDensity === opt.id}
              className={prefs.todoDensity === opt.id ? "is-active" : ""}
              onClick={() => onUpdate({ todoDensity: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

export function MobileFab({ label, onClick, hidden }) {
  if (hidden) return null;
  return (
    <button
      type="button"
      className="mobile-fab"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Plus size={24} weight="bold" />
    </button>
  );
}
