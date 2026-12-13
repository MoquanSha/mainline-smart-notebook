import React, { useEffect, useRef, useState } from "react";
import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { compareCreated, useTodoListOrder, ColumnPicker, TodoColumnBar, collectColumns, columnStyle, useOrderedTodoColumns } from "../shared/todo-board/frontend/TodoColumns";
import { TodoRecommendationPanel } from "../shared/todo-board/frontend/TodoRecommendationPanel";
import "../shared/todo-board/frontend/todo-columns.css";
import { compareTodos, reorderPayload } from "../../web/todo-presentation.mjs";
import { CompletedHistory } from "./web-features.jsx";
import {
  UNASSIGNED_FILTER,
  normalizeCloudColumn,
} from "../../../smart-column-match.mjs";
import { MobileSortSheet } from "../../../MobileSheets.jsx";

export default function WebTodoBoard({
  scope, day, items, tasks, catalog, saveCatalog, order, pendingOrder, saveOrder,
  busy, mutate, renderItem, fetchPicks, refreshRecords, controlsTarget, visibilityKey,
  prefs, onFilterChange, onColumnsReady, searchOpen, setSearchOpen,
  sortSheetOpen, setSortSheetOpen, onSortChange,
}) {
  const state = {
    meta: { todoColumnOrder: order, pendingTodoColumnOrder: pendingOrder },
    settings: { todoColumns: catalog },
    dailyTasks: items,
    tasks,
    todoRecommendationModelAvailable: Boolean(fetchPicks),
  };
  const { columns, moveColumn } = useOrderedTodoColumns(state, scope + ":todo-column-order", async (ids, seedOnly) => {
    const known = new Map(collectColumns(state).map(c => [c.id, c]));
    const ordered = [...new Set([...ids, ...known.keys()])].map(id => known.get(id)).filter(Boolean);
    await saveOrder(ordered.map(({ id, name, color, updatedAt }) => ({ id, name, color, updatedAt })), seedOnly);
  });

  const columnsSig = columns.map(c => `${c.id}:${c.name}:${c.color}:${c.updatedAt || ""}`).join("|");
  const lastColumnsSigRef = useRef("");
  useEffect(() => {
    if (columnsSig !== lastColumnsSigRef.current) {
      lastColumnsSigRef.current = columnsSig;
      onColumnsReady?.(columns);
    }
  }, [columnsSig, columns, onColumnsReady]);

  const [selected, setSelected] = useState("*");
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    if (!searchOpen) setSearchQuery("");
  }, [searchOpen]);

  const layoutKey = scope + ":todo-list-order";
  const { order: listOrder, chooseOrder } = useTodoListOrder(layoutKey);

  useEffect(() => {
    onSortChange?.(listOrder);
  }, [listOrder, onSortChange]);

  const grouped = listOrder === "column";
  const isUnassigned = selected === UNASSIGNED_FILTER;
  const active = isUnassigned ? null : columns.find(column => column.id === selected);
  const filter = isUnassigned ? UNASSIGNED_FILTER : active?.id || "*";

  useEffect(() => {
    onFilterChange?.(filter);
  }, [filter, onFilterChange]);

  const matchesColumn = item => {
    if (isUnassigned) return !item.todoColumn?.id;
    if (!active) return true;
    return item.todoColumn?.id === active.id;
  };
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchesSearch = item => {
    if (!normalizedQuery) return true;
    const hay = `${item.title || ""} ${item.description || ""} ${(item.comments || []).map(c => c.content || c.rawContent || "").join(" ")}`.toLowerCase();
    return hay.includes(normalizedQuery);
  };

  const today = items.filter(item => item.date === day && item.status === "planned").sort(compareTodos);
  const visible = today.filter(item => matchesColumn(item) && matchesSearch(item));
  const ranks = new Map(columns.map((column, index) => [column.id, index]));
  const rank = item => ranks.get(item.todoColumn?.id) ?? columns.length;
  const createdOrder = !active && !isUnassigned && (listOrder === "created" || listOrder === "createdDesc");
  if (createdOrder) visible.sort((a, b) => compareCreated(a, b, listOrder === "createdDesc"));
  if (!active && !isUnassigned && grouped) visible.sort((a, b) => rank(a) - rank(b));

  const scheduled = items
    .filter(item => item.date > day && item.status === "planned" && matchesColumn(item))
    .sort((a, b) => a.date.localeCompare(b.date) || compareTodos(a, b));
  const pastOpen = items.filter(item => item.date < day && item.status === "planned" && matchesColumn(item));
  const completedCount = items.filter(item => item.status === "done" && matchesColumn(item)).length;

  async function saveColumn(_action, payload) {
    const existing = collectColumns(state).find(column => column.id === payload.columnId);
    const saved = await mutate("todayTodo.saveColumn", {
      ...payload,
      columnId: existing?.id || "todo-column-" + crypto.randomUUID(),
      previousUpdate: catalog.find(column => column.id === payload.columnId)?.updatedAt || "",
    }, { returnResult: true });
    if (!saved?.columns) throw new Error("分栏尚未保存");
    saveCatalog(saved.columns);
    return { ...state, settings: { todoColumns: saved.columns } };
  }

  function assign(item, compact = false) {
    if (!columns.length || item.entryKind !== "today_todo") return null;
    return <ColumnPicker
      columns={columns}
      value={item.todoColumn?.id || ""}
      label={"移动分栏：" + item.title}
      groupShowsName={compact}
      onChange={id => mutate("todayTodo.assignColumn", {
        todoId: item.id,
        baseVersion: item.version,
        todoColumn: normalizeCloudColumn(columns.find(column => column.id === id)) || null,
      })}
    />;
  }

  function move(from, to) {
    const source = today.find(item => item.id === from);
    const restrict = active || grouped ? source?.todoColumn?.id || "" : undefined;
    const payload = reorderPayload(today, from, to, day, restrict);
    if (payload) return mutate("todayTodo.reorder", payload);
  }

  function moveStep(itemId, delta) {
    const idx = visible.findIndex(item => item.id === itemId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= visible.length) return;
    return move(itemId, visible[targetIdx].id);
  }

  return <div className="web-todo-board">
    <TodoColumnBar
      columns={columns}
      filter={filter}
      setFilter={setSelected}
      todos={today}
      onAction={saveColumn}
      moveColumn={moveColumn}
      order={listOrder}
      chooseOrder={chooseOrder}
    />
    {pendingOrder && <small className="todo-capture-note" role="status">分栏顺序已存本机，等待账号同步</small>}

    {searchOpen && (
      <div className="mobile-search-bar" role="search">
        <MagnifyingGlass size={16} aria-hidden="true" />
        <input
          type="search"
          autoFocus
          aria-label="搜索今日待办"
          placeholder="搜索待办标题或笔记…"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
        />
        {searchQuery && (
          <button type="button" aria-label="清空搜索" onClick={() => setSearchQuery("")}>
            <X size={15} />
          </button>
        )}
      </div>
    )}

    <TodoRecommendationPanel
      state={state}
      day={day}
      column={filter}
      fetchPicks={fetchPicks}
      refreshRecords={refreshRecords}
      refreshDisabled={busy}
      controlsTarget={controlsTarget}
      visibilityKey={visibilityKey}
      defaultCollapsed={(prefs?.aiPanelDefault || "collapsed") === "collapsed"}
    />

    <section
      className="todo-list"
      aria-label={isUnassigned ? "无分栏待办" : active?.name || "今天的待办"}
      style={active && columnStyle(active.color)}
    >
      {visible.length
        ? visible.map((item, idx) => renderItem(item, {
            picker: assign(item, Boolean(active)),
            columns,
            onAssignColumn: id => mutate("todayTodo.assignColumn", {
              todoId: item.id,
              baseVersion: item.version,
              todoColumn: normalizeCloudColumn(columns.find(column => column.id === id)) || null,
            }),
            onMove: createdOrder ? undefined : move,
            canMoveUp: !createdOrder && idx > 0,
            canMoveDown: !createdOrder && idx < visible.length - 1,
            onMoveUp: () => moveStep(item.id, -1),
            onMoveDown: () => moveStep(item.id, 1),
          }))
        : <p className="empty">{normalizedQuery ? "没有匹配该关键词的待办。" : isUnassigned ? "当前没有未分栏待办。" : active ? "这一栏暂无待办" : "今天的待办已清空，点右下角 + 写下一件新的事。"}</p>}
    </section>

    {scheduled.length > 0 && (
      <details className="scheduled mobile-subtle-drawer">
        <summary>已预约 {scheduled.length} 项</summary>
        {scheduled.map(item => (
          <div key={item.id} className="todo-scheduled-item">
            <time>{item.date}</time>
            <strong>{item.title}</strong>
            {assign(item)}
            <button disabled={busy} onClick={() => mutate("todayTodo.delete", { todoId: item.id, baseVersion: item.version })}>取消</button>
          </div>
        ))}
      </details>
    )}

    {completedCount > 0 && (
      <details className="history mobile-subtle-drawer completed-drawer">
        <summary>历史归档与完成记录（累计完成 {completedCount} 项）</summary>
        <CompletedHistory items={items.filter(matchesColumn)} render={item => renderItem(item, { columns })} />
      </details>
    )}

    {pastOpen.length > 0 && (
      <details className="history mobile-subtle-drawer">
        <summary>以往待办（{pastOpen.length} 项）</summary>
        {pastOpen.map(item => renderItem(item, { columns }))}
      </details>
    )}

    <MobileSortSheet
      open={Boolean(sortSheetOpen)}
      value={listOrder}
      hasColumns={columns.length > 0}
      onSelect={chooseOrder}
      onClose={() => setSortSheetOpen?.(false)}
    />
  </div>;
}
