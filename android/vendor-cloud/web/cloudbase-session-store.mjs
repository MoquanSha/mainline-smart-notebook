const checked = result => {
  if (result?.code) throw Object.assign(new Error('CloudBase session operation failed'), { code: String(result.code) });
  return result;
};
const dataOf = value => { const result = checked(value); return Array.isArray(result?.data) ? result.data[0] : result?.data; };
const clean = value => { const { _id, ...record } = value; return record; };
const checkedId = id => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('A hashed session key is required');
  return id;
};

/**
 * Uses the raw server-side CloudBase database, not the notebook sync wrapper.
 * Both collections must be server-only. Deployment must verify expiry cleanup
 * (TTL where supported, or bounded server-side cleanup) for expireAt.
 * Logical expiry is checked by the gateway before physical cleanup.
 * Never convert database/permission failures into "session not found".
 */
export function createCloudBaseSessionStore(db, { sessions = 'web_sessions', limits = 'web_login_limits' } = {}) {
  if (typeof db?.runTransaction !== 'function') throw new Error('CloudBase transactions are required');
  if (![sessions, limits].every(name => /^[a-z][a-z0-9_]{1,31}$/.test(name)) || sessions === limits) throw new Error('Distinct private collection names are required');
  return {
    async cleanupExpired(now) {
      // Opportunistic, bounded cleanup during a new login only. No timer or
      // idle polling. Recheck expiry in the transaction so a renewed limit
      // record cannot be deleted by a stale cleanup query.
      let removed = 0;
      for (const name of [sessions, limits]) {
        const result = checked(await db.collection(name).where({ expireAt: db.command.lt(new Date(now)) }).limit(10).get());
        for (const candidate of result.data || []) {
          if (!/^[a-f0-9]{64}$/.test(candidate._id || candidate.id || '')) continue;
          const deleted = await db.runTransaction(async tx => {
            const ref = tx.collection(name).doc(candidate._id || candidate.id);
            const current = dataOf(await ref.get());
            if (!current || new Date(current.expireAt).getTime() >= now || !Number.isFinite(new Date(current.expireAt).getTime())) return false;
            checked(await ref.remove());
            return true;
          });
          if (deleted) removed++;
        }
      }
      return removed;
    },
    async get(id) {
      const record = dataOf(await db.collection(sessions).doc(checkedId(id)).get());
      return record ? clean(record) : null;
    },
    async create(record) {
      if (!Number.isFinite(record.expiresAt) || record.version !== 1 || !record.sealed) throw new Error('Invalid session record');
      await db.runTransaction(async tx => {
        const ref = tx.collection(sessions).doc(checkedId(record.id));
        if (dataOf(await ref.get())) throw new Error('Session already exists');
        checked(await ref.set({ ...clean(record), expireAt: new Date(record.expiresAt) }));
      });
    },
    async compareAndSet(id, version, patch) {
      if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid session version');
      if (Object.keys(patch).some(field => !['kind', 'attempts', 'nextPollAt', 'expiresAt'].includes(field))) throw new Error('Invalid session transition');
      if (patch.expiresAt !== undefined && !Number.isFinite(patch.expiresAt)) throw new Error('Invalid session expiry');
      return db.runTransaction(async tx => {
        const ref = tx.collection(sessions).doc(checkedId(id));
        const previous = dataOf(await ref.get());
        if (!previous || previous.version !== version) return null;
        const next = {
          ...clean(previous),
          ...patch,
          ...(patch.expiresAt !== undefined ? { expireAt: new Date(patch.expiresAt) } : {}),
          version: version + 1,
        };
        checked(await ref.set(next));
        return next;
      });
    },
    async delete(id) { checked(await db.collection(sessions).doc(checkedId(id)).remove()); },
    async takeRateLimit(id, now, maximum, windowMs) {
      if (!Number.isFinite(now) || !Number.isSafeInteger(maximum) || maximum < 1 || !Number.isFinite(windowMs) || windowMs <= 0) throw new Error('Invalid rate limit');
      return db.runTransaction(async tx => {
        const ref = tx.collection(limits).doc(checkedId(id));
        const previous = dataOf(await ref.get());
        const current = previous && now < previous.until ? previous : { count: 0, until: now + windowMs };
        if (current.count >= maximum) return false;
        checked(await ref.set({ count: current.count + 1, until: current.until, expireAt: new Date(current.until) }));
        return true;
      });
    },
  };
}
