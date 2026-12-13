import { createHash, randomBytes } from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const isId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const row = result => {
  if (result?.code) throw fail('SERVICE_UNAVAILABLE', 503);
  return Array.isArray(result?.data) ? result.data[0] : result?.data;
};
const put = async (ref, data) => {
  const { _id, ...body } = data;
  if ((await ref.set(body))?.code) throw fail('SERVICE_UNAVAILABLE', 503);
};
const conflict = () => fail('WX_MOBILE_BIND_CONFLICT', 409);
const providers = new Set(['wechat_mini', 'wechat_open', 'wechat_union', 'wechat_mobile']);
const DEVICE_AUTH_TTL_MS = 180 * 24 * 60 * 60_000;

export function createMobileWechat({ appId, appSecret, db, sessionsCollection, resolvePrincipal, fetchImpl = fetch, now = Date.now }) {
  const disallowedMiniAppId = process.env.MAINLINE_MINI_APP_ID || 'wx0000000000000000';
  if (typeof appId !== 'string' || !/^wx[a-f0-9]{16}$/.test(appId) || typeof appSecret !== 'string' || !appSecret.trim() || appId === disallowedMiniAppId || appId === 'wx0000000000000000') return null;
  async function wechat(path, params) {
    // Only WeChat receives these credentials. Provider URLs, tokens and raw
    // error messages must never reach the APK or the application logs.
    const url = new URL(path, 'https://api.weixin.qq.com');
    url.search = new URLSearchParams(params).toString();
    let response, data;
    try {
      response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      data = await response.json();
    } catch { throw fail('WX_MOBILE_PROVIDER_UNAVAILABLE', 503); }
    if (!response.ok || !data || data.errcode) throw fail('WX_MOBILE_EXCHANGE_FAILED', 401);
    return data;
  }
  async function exchange(code) {
    const grant = await wechat('/sns/oauth2/access_token', { appid: appId, secret: appSecret, code, grant_type: 'authorization_code' });
    if (!isId(grant.openid) || !grant.access_token) throw fail('WX_MOBILE_EXCHANGE_FAILED', 401);
    let unionId = grant.unionid;
    if (!unionId && String(grant.scope || '').split(',').includes('snsapi_userinfo')) {
      const profile = await wechat('/sns/userinfo', { access_token: grant.access_token, openid: grant.openid });
      if (profile.openid !== grant.openid) throw fail('WX_MOBILE_EXCHANGE_FAILED', 401);
      unionId = profile.unionid;
    }
    if (unionId && !isId(unionId)) throw fail('WX_MOBILE_EXCHANGE_FAILED', 401);
    return { openId: grant.openid, unionId: unionId || '' };
  }

  async function identityCandidates(where) {
    const result = await db.collection('identities').where({ ...where, deletedAt: '' }).limit(12).get();
    if (result?.code || !Array.isArray(result?.data)) throw fail('SERVICE_UNAVAILABLE', 503);
    if (result.data.length >= 12) throw conflict();
    return result.data.filter(i => providers.has(i.provider)).map(i => i._id || i.id);
  }
  async function establish({ openId, unionId }, { bindTo, guard }) {
    const aliasId = 'identity_wechat_mobile_' + hash(appId + ':' + openId).slice(0, 40);
    const ids = new Set(unionId ? await identityCandidates({ unionId }) : []);
    if (bindTo && unionId) {
      for (const id of await identityCandidates({ userId: bindTo.userId, provider: 'wechat_mini' })) ids.add(id);
    }
    const token = randomBytes(32).toString('base64url'), deviceId = 'wx_mobile_' + randomBytes(16).toString('hex');
    return db.runTransaction(async tx => {
      // Recheck the initiating session in the same transaction as the link.
      // A concurrent logout or account switch must win over a stale callback.
      const session = row(await tx.collection(sessionsCollection).doc(guard.id).get());
      if (!session || session.kind !== guard.kind || session.version !== guard.version ||
          !Number.isFinite(session.expiresAt) || session.expiresAt <= now()) throw fail('SESSION_INVALID', 401);
      const identities = tx.collection('identities');
      const aliasRef = identities.doc(aliasId);
      const alias = row(await aliasRef.get());
      if (alias && (alias.provider !== 'wechat_mobile' || alias.appId !== appId || alias.providerUserId !== openId || alias.status !== 'active' || alias.deletedAt ||
          (alias.unionId && unionId && alias.unionId !== unionId))) throw conflict();
      let target = bindTo || (alias && { userId: alias.userId, workspaceId: alias.activeWorkspaceId });
      if (alias && (target.userId !== alias.userId || target.workspaceId !== alias.activeWorkspaceId)) throw conflict();
      for (const id of ids) {
        if (id === aliasId) continue;
        const match = row(await identities.doc(id).get());
        if (!match || match.deletedAt || (match.status && match.status !== 'active') || !providers.has(match.provider)) continue;
        if (bindTo && match.provider === 'wechat_mini' && match.userId === bindTo.userId && match.unionId && match.unionId !== unionId) throw conflict();
        if (!unionId || match.unionId !== unionId) continue;
        if (!match.userId || !match.activeWorkspaceId || (target && target.userId !== match.userId)) throw conflict();
        if (!target) target = { userId: match.userId, workspaceId: match.activeWorkspaceId };
        else if (!alias && !bindTo && target.workspaceId !== match.activeWorkspaceId) throw conflict();
      }
      if (!target) throw fail('WX_MOBILE_LINK_REQUIRED', 409);
      const {userId, workspaceId} = target;
      const ownerRef = identities.doc('mobile_owner_' + hash(appId + ':' + userId).slice(0, 40));
      const owner = row(await ownerRef.get());
      if (owner && (owner.aliasId !== aliasId || owner.userId !== userId)) throw conflict();
      const memberId = 'membership_' + hash(workspaceId + ':' + userId).slice(0, 40);
      const [user, space, member] = await Promise.all([['users',userId],['workspaces',workspaceId],['memberships',memberId]]
        .map(([table,id]) => tx.collection(table).doc(id).get().then(row)));
      if (!user || user.deletedAt || user.status !== 'active' || !space || space.deletedAt || space.status !== 'active' ||
          !member || member.deletedAt || member.status !== 'active' || member.userId !== userId || member.workspaceId !== workspaceId ||
          !['owner','admin','member'].includes(member.role)) throw fail('FORBIDDEN',403);
      const at = new Date(now()).toISOString();
      if (!alias || (!alias.unionId && unionId)) await put(aliasRef, { ...alias, id:aliasId, appId, provider:'wechat_mobile', providerUserId:openId,
        unionId:unionId || alias?.unionId || '', userId, activeWorkspaceId:alias?.activeWorkspaceId || workspaceId, status:'active',
        authEpoch:1, deletedAt:'', createdAt:alias?.createdAt || at, updatedAt:at });
      if (!owner) await put(ownerRef, {aliasId, userId, createdAt:at});
      if (bindTo) return { status:'bound', userId, workspaceId };
      await put(tx.collection('devices').doc(deviceId), { id:deviceId, userId, workspaceId, pairedByUserId:userId, ownerOpenId:workspaceId,
        deviceName:'主线笔记安卓微信登录', deviceTokenHash:hash(token), status:'paired', authAccountId:aliasId, authEpoch:1,
        authExpiresAt:now()+DEVICE_AUTH_TTL_MS, createdAt:at, updatedAt:at, deletedAt:'', source:'wechat_mobile', version:1 });
      return { token, deviceId, userId, workspaceId, authMethod:'wechat' };
    });
  }
  async function renewDevice(account, nextExpiresAt) {
    if (!account?.deviceId?.startsWith('wx_mobile_') || !Number.isFinite(nextExpiresAt)) return;
    await db.runTransaction(async tx => {
      const ref=tx.collection('devices').doc(account.deviceId), device=row(await ref.get());
      if (device && device.status==='paired' && !device.deletedAt && device.userId===account.userId &&
          device.deviceTokenHash===hash(account.token) && Number(device.authExpiresAt||0)<nextExpiresAt) {
        await put(ref,{...device, authExpiresAt:nextExpiresAt, updatedAt:new Date(now()).toISOString()});
      }
    });
  }
  async function revokeDevice(account) {
    if (!account?.deviceId?.startsWith('wx_mobile_')) return;
    await db.runTransaction(async tx => {
      const ref=tx.collection('devices').doc(account.deviceId), device=row(await ref.get());
      if (device && device.userId===account.userId && device.deviceTokenHash===hash(account.token)) {
        await put(ref,{...device, status:'revoked', deviceTokenHash:'', updatedAt:new Date(now()).toISOString()});
      }
    });
  }
  return { appId, exchange, establish, renewDevice, revokeDevice, resolvePrincipal };
}

