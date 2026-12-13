// Keep the browser order identical to notebookApi and desktop 1.1.61.
export const pinTier = row => row.pinned ? row.priorityPinned ? 0 : 1 : 2;
const rank = row => Number(row.sortRank) > 0 ? Number(row.sortRank) : Date.parse(row.createdAt || '') || 0;
export function compareTodos(a, b) {
  return pinTier(a) - pinTier(b) || rank(b) - rank(a)
    || String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(a.id).localeCompare(String(b.id));
}
export function reorderPayload(items, fromId, toId, date, columnId) {
  const rows = [...items].sort(compareTodos);
  const belongs = row => columnId === undefined || (row.todoColumn?.id || '') === columnId;
  const group = rows.filter(belongs);
  const from = group.findIndex(row => row.id === fromId), to = group.findIndex(row => row.id === toId);
  if (from < 0 || to < 0 || from === to || pinTier(group[from]) !== pinTier(group[to])) return null;
  const [moved] = group.splice(from, 1);
  group.splice(to, 0, moved);
  let next = 0;
  return { date, orderedIds: rows.map(row => belongs(row) ? group[next++].id : row.id), versions: Object.fromEntries(rows.map(row => [row.id, Number(row.version || 1)])) };
}
export function inverseTodo(action, payload, before, after) {
  if (!before || !after || Number(after.version) !== Number(before.version) + 1) return null;
  const base = { todoId: before.id, baseVersion: after.version };
  if (action === 'todayTodo.complete' && before.status === 'planned') return { action: 'todayTodo.reopen', payload: base };
  if (action === 'todayTodo.reopen' && before.status === 'done') return { action: 'todayTodo.complete', payload: base };
  if (action === 'todayTodo.setPin') return { action, payload: { ...base, pinned: Boolean(before.pinned) } };
  return null;
}
