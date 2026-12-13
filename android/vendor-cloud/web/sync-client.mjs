import { openVoiceQueue } from './voice-queue.mjs';
const COLLECTIONS = ['tasks', 'daily_tasks', 'captures', 'day_records'];
export const emptyCache = () => ({ version: 1, ready: false, sequence: 0, records: Object.fromEntries(COLLECTIONS.map(name => [name, {}])) });

export function applyRecords(cache, records, beforeApply) {
  for (const { collection, document } of records || []) {
    if (!COLLECTIONS.includes(collection) || !document || typeof document.id !== 'string' || !document.id) throw new Error('同步内容不完整，已保留上次数据');
    // Explicit tombstones remain in cache, preventing absent rows from being
    // mistaken for a deletion and older pages from resurrecting a record.
    const old = Object.hasOwn(cache.records[collection], document.id) ? cache.records[collection][document.id] : null;
    if (!old || Number(document.version || 0) >= Number(old.version || 0)) {
      beforeApply?.(collection, document.id);
      Object.defineProperty(cache.records[collection], document.id, { value: document, writable: true, enumerable: true, configurable: true });
    }
  }
}

export function verifyColumnOrder(order, userId, workspaceId, previous) {
  if (!order || order.userId !== userId || order.workspaceId !== workspaceId ||
      !Number.isSafeInteger(order.version) || order.version < 0) throw new Error('分栏顺序与当前账号或工作区不匹配');
  if (previous?.userId === userId && previous.workspaceId === workspaceId && previous.version >= order.version) return previous;
  if (!Array.isArray(order.columns) || (order.version === 0) !== (order.columns.length === 0) ||
      order.columns.some(c => !c || !/^todo-column-[\w-]+$/.test(c.id) || typeof c.name !== 'string' || !c.name.trim() ||
        !/^#[a-f0-9]{6}$/i.test(c.color) || !Number.isFinite(Date.parse(c.updatedAt))) ||
      new Set(order.columns.map(c => c.id)).size !== order.columns.length) throw new Error('云端分栏顺序不完整');
  return order;
}

const visible = row => Boolean(row && !row.deletedAt && !row.trashedAt && !row.permanentlyPurgedAt);

function summarizeChanges(previous, cache, touched) {
  const summary = { initial: !previous.ready, added: 0, updated: 0, removed: 0, addedByCollection: {},
    columnsChanged: previous.ready && (cache.todoColumns !== previous.todoColumns || cache.todoColumnOrder !== previous.todoColumnOrder) };
  for (const [collection, ids] of touched) {
    for (const id of ids) {
      const prior = previous.records[collection];
      const before = Object.hasOwn(prior, id) ? prior[id] : undefined, after = cache.records[collection][id];
      if (visible(before) !== visible(after)) {
        if (visible(after)) {
          summary.added++;
          summary.addedByCollection[collection] = (summary.addedByCollection[collection] || 0) + 1;
        }
        else summary.removed++;
      } else if (visible(after) && (before.version !== after.version || JSON.stringify(before) !== JSON.stringify(after))) {
        summary.updated++;
      }
    }
  }
  return summary;
}

export async function synchronize({ call, previous = emptyCache(), userId, workspaceId, save, onSummary }) {
  // Copy a collection only on its first incoming row. A head check should not
  // duplicate the notebook (including long diary originals) in phone memory.
  const cache = { ...previous, records: { ...previous.records } };
  const touched = new Map();
  const track = (collection, id) => {
    if (!touched.has(collection)) {
      touched.set(collection, new Set());
      cache.records[collection] = { ...previous.records[collection] };
    }
    touched.get(collection).add(id);
  };
  if (userId && cache.todoColumnOrder && (cache.todoColumnOrder.userId !== userId || cache.todoColumnOrder.workspaceId !== workspaceId)) throw new Error('分栏缓存属于其他账号');
  const head = await call('sync.snapshot', { historyProtocol: 2,
    ...(userId ? { columnOrderProtocol: 1, knownOrderVersion: cache.todoColumnOrder?.version ?? -1 } : {}) });
  if (head.streamProtocol !== 2 || head.syncWorkspaceId !== workspaceId) throw new Error('云端完整同步协议尚未准备好，原数据已保留');
  if (userId && head.columnOrder) cache.todoColumnOrder = verifyColumnOrder(head.columnOrder, userId, workspaceId, cache.todoColumnOrder);
  if (cache.ready && cache.sequence > head.sequence) throw new Error('云端同步序号回退，已停止覆盖缓存');
  if (!cache.ready) {
    let cursor;
    do {
      const page = await call('sync.historyPage', cursor ? { cursor } : {});
      if (page.nextCursor?.workspaceId !== workspaceId || !Number.isSafeInteger(page.nextCursor?.changeAfter)) throw new Error('历史同步范围错误');
      if (JSON.stringify(cursor) === JSON.stringify(page.nextCursor) && page.hasMore) throw new Error('历史同步未前进');
      applyRecords(cache, page.records, track);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (true);
    cache.sequence = cursor.changeAfter;
    cache.ready = true;
  }
  if (cache.sequence < head.sequence || !previous.ready) {
    let cursor;
    do {
      const page = await call('sync.changes', cursor ? { cursor } : { after: cache.sequence });
      if (page.nextCursor?.workspaceId !== workspaceId || !Number.isSafeInteger(page.nextCursor?.through)) throw new Error('增量同步范围错误');
      if (JSON.stringify(cursor) === JSON.stringify(page.nextCursor) && page.hasMore) throw new Error('增量同步未前进');
      applyRecords(cache, page.records, track);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (true);
    cache.sequence = cursor.through;
  }
  cache.date = head.date;
  if (Array.isArray(head.todoColumns) && JSON.stringify(head.todoColumns) !== JSON.stringify(previous.todoColumns)) cache.todoColumns = head.todoColumns;
  cache.syncedAt = new Date().toISOString();
  if (touched.size || cache.ready !== previous.ready || cache.sequence !== previous.sequence || cache.date !== previous.date ||
      cache.todoColumns !== previous.todoColumns || cache.todoColumnOrder !== previous.todoColumnOrder) {
    await save(cache); // Never advance the persistent cursor before its records.
  }
  if (onSummary) onSummary(summarizeChanges(previous, cache, touched));
  return cache;
}

export function openBrowserStore(indexedDB) {
  const ready = new Promise((resolve, reject) => {
    const request = indexedDB.open('mainline-web-test-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('accounts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('浏览器无法保存草稿，请允许本网站使用本地存储'));
  });
  async function access(key, value, write) {
    const db = await ready;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', write ? 'readwrite' : 'readonly');
      const request = write ? tx.objectStore('accounts').put(value, key) : tx.objectStore('accounts').get(key);
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(new Error('本地存储未成功，内容仍保留在输入框，请先复制保存'));
    });
  }
  // Removes every cached record, queue and draft saved under one account scope.
  async function clearPrefix(prefix) {
    const db = await ready;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      const cursor = tx.objectStore('accounts').openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        if (typeof item.key === 'string' && item.key.startsWith(prefix)) item.delete();
        item.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(new Error('本地缓存未能清除，请在浏览器设置中清除本网站数据'));
    });
  }
  async function changeOrder(key, change) {
    const db = await ready;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      const store = tx.objectStore('accounts'), read = store.get(key);
      let next;
      read.onsuccess = () => {
        const prior = read.result || {};
        next = change(prior);
        if (next !== prior) store.put(next, key);
      };
      tx.oncomplete = () => resolve(next);
      tx.onerror = tx.onabort = () => reject(new Error('未能在本浏览器保存分栏顺序'));
    });
  }
  return { get: key => access(key), set: (key, value) => access(key, value, true), clearPrefix, changeOrder,
    voiceQueue: options => openVoiceQueue(ready, options) };
}
