import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent } from "react";
import { TagSimple } from "@phosphor-icons/react";
import type { DailyTask, NotebookState, TodoColumn } from "./types";

export const columnStyle = (color: string) => ({ "--column-color": color }) as CSSProperties;
const palette = [
  ["靛蓝", "#5267c5"], ["松绿", "#25866c"], ["琥珀", "#bd7b22"],
  ["玫红", "#b35475"], ["紫色", "#845ab6"], ["青蓝", "#267f9c"],
];

export function collectColumns(state: NotebookState): TodoColumn[] {
  const known = new Map<string, TodoColumn>();
  const collect = (c?: TodoColumn | null) => {
    if (!c?.id || !c.name || !/^#[0-9a-f]{6}$/i.test(c.color)) return;
    const old = known.get(c.id);
    if (!old || c.updatedAt > old.updatedAt) known.set(c.id, c);
  };
  state.settings.todoColumns?.forEach(collect);
  state.meta?.todoColumnOrder?.columns.forEach(collect);
  state.meta?.pendingTodoColumnOrder?.columns.forEach(collect);
  state.dailyTasks.forEach(t => collect(t.todoColumn));
  return [...known.values()];
}

const columnOrderKey = "mainline-notebook.todo-column-order";

type SaveOrder = (ids: string[], seedOnly: boolean) => Promise<unknown>;

export function useOrderedTodoColumns(state: NotebookState, storageKey = columnOrderKey, save?: SaveOrder) {
  const [legacy, setLegacy] = useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || "[]");
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
  const [optimistic, setOptimistic] = useState<string[] | null>(null);
  const serial = useRef(Promise.resolve());
  const writeId = useRef(0);
  const seedStarted = useRef(false);
  const confirmed = state.meta?.todoColumnOrder, pending = state.meta?.pendingTodoColumnOrder;
  const columns = useMemo(() => {
    const list = collectColumns(state);
    const saved = pending || (confirmed?.version ? confirmed : undefined);
    const order = optimistic ?? saved?.columns.map(c => c.id) ?? legacy;
    const ranks = new Map(order.map((id, index) => [id, index]));
    return list.sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
  }, [state, pending, confirmed, legacy, optimistic]);
  function persist(ids: string[], seedOnly: boolean) {
    if (!save) {
      setLegacy(ids);
      localStorage.setItem(storageKey, JSON.stringify(ids));
      return;
    }
    const write = ++writeId.current;
    setOptimistic(ids);
    serial.current = serial.current.then(() => save(ids, seedOnly)).then(() => {
      localStorage.removeItem(storageKey);
      setLegacy([]);
    }, () => { /* The account action reports storage errors. Preserve any legacy order for retry. */ })
      .finally(() => { if (write === writeId.current) setOptimistic(null); });
  }
  useEffect(() => {
    if (!save || !legacy.length || seedStarted.current) return;
    if (pending || confirmed?.version) {
      localStorage.removeItem(storageKey);
      setLegacy([]);
      return;
    }
    const present = new Set(columns.map(c => c.id));
    const valid = [...new Set(legacy)].filter(id => present.has(id));
    if (!valid.length) return;
    seedStarted.current = true;
    persist(valid, true);
  }, [save, columns, pending, confirmed, legacy]);
  const moveColumn = (id: string, targetId: string) => {
    const ids = columns.map(c => c.id);
    const from = ids.indexOf(id), to = ids.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    persist(ids, false);
  };
  return { columns, moveColumn };
}

type ColumnPress = { id: string; pointer: number; x: number; y: number; timer: number; held: boolean };

type Action = (name: string, payload: Record<string, unknown>) => Promise<NotebookState>;

