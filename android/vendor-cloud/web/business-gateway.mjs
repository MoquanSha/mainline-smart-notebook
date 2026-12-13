import { createHash } from 'node:crypto';
import { EMAIL_ACCOUNTS } from './email-accounts.mjs';
import { PHONE_ACCOUNTS } from './phone-accounts.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const denied = (code = 'FORBIDDEN', status = 403) => Object.assign(new Error(code), { code, status });
const row = result => {
  if (result?.code) throw denied('SERVICE_UNAVAILABLE', 503);
  return Array.isArray(result?.data) ? result.data[0] : result?.data;
};

// No identity cache: revocation and membership changes take effect on the next
// business request. No heartbeat writes are needed for a browser session.
export function createPrincipalResolver(db, { now = Date.now } = {}) {
  return async account => {
    if (!account || ['token', 'deviceId', 'userId', 'workspaceId'].some(k => typeof account[k] !== 'string' || !account[k])) throw denied('SESSION_INVALID', 401);
    const device = row(await db.collection('devices').doc(account.deviceId).get());
    if (!device || device.status !== 'paired' || device.deletedAt || device.deviceTokenHash !== hash(account.token) ||
        (device.userId || device.pairedByUserId) !== account.userId ||
        (device.workspaceId || device.ownerOpenId) !== account.workspaceId) throw denied('SESSION_INVALID', 401);
    if (device.authAccountId) {
      const table = device.source === 'wechat_mobile' ? 'identities' : device.source === 'email' ? EMAIL_ACCOUNTS : PHONE_ACCOUNTS;
      const identity = row(await db.collection(table).doc(device.authAccountId).get());
      if (!identity || identity.status !== 'active' || identity.userId !== account.userId ||
          (device.source === 'wechat_mobile' && (identity.deletedAt || identity.provider !== 'wechat_mobile' || identity.activeWorkspaceId !== account.workspaceId)) ||
          identity.authEpoch !== device.authEpoch || !Number.isFinite(device.authExpiresAt) || device.authExpiresAt <= now()) throw denied('SESSION_INVALID', 401);
    }
    const memberId = `membership_${hash(`${account.workspaceId}:${account.userId}`).slice(0, 40)}`;
    const [membership, workspace] = await Promise.all([
      db.collection('memberships').doc(memberId).get().then(row),
      db.collection('workspaces').doc(account.workspaceId).get().then(row),
    ]);
    if (!membership || membership.userId !== account.userId || membership.workspaceId !== account.workspaceId ||
        membership.status !== 'active' || membership.deletedAt || !['owner', 'admin', 'member'].includes(membership.role) ||
        !workspace || workspace.status !== 'active' || workspace.deletedAt) throw denied();
    return { userId: account.userId, workspaceId: account.workspaceId, role: membership.role,
      membershipId: memberId, memberships: [membership], openId: '',
      ...(workspace.todoColumns?.length ? { todoColumns: workspace.todoColumns } : {}) };
  };
}

// Explicitly excludes account administration, arbitrary database access, bulk
// deletion, sync.replaceTasks, and client-selected owner/device credentials.
export const WEB_ACTIONS = new Set([
  'sync.snapshot', 'sync.historyPage', 'sync.changes', 'attachment.previews', 'attachment.upload', 'organization.review',
  'voice.status', 'voice.prepare', 'voice.submit', 'voice.query', 'voice.cleanup',
  'todayTodo.list', 'todayTodo.completedByDate', 'todayTodo.history', 'todayTodo.add',
  'todayTodo.complete', 'todayTodo.reopen', 'todayTodo.defer', 'todayTodo.delete',
  'todayTodo.setPin', 'todayTodo.reorder', 'todayTodo.commentAdd', 'todayTodo.commentDelete',
  'todayTodo.saveColumn', 'todayTodo.assignColumn',
  'todayTodo.reorderColumns',
  'journal.overview', 'journal.listToday', 'journal.listArchive', 'journal.create',
  'journal.organizationStep', 'journal.toggleItem', 'journal.append', 'journal.archive',
  'journal.restore', 'journal.delete', 'capture.setFavorite', 'capture.hide', 'capture.restoreHidden',
  'diary.appendInput', 'diary.organizeInput', 'diary.organizationStep', 'diary.refresh',
  'proposal.list', 'proposal.apply', 'proposal.applyAll', 'proposal.update', 'proposal.restore', 'proposal.reject', 'proposal.defer',
  'task.list', 'task.update', 'task.completeStep', 'task.archive',
  'trash.list', 'trash.restore', 'data.export', 'workspace.me', 'account.delete',
]);
const READ_ACTIONS = new Set(['sync.snapshot', 'sync.historyPage', 'sync.changes', 'attachment.previews',
  'organization.review', 'todayTodo.list', 'todayTodo.completedByDate', 'todayTodo.history', 'journal.overview',
  'journal.listToday', 'journal.listArchive', 'proposal.list', 'task.list', 'trash.list', 'data.export', 'workspace.me']);
const reserved = new Set(['ownerOpenId', 'workspaceId', 'userId', 'principal', 'token', 'deviceToken', 'accessOpenIds']);
function checkPayload(value, depth = 0, parent = '') {
  if (depth > 20) throw denied('INVALID_PAYLOAD', 400);
  if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
    if ((reserved.has(key) && !(parent === 'cursor' && key === 'workspaceId')) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw denied('INVALID_PAYLOAD', 400);
    checkPayload(item, depth + 1, key);
  }
}
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...headers, ...extra } });

