// Keep metadata under its import date and store each account's original audio once.
// All keys share the notebook's normal account-removal prefix.
export function openVoiceQueue(database, {scope, user, workspace, date, migrateLegacy = false}) {
  const prefix = scope + ':voice-v2:' + JSON.stringify([user, workspace]) + ':';
  const dayKey = prefix + 'day:' + date;
  const sourceKey = digest => prefix + 'source:' + digest;
  const audioKey = digest => prefix + 'audio:' + digest;
  const legacy = user + ':' + workspace + ':voice-batch-v1:' + date;

  async function access(mode, change) {
    const db = await database;
    const tx = db.transaction('accounts', mode);
    const entries = tx.objectStore('accounts');
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('录音队列未能保存到本机'));
    });
    done.catch(() => {});
    const get = key => new Promise((resolve, reject) => {
      const read = entries.get(key);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    try {
      const result = await change(entries, get);
      await done;
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* the transaction already ended */ }
      if (error?.name === 'QuotaExceededError' || tx.error?.name === 'QuotaExceededError')
        throw new Error('手机存储空间不足。这段录音仍在原文件夹，腾出空间后可重新选择。');
      throw error;
    }
  }

  async function load() {
    if (!migrateLegacy) return access('readonly', async (_, get) => await get(dayKey) || []);
    return access('readwrite', async (entries, get) => {
      const current = await get(dayKey) || [], old = await get(legacy);
      if (!Array.isArray(old)) return current;
      for (const {file, ...clip} of old) {
        if (current.some(row => row.digest === clip.digest)) continue;
        const imported = await get(sourceKey(clip.digest)) || {dates:[], audioDates:[]};
        // Preserve earlier dated transcripts and corrections even if an older version
        // let the same recording into two batches. Share any surviving binary.
        if (!imported.dates.includes(date)) imported.dates.push(date);
        if (file && !clip.result && !['saved','done'].includes(clip.phase)) {
          if (!imported.audioDates.length) entries.put(file, audioKey(clip.digest));
          if (!imported.audioDates.includes(date)) imported.audioDates.push(date);
        }
        entries.put(imported, sourceKey(clip.digest));
        current.push(clip);
      }
      entries.put(current, dayKey);
      entries.delete(legacy);
      return current;
    });
  }
  function add(clip, file) {
    return access('readwrite', async (entries, get) => {
      const imported = await get(sourceKey(clip.digest));
      if (imported) return {otherDate:imported.dates[0]};
      const rows = [...(await get(dayKey) || []), clip];
      entries.put(file, audioKey(clip.digest));
      entries.put({dates:[date], audioDates:[date]}, sourceKey(clip.digest));
      entries.put(rows, dayKey);
      return {rows};
    });
  }
  function patch(digest, fields) {
    return access('readwrite', async (entries, get) => {
      const rows = await get(dayKey) || [];
      const index = rows.findIndex(row => row.digest === digest);
      if (index === -1) throw new Error('这段录音已移出当前日期。');
      const {file, ...values} = fields;
      rows[index] = {...rows[index], ...values};
      if (file === null) await release(entries, get, digest, false);
      entries.put(rows, dayKey);
      return rows;
    });
  }
  function remove(digest) {
    return access('readwrite', async (entries, get) => {
      const rows = await get(dayKey) || [], row = rows.find(clip => clip.digest === digest);
      if (!row || row.phase !== 'ready') throw new Error('请先完成正在处理的录音。');
      const next = rows.filter(clip => clip.digest !== digest);
      entries.put(next, dayKey);
      await release(entries, get, digest, true);
      return next;
    });
  }
  async function release(entries, get, digest, removeDate) {
    const source = await get(sourceKey(digest));
    if (!source) return;
    source.audioDates = source.audioDates.filter(day => day !== date);
    if (!source.audioDates.length) entries.delete(audioKey(digest));
    if (removeDate) source.dates = source.dates.filter(day => day !== date);
    if (source.dates.length) entries.put(source, sourceKey(digest));
    else entries.delete(sourceKey(digest));
  }
  return {load, add, patch, remove, file: digest => access('readonly', (_, get) => get(audioKey(digest)))};
}
