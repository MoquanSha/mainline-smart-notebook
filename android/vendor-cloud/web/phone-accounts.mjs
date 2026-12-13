import { createHash, createHmac, randomBytes } from 'node:crypto';
import { authError, normalizePhone } from './cloudbase-auth.mjs';
import webConfigModule from './web-config.cjs';
export const PHONE_ACCOUNTS = webConfigModule.webConfig(process.env).phoneAccountsCollection;
const hash = value => createHash('sha256').update(value).digest('hex');
const checked = result => {
  if (result?.code) throw authError('PHONE_SERVICE_UNAVAILABLE', 503);
  return result;
};
const row = result => { const data = checked(result)?.data; return Array.isArray(data) ? data[0] : data; };
const clean = value => { const { _id, ...data } = value; return data; };
const DEVICE_AUTH_TTL_MS = 180 * 24 * 60 * 60_000;

// This module receives identities verified by phone-provider on the server.
// It never accepts a request's userId/workspaceId as a verified principal.
export function createPhoneAccounts({ db, environment, lookupKey, now = Date.now }) {
  if (typeof db?.runTransaction !== 'function' || !Buffer.isBuffer(lookupKey) || lookupKey.length !== 32 || !environment) throw new Error('Transactional database and private lookup key required');
  const identityId = subject => 'identity_' + hash(`${environment}:cloudbase-phone:${subject}`);
  const phoneId = phone => 'phone_' + createHmac('sha256', lookupKey).update(normalizePhone(phone)).digest('hex');
  const memberId = (space, user) => 'membership_' + hash(`${space}:${user}`).slice(0, 40);
  async function validTarget(tx, userId, workspaceId) {
    const [user, workspace, member] = await Promise.all([
      tx.collection('users').doc(userId).get().then(row), tx.collection('workspaces').doc(workspaceId).get().then(row),
      tx.collection('memberships').doc(memberId(workspaceId, userId)).get().then(row),
    ]);
    if (!user || user.status !== 'active' || user.deletedAt || !workspace || workspace.status !== 'active' || workspace.deletedAt ||
        !member || member.userId !== userId || member.workspaceId !== workspaceId || member.status !== 'active' || member.deletedAt ||
        !['owner', 'admin', 'member'].includes(member.role)) throw authError('FORBIDDEN', 403);
  }
  return {
    async establish(verified, { register = false, bindTo = null, resetSessions = false } = {}) {
      if (typeof verified?.subject !== 'string' || !verified.subject || verified.subject.length > 256) throw authError('PHONE_IDENTITY_INVALID', 401);
      const phone = normalizePhone(verified.phone), id = identityId(verified.subject), claimId = phoneId(phone);
      const token = randomBytes(32).toString('base64url'), deviceId = 'phone_web_' + randomBytes(16).toString('hex');
      const newUserId = 'user_' + randomBytes(16).toString('hex'), newWorkspaceId = 'workspace_' + randomBytes(16).toString('hex');
      const at = new Date(now()).toISOString();
      return db.runTransaction(async tx => {
        const identities = tx.collection(PHONE_ACCOUNTS);
        let existing = row(await identities.doc(id).get());
        const claim = row(await identities.doc(claimId).get());
        if ((existing && (existing.status !== 'active' || existing.phoneClaimId !== claimId)) ||
            (claim && claim.identityId !== id)) throw authError('PHONE_BINDING_CONFLICT', 409);
        if (bindTo) {
          if (!bindTo.userId || !bindTo.workspaceId) throw authError('SESSION_INVALID', 401);
          await validTarget(tx, bindTo.userId, bindTo.workspaceId);
          if (existing && existing.userId !== bindTo.userId) throw authError('PHONE_BINDING_CONFLICT', 409);
        }
        if (!existing) {
          if (!bindTo && !register) throw authError('ACCOUNT_NOT_REGISTERED');
          const userId = bindTo?.userId || newUserId, workspaceId = bindTo?.workspaceId || newWorkspaceId;
          if (!bindTo) {
            const meta = { createdAt: at, updatedAt: at, deletedAt: '', version: 1, source: 'phone', sourceIds: [] };
            checked(await tx.collection('users').doc(userId).set({ id: userId, displayName: '手机用户', status: 'active', ...meta }));
            checked(await tx.collection('workspaces').doc(workspaceId).set({ id: workspaceId, name: '个人空间', status: 'active', plan: 'beta', accessOpenIds: [], createdByUserId: userId, ...meta }));
            const membership = memberId(workspaceId, userId);
            checked(await tx.collection('memberships').doc(membership).set({ id: membership, userId, workspaceId, role: 'owner', status: 'active', joinedAt: at, ...meta }));
          }
          existing = { id, provider: 'cloudbase_phone', subject: verified.subject, environment, userId, workspaceId,
            phoneClaimId: claimId, maskedPhone: phone.slice(4, 7) + '****' + phone.slice(-4), status: 'active', authEpoch: 1, createdAt: at, updatedAt: at };
          checked(await identities.doc(id).set(existing));
          checked(await identities.doc(claimId).set({ id: claimId, identityId: id, userId, createdAt: at }));
        } else {
          await validTarget(tx, existing.userId, existing.workspaceId);
          if (resetSessions) {
            existing = { ...clean(existing), authEpoch: Number(existing.authEpoch || 1) + 1, updatedAt: at };
            checked(await identities.doc(id).set(existing));
          }
        }
        const workspaceId = bindTo?.workspaceId || existing.workspaceId;
        // A device credential is retained server-side. Native clients must use
        // the session gateway too, so old desktopSync cannot bypass revocation.
        checked(await tx.collection('devices').doc(deviceId).set({ id: deviceId, userId: existing.userId, pairedByUserId: existing.userId,
          workspaceId, ownerOpenId: workspaceId, deviceName: '主线笔记手机号测试会话', deviceTokenHash: hash(token),
          status: 'paired', authAccountId: id, authEpoch: existing.authEpoch, authExpiresAt: now() + DEVICE_AUTH_TTL_MS,
          createdAt: at, updatedAt: at, deletedAt: '', source: 'phone', sourceIds: [], version: 1 }));
        return { token, deviceId, userId: existing.userId, workspaceId, authMethod: 'phone', authAccountId: id, maskedPhone: existing.maskedPhone };
      });
    },
    async renewDevice(account, nextExpiresAt) {
      if (!account?.deviceId?.startsWith('phone_web_') || !Number.isFinite(nextExpiresAt)) return;
      await db.runTransaction(async tx => {
        const ref = tx.collection('devices').doc(account.deviceId), device = row(await ref.get());
        if (device && device.status === 'paired' && !device.deletedAt && device.userId === account.userId &&
            device.deviceTokenHash === hash(account.token) && Number(device.authExpiresAt || 0) < nextExpiresAt) {
          checked(await ref.set({ ...clean(device), authExpiresAt: nextExpiresAt, updatedAt: new Date(now()).toISOString() }));
        }
      });
    },
    async revokeDevice(account) {
      if (!account?.deviceId?.startsWith('phone_web_')) return;
      await db.runTransaction(async tx => {
        const ref = tx.collection('devices').doc(account.deviceId), device = row(await ref.get());
        if (device && device.userId === account.userId && device.deviceTokenHash === hash(account.token)) {
          checked(await ref.set({ ...clean(device), status: 'revoked', deviceTokenHash: '', updatedAt: new Date(now()).toISOString() }));
        }
      });
    },
  };
}