export function createBusinessGateway({ sessions, resolvePrincipal, dispatch, uploadImage, transcribeVoice, deleteAccount, saveColumnOrder, store, now = Date.now }) {
  return async request => {
    try {
      if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      const account = await sessions.authenticate(request, { write: true });
      const text = await request.text();
      if (Buffer.byteLength(text) > 850_000) return json({ error: 'RECORD_CAPACITY' }, 413);
      let body;
      try { body = JSON.parse(text); } catch { throw denied('INVALID_PAYLOAD', 400); }
      if (!body || !WEB_ACTIONS.has(body.action) || !body.payload || Array.isArray(body.payload) || typeof body.payload !== 'object') throw denied('INVALID_ACTION', 400);
      if (!READ_ACTIONS.has(body.action) && !/^web_[a-zA-Z0-9_-]{16,100}$/.test(body.requestId || '')) throw denied('REQUEST_ID_REQUIRED', 400);
      checkPayload(body.payload);
      if (body.action === 'proposal.applyAll' && (!Array.isArray(body.payload.selections) || !body.payload.selections.length || body.payload.selections.length > 20)) throw denied('INVALID_PAYLOAD',400);
      const principal = await resolvePrincipal(account);
      if (/organizationStep|organizeInput|diary.refresh/.test(body.action) &&
          !await store.takeRateLimit(hash(`ai:${account.userId}`), now(), 12, 600_000)) throw denied('RATE_LIMITED', 429);
      if (!await store.takeRateLimit(hash(`business:${account.userId}:${account.workspaceId}`), now(), 120, 60_000)) throw denied('RATE_LIMITED', 429);
      if ((body.payload.expectedUser !== undefined && body.payload.expectedUser !== principal.userId) ||
          (body.payload.expectedWorkspace !== undefined && body.payload.expectedWorkspace !== principal.workspaceId)) throw denied();
      if (body.action.startsWith('voice.')) {
        if (body.payload.expectedUser !== principal.userId || body.payload.expectedWorkspace !== principal.workspaceId) throw denied();
        if (!transcribeVoice) throw denied('VOICE_NOT_CONFIGURED', 503);
        if (['voice.submit','voice.prepare'].includes(body.action) &&
            !await store.takeRateLimit(hash(body.action + ':' + principal.userId), now(), 100, 3600000)) throw denied('RATE_LIMITED',429);
        return json({ ok:true, data:await transcribeVoice(body.action, body.payload, principal) });
      }
      if (body.action === 'attachment.upload') {
        if (!uploadImage) throw denied('SERVICE_UNAVAILABLE', 503);
        if (!await store.takeRateLimit(hash(`image:${account.userId}`), now(), 30, 600_000)) throw denied('RATE_LIMITED', 429);
        return json({ ok: true, data: await uploadImage(body.payload, principal) });
      }
      if (body.action === 'account.delete') {
        if (!deleteAccount || typeof sessions.end !== 'function') throw denied('SERVICE_UNAVAILABLE', 503);
        if (!await store.takeRateLimit(hash(`account-delete:${account.userId}`), now(), 3, 3_600_000)) throw denied('RATE_LIMITED', 429);
        const data = await deleteAccount(principal, body.payload);
        return json({ ok: true, data }, 200, { 'Set-Cookie': await sessions.end(request) });
      }
      if (body.action === 'todayTodo.reorderColumns') {
        if (body.payload.expectedUser !== principal.userId || body.payload.expectedWorkspace !== principal.workspaceId) throw denied();
        const order = await saveColumnOrder(principal, body.payload);
        return json({ ok: true, data: { columnOrder: order } });
      }
      const result = await dispatch({ action: body.action, payload: body.payload,
        requestId: body.requestId || '', scope: { userId: principal.userId, workspaceId: principal.workspaceId } }, principal);
      if (result?.ok && body.action === 'sync.snapshot') {
        const order = principal.memberships?.[0]?.todoColumnOrder || { version: 0, columns: [] };
        return json({ ...result, data: { ...result.data, todoColumns: principal.todoColumns || [],
          ...(body.payload.columnOrderProtocol === 1 ? { columnOrder: { userId: principal.userId, workspaceId: principal.workspaceId,
            version: order.version, ...(body.payload.knownOrderVersion === order.version ? {} : { columns: order.columns }) } } : {}) } });
      }
      if (result?.ok) return json(result);
      const code = result?.error?.code || 'SERVICE_UNAVAILABLE';
      const status = ['FORBIDDEN', 'WORKSPACE_MISMATCH'].includes(code) ? 403 : ['CONFLICT', 'RECORD_DELETED', 'REQUEST_ID_REUSED'].includes(code) ? 409 : code === 'NOT_FOUND' ? 404 : 400;
      // Never relay arbitrary provider messages, logs, stack traces, or tokens.
      return json({ ok: false, error: { code } }, status);
    } catch (error) {
      const allowed = ['FORBIDDEN', 'SESSION_INVALID', 'REQUEST_ORIGIN_REJECTED', 'REQUEST_TOKEN_REJECTED',
        'INVALID_REQUEST_URL', 'INVALID_PAYLOAD', 'INVALID_ACTION', 'REQUEST_ID_REQUIRED', 'RATE_LIMITED', 'VALIDATION', 'RECORD_DELETED',
        'ACCOUNT_DELETE_BLOCKED', 'VOICE_NOT_CONFIGURED', 'VOICE_PROVIDER_AUTH', 'VOICE_STORAGE_CONFIG',
        'VOICE_REJECTED', 'VOICE_SILENT', 'VOICE_TEMPORARY', 'VOICE_UPLOAD_INCOMPLETE'];
      return json({ error: allowed.includes(error.code) ? error.code : 'SERVICE_UNAVAILABLE' }, allowed.includes(error.code) ? error.status || 400 : 503);
    }
  };
}