export const mobileWechatErrors = new Set([
  'WX_MOBILE_INVALID', 'WX_MOBILE_ALREADY_SIGNED_IN', 'WX_MOBILE_STATE_INVALID', 'WX_MOBILE_LINK_REQUIRED',
  'WX_MOBILE_BIND_CONFLICT', 'WX_MOBILE_PROVIDER_UNAVAILABLE', 'WX_MOBILE_EXCHANGE_FAILED', 'FORBIDDEN'
]);

// Both generations of the 1.1.61 email service use these session primitives.
// Issue a normal notebook session so each client keeps its existing login cookie.
export function createMobileWechatSession({provider, store, now, pendingMs, invalidate, identity, issue, seal, open, cookie, json}) {
  let nextMobileCleanup = 0;
  return async function mobileAuth(request, record, clientKey, starting) {
    const text = await request.text();
    let body;
    try { if (text.length <= 1024) body = JSON.parse(text); } catch {}
    if (!body || !['bind','login'].includes(body.intent) ||
        Object.keys(body).some(field => !(starting ? ['intent'] : ['intent','code','state']).includes(field)) ||
        (!starting && (typeof body.state !== 'string' || typeof body.code !== 'string' ||
          !/^[a-f0-9]{48}$/.test(body.state) || !/^[\w-]{1,256}$/.test(body.code)))) throw fail('WX_MOBILE_INVALID');
    const binding = body.intent === 'bind';
    if (binding && record?.kind !== 'authenticated') throw fail('SESSION_INVALID', 401);
    if (!binding && record?.kind === 'authenticated') throw fail('WX_MOBILE_ALREADY_SIGNED_IN', 409);
    if (starting) {
      if (!clientKey || typeof clientKey !== 'string' || clientKey.length>512) throw fail('NETWORK_IDENTITY_UNAVAILABLE',503);
      if (!await store.takeRateLimit(hash('mobile-wechat:'+clientKey), now(), 12, pendingMs)) throw fail('LOGIN_RATE_LIMITED',429);
      if (store.cleanupExpired && now() >= nextMobileCleanup) {
        nextMobileCleanup = now() + 60 * 60_000;
        await store.cleanupExpired(now());
      }
      if (binding) await provider.resolvePrincipal(identity(record));
      else await invalidate(record);
      const state = randomBytes(24).toString('hex'), raw = binding ? null : randomBytes(32).toString('base64url');
      const id = binding ? hash('mobile-bind:'+state) : hash(raw);
      const kind = binding ? 'mobile_wechat_bind' : 'mobile_wechat_pending';
      const csrf = binding ? record.csrf : randomBytes(32).toString('base64url'), expiresAt = Math.min(now()+pendingMs, binding ? record.expiresAt : Infinity);
      await store.create({ id, version:1, kind, csrf, expiresAt,
        sealed:seal({ state:hash(state), parent:binding ? record.id : id }, id+':'+kind) });
      return json({ appId:provider.appId, state, expiresAt:new Date(expiresAt).toISOString(), csrfToken:csrf },
        200, binding ? undefined : cookie(raw,pendingMs/1000));
    }
    const pending = binding ? await store.get(hash('mobile-bind:'+body.state)) : record;
    const kind = binding ? 'mobile_wechat_bind' : 'mobile_wechat_pending';
    const boundReceipt = binding && pending?.kind==='mobile_wechat_bound';
    if (!pending || (!boundReceipt && pending.kind!==kind) || pending.expiresAt<=now()) throw fail('LOGIN_SESSION_EXPIRED',401);
    const proof = open(pending.sealed,pending.id+':'+kind);
    if (proof.parent!==record.id || proof.state!==hash(body.state)) throw fail('WX_MOBILE_STATE_INVALID',403);
    if (boundReceipt) {
      const account=identity(record);
      await provider.resolvePrincipal(account);
      return json({status:'bound',userId:account.userId,workspaceId:account.workspaceId,csrfToken:record.csrf});
    }
    const claim = await store.compareAndSet(pending.id,pending.version,{kind:'mobile_wechat_exchanging'});
    if (!claim) throw fail('LOGIN_SESSION_EXPIRED',401);
    try {
      const bindTo = binding ? identity(record) : null;
      if (binding) await provider.resolvePrincipal(bindTo);
      const verified = await provider.exchange(body.code);
      if (pending.expiresAt<=now()) throw fail('LOGIN_SESSION_EXPIRED',401);
      const account = await provider.establish(verified,{ bindTo, guard:binding ? record : claim });
      if (!binding) return await issue({...account,mobileAttempt:hash(body.state)},claim);
      if (!await store.compareAndSet(claim.id,claim.version,{kind:'mobile_wechat_bound'})) throw fail('LOGIN_SESSION_EXPIRED',401);
      return json({status:'bound',userId:account.userId,workspaceId:account.workspaceId,csrfToken:record.csrf});
    } catch (error) {
      await store.delete(claim.id);
      throw error;
    }
  };
}
