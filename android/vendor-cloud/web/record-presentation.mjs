export const isLive = row => !row.deletedAt && !row.trashedAt && !row.permanentlyPurgedAt;
export function recordDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return value;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp + 8 * 3600000).toISOString().slice(0, 10) : '';
}
export const journalDate = item => recordDate(item.journalDate || item.occurredAt || item.createdAt);
export function supplements(item) {
  const byId = new Map();
  for (const row of [...(item.annotations || []), ...(item.journalSupplements || [])]) {
    const key = row.id || `${row.createdAt}:${row.content || row.body || ''}`;
    const old = byId.get(key);
    if (!old || Number(row.version || 0) >= Number(old.version || 0)) byId.set(key, row);
  }
  return [...byId.values()].filter(isLive).map(row => ({ ...row, content: row.content || row.body || '' }))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}
export function journalBody(item) {
  let body = String(item.organizedContent || item.markdown || item.content || item.rawContent || '');
  // Only remove a known generated suffix, never a heading written by the user.
  const suffix = (item.journalSupplements || []).length
    ? '\n\n### 补充\n\n' + item.journalSupplements.map(row => `- ${row.content}`).join('\n') : '';
  if (suffix && body.endsWith(suffix)) body = body.slice(0, -suffix.length);
  return body;
}
export function matchesJournal(item, query) {
  const text = [item.journalTitle, item.content, item.rawContent, item.organizedContent, item.markdown,
    ...supplements(item).map(row => row.content)].filter(Boolean).join('\n');
  return text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}
export function journalGroups(items, date, query = '') {
  const rows = items.filter(isLive).filter(row => matchesJournal(row, query));
  const visible = rows.filter(row => !row.hiddenAt);
  const dates = [...new Set(visible.map(journalDate).filter(day => day && day !== date))].sort().reverse();
  return {
    favorites: visible.filter(row => row.favoritedAt),
    hidden: rows.filter(row => row.hiddenAt),
    today: visible.filter(row => journalDate(row) === date),
    history: dates.map(day => ({ date: day, entries: visible.filter(row => journalDate(row) === day) })),
  };
}
export function completedTodos(items, date = '') {
  return items.filter(isLive).filter(row => row.status === 'done' && (!date || recordDate(row.completedAt) === date))
    .sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')));
}