export function ColumnPicker({ columns, value, label, onChange, inComposer = false, groupShowsName = false, emptyPlaceholder, composerSpecialOptions = false }: {
  columns: TodoColumn[]; value: string; label: string; onChange: (id: string) => void;
  inComposer?: boolean; groupShowsName?: boolean; emptyPlaceholder?: string; composerSpecialOptions?: boolean;
}) {
  const column = columns.find(c => c.id === value);
  const placeholder = emptyPlaceholder || "选择分栏";
  const options = inComposer && composerSpecialOptions ? (
    <>
      <option value="__auto__">自动匹配分栏</option>
      <option value="__none__">无分栏</option>
      {columns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </>
  ) : (
    <>
      <option value="" disabled={!column && !emptyPlaceholder}>{column ? (inComposer && emptyPlaceholder ? emptyPlaceholder : "移出分栏") : placeholder}</option>
      {columns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </>
  );
  if (inComposer) {
    return <select className="todo-column-select" aria-label={label} value={value}
      onChange={e => onChange(e.target.value)}>{options}</select>;
  }
  const caption = groupShowsName ? "" : column?.name || "";
  return <span className={`todo-column-picker${caption ? "" : " icon-only"}${column ? " has-column" : ""}`}
    style={column ? columnStyle(column.color) : undefined} title={column ? `更改分栏 · ${column.name}` : "选择分栏"}>
    <span className="column-picker-face" aria-hidden="true">
      {column && caption ? <i /> : <TagSimple size={14} />}
      {caption && <span>{caption}</span>}
    </span>
    <select aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
      {options}
    </select>
  </span>;
}

type ListOrder = "original" | "column" | "created" | "createdDesc";
export function useTodoListOrder(key: string) {
  const [order, setOrder] = useState<ListOrder>(() => {
    const saved = localStorage.getItem(key);
    return saved === "column" || saved === "created" || saved === "createdDesc" ? saved : "original";
  });
  const chooseOrder = (value: ListOrder) => {
    localStorage.setItem(key, value);
    setOrder(value);
  };
  return { order, chooseOrder };
}

export function compareCreated(a: DailyTask, b: DailyTask, newestFirst: boolean) {
  const tier = (t: DailyTask) => t.pinned ? (t.priorityPinned ? 0 : 1) : 2;
  const time = (t: DailyTask) => {
    const stamp = Date.parse(t.createdAt || "");
    if (!Number.isFinite(stamp)) return Infinity;
    return newestFirst ? -stamp : stamp;
  };
  return tier(a) - tier(b) || time(a) - time(b) || a.id.localeCompare(b.id);
}

export function TodoColumnBar({ columns, filter, setFilter, todos, onAction, order, chooseOrder, allowCreatedOrder = true, moveColumn }: {
  columns: TodoColumn[]; filter: string; setFilter: (id: string) => void; todos: DailyTask[]; onAction: Action;
  order: ListOrder; allowCreatedOrder?: boolean; chooseOrder: (value: ListOrder) => void; moveColumn: (id: string, target: string) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const press = useRef<ColumnPress | null>(null);
  const skipClick = useRef(false);
  const [heldId, setHeldId] = useState("");
  const [overId, setOverId] = useState("");
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
    setHeldId("");
    setOverId("");
  };
  useEffect(() => {
    const node = bar.current;
    // Let a quick vertical swipe scroll; once held, a chip can also cross wrapped rows.
    const touchMove = (e: TouchEvent) => { if (press.current?.held && e.cancelable) e.preventDefault(); };
    node?.addEventListener("touchmove", touchMove, { passive: false });
    window.addEventListener("blur", cancelPress);
    return () => {
      node?.removeEventListener("touchmove", touchMove);
      window.removeEventListener("blur", cancelPress);
      if (press.current) window.clearTimeout(press.current.timer);
    };
  }, []);
  const startPress = (e: PointerEvent<HTMLButtonElement>, id: string) => {
    if (e.button !== 0 || !e.isPrimary) return;
    cancelPress();
    skipClick.current = false;
    if (columns.length < 2) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const session: ColumnPress = { id, pointer: e.pointerId, x: e.clientX, y: e.clientY, timer: 0, held: false };
    press.current = session;
    session.timer = window.setTimeout(() => {
      session.held = true;
      skipClick.current = true;
      setHeldId(id);
    }, 360);
  };
  const targetAt = (x: number, y: number) => {
    if (!bar.current) return "";
    const under = document.elementFromPoint(x, y);
    if (!under || !bar.current.contains(under)) return "";
    const chip = under.closest<HTMLElement>("[data-sort-column]");
    if (chip) return chip.dataset.sortColumn || "";
    if (under !== bar.current) return "";
    // The gaps between adjacent chips are also valid drop targets.
    for (const button of bar.current.querySelectorAll<HTMLElement>("[data-sort-column]")) {
      const rect = button.getBoundingClientRect();
      if (x >= rect.left - 4 && x <= rect.right + 4 && y >= rect.top - 4 && y <= rect.bottom + 4)
        return button.dataset.sortColumn || "";
    }
    return "";
  };
  const movePress = (e: PointerEvent) => {
    const current = press.current;
    if (!current || current.pointer !== e.pointerId) return;
    if (current.held) setOverId(targetAt(e.clientX, e.clientY));
    else if (Math.hypot(e.clientX - current.x, e.clientY - current.y) > 8) {
      skipClick.current = true;
      cancelPress();
    }
  };
  const finishPress = (e: PointerEvent) => {
    const current = press.current;
    if (!current || current.pointer !== e.pointerId) return;
    const target = current.held ? targetAt(e.clientX, e.clientY) : "";
    cancelPress();
    if (target) moveColumn(current.id, target);
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState(palette[0][1]);
  const [saving, setSaving] = useState(false);
  const start = (c?: TodoColumn) => {
    setEditingId(c?.id || ""); setName(c?.name || ""); setColor(c?.color || palette[columns.length % palette.length][1]);
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (editingId === null || saving || !name.trim()) return;
    setSaving(true);
    try {
      const state = await onAction("todayTodo.saveColumn", { columnId: editingId, name: name.trim(), color });
      const saved = collectColumns(state).find(c => c.name === name.trim());
      if (saved) setFilter(saved.id);
      setEditingId(null);
    } catch { /* The shared action handler displays the error; keep the draft. */ }
    finally { setSaving(false); }
  };
  const remove = async () => {
    if (!editingId || saving) return;
    const col = columns.find(c => c.id === editingId);
    const count = todos.filter(t => t.todoColumn?.id === editingId).length;
    const tip = count > 0
      ? `确定删除分栏「${col?.name || ""}」吗？栏内的 ${count} 条待办不会被删除，会自动回到「全部」列表。`
      : `确定删除空分栏「${col?.name || ""}」吗？`;
    if (!window.confirm(tip)) return;
    setSaving(true);
    try {
      await onAction("todayTodo.deleteColumn", { columnId: editingId });
      if (filter === editingId) setFilter("*");
      setEditingId(null);
    } catch { /* Shared action handler shows toast on failure. */ }
    finally { setSaving(false); }
  };
  const current = columns.find(c => c.id === filter);
  return <div className="todo-column-tools">
    <div ref={bar} className="todo-column-bar" role="group" aria-label="按分栏筛选"
      onPointerMove={movePress} onPointerUp={finishPress}
      onLostPointerCapture={e => { if (press.current?.pointer === e.pointerId) cancelPress(); }}
      onPointerCancel={e => { if (press.current?.pointer === e.pointerId) cancelPress(); }}>
      {columns.length > 0 && <button type="button" className="todo-column-chip" aria-pressed={filter === "*"}
        onClick={() => { setFilter("*"); setEditingId(null); }}>全部<small>{todos.length}</small></button>}
      {columns.map((c, index) => <button key={c.id} type="button" style={columnStyle(c.color)} className="todo-column-chip"
        data-sort-column={c.id} data-held={heldId === c.id || undefined}
        data-drop-side={heldId && overId === c.id && heldId !== c.id ? (columns.findIndex(item => item.id === heldId) < index ? "after" : "before") : undefined}
        title={columns.length > 1 ? "长按拖动调整分栏顺序" : undefined} aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
        onPointerDown={e => startPress(e, c.id)} onContextMenu={e => { if (press.current) e.preventDefault(); }}
        onKeyDown={e => {
          if (e.key === "Escape") { cancelPress(); return; }
          if (!e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
          e.preventDefault();
          const next = columns[index + (e.key === "ArrowLeft" ? -1 : 1)];
          if (next) moveColumn(c.id, next.id);
        }}
        aria-pressed={filter === c.id} onClick={e => {
          if (e.detail && skipClick.current) return;
          setFilter(c.id); setEditingId(null);
        }}>
        <i aria-hidden="true" />{c.name}
        <small>{todos.filter(t => t.todoColumn?.id === c.id).length}</small>
      </button>)}
      <button type="button" className="todo-column-link" onClick={() => start()}>＋ 新建分栏</button>
      {current && <button type="button" className="todo-column-link" onClick={() => start(current)}>编辑分栏</button>}
      {(allowCreatedOrder || columns.length > 0) && filter === "*" && <label className="todo-order-control">排列
        <select aria-label="全部待办排列方式" value={!columns.length && order === "column" ? "original" : order} onChange={e => chooseOrder(e.target.value as ListOrder)}>
          <option value="original">原有顺序</option>
          {columns.length > 0 && <option value="column">按分栏排列</option>}
          {allowCreatedOrder && <>
            <option value="created">创建时间升序（最早在前）</option>
            <option value="createdDesc">创建时间降序（最新在前）</option>
          </>}
        </select>
      </label>}
    </div>
    {editingId !== null && <form onSubmit={save} className="todo-column-editor">
      <input aria-label="分栏名称" placeholder="分栏名称" maxLength={32} autoFocus required value={name} onChange={e => setName(e.target.value)} />
      <div className="todo-column-colors" role="group" aria-label="选择分栏颜色">
        {palette.map(([label, hex]) => <button type="button" key={hex} title={label} aria-label={label} aria-pressed={color === hex}
          style={columnStyle(hex)} onClick={() => setColor(hex)}>{color === hex ? "✓" : ""}</button>)}
        <label title="自定义颜色"><input type="color" value={color} aria-label="自定义颜色" onChange={e => setColor(e.target.value)} /></label>
      </div>
      <button type="submit" className="primary-button" disabled={!name.trim() || saving}>保存分栏</button>
      {Boolean(editingId) && <button type="button" className="secondary-button" style={{ color: "#b42318", borderColor: "#fecdca" }} disabled={saving} onClick={() => void remove()}>删除分栏</button>}
      <button type="button" className="quiet-button" onClick={() => setEditingId(null)}>取消</button>
    </form>}
  </div>;
}
