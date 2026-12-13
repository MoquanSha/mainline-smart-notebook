// Account deletion for the web service. Physically removes the caller's
// workspace content, uploaded photos, login identities and account records.
// Identity always comes from the verified principal, never from the payload.
// Every step is idempotent, so a request that fails midway can be retried by
// the same still-valid session: content is purged first and the login records
// that make the session valid are removed last.

export const ACCOUNT_DELETE_CONFIRM = '注销我的账号';

// Workspace-scoped content, keyed by ownerOpenId === workspaceId.
export const CONTENT_COLLECTIONS = Object.freeze([
  'tasks', 'task_steps', 'captures', 'proposals', 'daily_tasks', 'day_records', 'timeline_events',
  'source_links', 'planning_profiles', 'sync_state', 'sync_signals', 'sync_runs', 'ai_runs',
  'webhook_events', 'usage_ledger', 'identity_bind_codes', 'invites',
]);
const PHOTO_COLLECTIONS = ['daily_tasks', 'captures'];
const PAGE = 100;
const MAX_ROUNDS = 200;

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const missingCollection = error => /not exist|DATABASE_COLLECTION_NOT_EXIST/i.test(String(error?.code || '') + String(error?.message || ''));
const checked = result => { if (result?.code) fail('SERVICE_UNAVAILABLE', 503); return result; };

export function collectFileIds(value, found = new Set(), depth = 0) {
  if (depth > 12 || !value || typeof value !== 'object') return found;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'fileID' && typeof item === 'string' && item.startsWith('cloud://') && item.length <= 2048) found.add(item);
    else if (item && typeof item === 'object') collectFileIds(item, found, depth + 1);
  }
  return found;
}

export function createAccountDeletion({ db, app, identityCollections = [], now = Date.now }) {
  if (!db || typeof db.collection !== 'function') throw new Error('Database required');

  async function removeWhere(name, where) {
    let removed = 0;
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      let result;
      try { result = checked(await db.collection(name).where(where).remove()); }
      catch (error) { if (missingCollection(error)) return removed; throw error; }
      const count = Number(result?.deleted ?? result?.stats?.removed ?? 0);
      removed += count;
      if (!count) return removed;
    }
    fail('SERVICE_UNAVAILABLE', 503);
  }

  async function listWhere(name, where) {
    const rows = [];
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      let result;
      try { result = checked(await db.collection(name).where(where).skip(round * PAGE).limit(PAGE).get()); }
      catch (error) { if (missingCollection(error)) return rows; throw error; }
      const page = Array.isArray(result?.data) ? result.data : [];
      rows.push(...page);
      if (page.length < PAGE) return rows;
    }
    fail('SERVICE_UNAVAILABLE', 503);
  }

  async function removeDoc(name, id) {
    try { checked(await db.collection(name).doc(id).remove()); }
    catch (error) { if (!missingCollection(error)) throw error; }
  }

  return async function deleteAccount(principal, payload = {}) {
    if (payload.confirmText !== ACCOUNT_DELETE_CONFIRM) fail('VALIDATION');
    const { userId, workspaceId, role, membershipId } = principal || {};
    if (!userId || !workspaceId || !membershipId) fail('FORBIDDEN', 403);
    // Purging a workspace removes everyone's content in it, so only the sole
    // owner of a single personal workspace can delete through this path.
    if (role !== 'owner') fail('ACCOUNT_DELETE_BLOCKED', 409);
    const [ownMemberships, spaceMemberships] = await Promise.all([
      listWhere('memberships', { userId, status: 'active', deletedAt: '' }),
      listWhere('memberships', { workspaceId, status: 'active', deletedAt: '' }),
    ]);
    if (ownMemberships.some(item => item.workspaceId !== workspaceId) ||
        spaceMemberships.some(item => item.userId !== userId)) fail('ACCOUNT_DELETE_BLOCKED', 409);

    // 1. Photos referenced by this workspace's records.
    const fileIds = new Set();
    for (const name of PHOTO_COLLECTIONS) for (const row of await listWhere(name, { ownerOpenId: workspaceId })) collectFileIds(row, fileIds);
    const files = [...fileIds];
    if (files.length && app?.deleteFile) {
      for (let index = 0; index < files.length; index += 50) {
        const result = await app.deleteFile({ fileList: files.slice(index, index + 50) });
        if (result?.code) fail('SERVICE_UNAVAILABLE', 503);
      }
    }

    // 2. Workspace content.
    const removed = {};
    for (const name of CONTENT_COLLECTIONS) removed[name] = await removeWhere(name, { ownerOpenId: workspaceId });

    // 3. Login identities and devices. Claim documents carry userId too, so
    // the same email or phone can register again afterwards.
    for (const name of identityCollections) await removeWhere(name, { userId });
    await removeWhere('identities', { userId });
    await removeWhere('sync_access', { userId });
    await removeWhere('devices', { userId });

    // 4. Account records last: until here the session stays valid for retry.
    await removeDoc('memberships', membershipId);
    await removeDoc('workspaces', workspaceId);
    await removeDoc('users', userId);
    return { deletedAt: new Date(now()).toISOString(), files: files.length, removed };
  };
}
