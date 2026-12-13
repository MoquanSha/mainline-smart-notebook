import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CLOUDBASE_ERRORS, parseExchange } from './cloudbase-auth.mjs';
import { createMobileWechatSession, mobileWechatErrors } from './mobile-wechat.mjs';

const COOKIE = '__Host-mainline-web';
const PENDING_MS = 10 * 60_000;
export const SESSION_MS = 180 * 24 * 60 * 60_000;
export const SESSION_RENEW_AFTER_MS = 24 * 60 * 60_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });
const same = (left, right) => {
  const a = Buffer.from(String(left || '')), b = Buffer.from(String(right || ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

function cookie(value, seconds) {
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

function cookieValue(request) {
  const values = (request.headers.get('cookie') || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${COOKIE}=`)).map(part => part.slice(COOKIE.length + 1));
  return values.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(values[0]) ? values[0] : '';
}

function json(value, status = 200, sessionCookie) {
  return new Response(JSON.stringify(value), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    ...(sessionCookie ? { 'Set-Cookie': sessionCookie } : {}),
  } });
}

function protect(key, value, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function unprotect(key, value, purpose) {
  try {
    const bytes = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    decipher.setAAD(Buffer.from(purpose));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  } catch { throw failure('SESSION_INVALID', 401); }
}

/**
 * HTTP authentication boundary for the website; not a standalone deployment.
 * The deployment adapter must supply a shared persistent store. Its create,
 * compareAndSet and takeRateLimit methods must be atomic across instances.
 * No production in-memory fallback is provided.
 */
/**
 * cloudbase (optional): { exchange, resolvePrincipal, accounts: { email, phone }, client: { env, region, email, phone } }.
 * Email/phone sign-in runs in the browser through the CloudBase Web SDK; the
 * resulting access token is exchanged here once for the site's own session.
 */
export function createSessionGateway({ origin, endpoint, encryptionKey, store, fetchImpl = fetch, now = Date.now, cloudbase = null, mobileWechat = null }) {
  const publicUrl = new URL(origin), cloudUrl = new URL(endpoint);
  if (publicUrl.protocol !== 'https:' || publicUrl.origin !== origin || cloudUrl.protocol !== 'https:' ||
      cloudUrl.username || cloudUrl.password || cloudUrl.search || cloudUrl.hash) throw new Error('HTTPS origins and a credential-free cloud endpoint are required');
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw new Error('A server-only 32-byte encryption key is required');
  for (const method of ['get', 'create', 'compareAndSet', 'delete', 'takeRateLimit']) {
    if (typeof store?.[method] !== 'function') throw new Error(`Persistent store method ${method} is required`);
  }
  const key = Buffer.from(encryptionKey);
  const mobileAuth = mobileWechat && createMobileWechatSession({provider:mobileWechat, store, now, pendingMs:PENDING_MS,
    invalidate, identity, issue:issuePhone, seal:(value,purpose)=>protect(key,value,purpose),
    open:(value,purpose)=>unprotect(key,value,purpose), cookie, json});
  if (cloudbase && (typeof cloudbase.exchange !== 'function' || typeof cloudbase.resolvePrincipal !== 'function' ||
      !/^[a-z0-9][a-z0-9-]{3,100}$/.test(cloudbase.client?.env || ''))) throw new Error('CloudBase exchange, principal resolver and client env are required');
  const credentials = { email: cloudbase?.accounts?.email || null, phone: cloudbase?.accounts?.phone || null, wechat: mobileWechat };
  const capabilities = { phone: Boolean(cloudbase?.client?.phone), email: Boolean(cloudbase?.client?.email), wechat: true,
    ...(mobileWechat ? { mobileWechat:true } : {}),
    ...(cloudbase ? { cloudbase: { env: cloudbase.client.env, region: cloudbase.client.region || 'ap-shanghai' } } : {}) };
  async function revoke(account) { await credentials[account.authMethod]?.revokeDevice(account); }
  async function renew(request, record, account) {
    if (record.expiresAt - now() > SESSION_MS - SESSION_RENEW_AFTER_MS) {
      return { expiresAt: record.expiresAt, sessionCookie: undefined };
    }
    const raw = cookieValue(request);
    if (!raw) return { expiresAt: record.expiresAt, sessionCookie: undefined };
    const nextExpiresAt = now() + SESSION_MS;
    if (account.deviceId?.startsWith('wx_mobile_')) {
      await mobileWechat?.renewDevice?.(account, nextExpiresAt);
    } else if (['phone', 'email'].includes(account.authMethod)) {
      await credentials[account.authMethod]?.renewDevice?.(account, nextExpiresAt);
    }
    const updated = await store.compareAndSet(record.id, record.version, { expiresAt: nextExpiresAt });
    if (!updated) return { expiresAt: record.expiresAt, sessionCookie: undefined };
    return { expiresAt: nextExpiresAt, sessionCookie: cookie(raw, Math.floor(SESSION_MS / 1000)) };
  }

  async function cloud(action, payload) {
    // Only fixed login operations are issued here. This is not an arbitrary
    // proxy, and the browser cannot choose an endpoint or device token.
    const response = await fetchImpl(cloudUrl.href, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ action, payload }),
    });
    if (!response.ok) throw failure('LOGIN_SERVICE_UNAVAILABLE', 502);
    const text = await response.text();
    if (Buffer.byteLength(text) > 1_000_000) throw failure('LOGIN_SERVICE_INVALID_RESPONSE', 502);
    let result;
    try { result = JSON.parse(text); } catch { throw failure('LOGIN_SERVICE_INVALID_RESPONSE', 502); }
    if (!result?.ok || !result.data) throw failure('LOGIN_SERVICE_UNAVAILABLE', 502);
    return result.data;
  }

  async function sessionFor(request) {
    const raw = cookieValue(request);
    if (!raw) return null;
    const record = await store.get(digest(raw));
    if (!record) return null;
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= now()) {
      await store.delete(record.id);
      return null;
    }
    return record;
  }

  function verifyWrite(request, record) {
    if (request.headers.get('origin') !== origin || request.headers.get('x-mainline-client') !== 'web' ||
        !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) throw failure('REQUEST_ORIGIN_REJECTED', 403);
    if (record && !same(request.headers.get('x-csrf-token'), record.csrf)) throw failure('REQUEST_TOKEN_REJECTED', 403);
  }

  async function invalidate(record) {
    if (!record) return;
    // Revoke our session first. An in-flight QR response cannot restore it
    // because its subsequent compare-and-set will fail.
    await store.delete(record.id);
    if (record.kind === 'authenticated') await revoke(identity(record));
    if (record.kind === 'pending') {
      const pending = unprotect(key, record.sealed, `${record.id}:pending`);
      await cloud('login.qr.cancel', pending).catch(() => {});
    }
  }

  function identity(record) {
    return unprotect(key, record.sealed, `${record.id}:authenticated`);
  }

  async function exchange(request, record, clientKey) {
    if (!clientKey || typeof clientKey !== 'string' || clientKey.length > 512) throw failure('NETWORK_IDENTITY_UNAVAILABLE', 503);
    if (!await store.takeRateLimit(digest(`cloudbase-exchange:${clientKey}`), now(), 20, PENDING_MS)) throw failure('LOGIN_RATE_LIMITED', 429);
    const body = parseExchange(await request.text());
    let bindTo = null;
    if (body.intent === 'bind') {
      if (record?.kind !== 'authenticated') throw failure('SESSION_INVALID', 401);
      bindTo = identity(record);
      await cloudbase.resolvePrincipal(bindTo);
    } else if (record?.kind !== 'cloudbase_pending') throw failure('LOGIN_SESSION_EXPIRED', 401);
    const account = await cloudbase.exchange({ accessToken: body.accessToken, intent: body.intent, bindTo });
    return issuePhone(account, record);
  }

  async function preparePhone(record, kind = 'phone') {
    if (record && [kind + '_pending', 'authenticated'].includes(record.kind)) return json({ status: record.kind === 'authenticated' ? 'authenticated' : 'anonymous', csrfToken: record.csrf, capabilities });
    await invalidate(record);
    const raw = random(), id = digest(raw), csrf = random(), expiresAt = now() + PENDING_MS;
    await store.create({ id, version: 1, kind: kind + '_pending', csrf, expiresAt,
      sealed: protect(key, {}, `${id}:${kind}_pending`) });
    return json({ status: 'anonymous', csrfToken: csrf, capabilities }, 200, cookie(raw, PENDING_MS / 1000));
  }

  async function issuePhone(account, previous) {
    const raw = random(), id = digest(raw), csrf = random(), expiresAt = now() + SESSION_MS;
    let created = false;
    try {
      // Logout or a competing login invalidates this CAS. The new credential
      // is revoked below rather than resurrecting a session after logout.
      if (previous.expiresAt <= now()) throw failure('SESSION_INVALID', 401);
      await store.create({ id, version: 1, kind: 'authenticated', csrf, expiresAt,
        sealed: protect(key, account, `${id}:authenticated`) });
      created = true;
      if (!await store.compareAndSet(previous.id, previous.version, { kind: 'consumed' })) throw failure('SESSION_INVALID', 401);
    } catch (error) {
      if (created) await store.delete(id);
      await revoke(account);
      throw error;
    }
    if (previous.kind === 'authenticated') await revoke(identity(previous));
    await store.delete(previous.id);
    return json({ status: 'authenticated', userId: account.userId, workspaceId: account.workspaceId, authMethod: account.authMethod, maskedPhone: account.maskedPhone, maskedEmail: account.maskedEmail,
      csrfToken: csrf, expiresAt: new Date(expiresAt).toISOString(), capabilities }, 200, cookie(raw, SESSION_MS / 1000));
  }

  async function start(request, record, clientKey) {
    // clientKey comes from the hosting adapter's trusted network metadata,
    // never from a browser-supplied user ID or X-Forwarded-For header here.
    if (!clientKey || typeof clientKey !== 'string' || clientKey.length > 512) throw failure('NETWORK_IDENTITY_UNAVAILABLE', 503);
    if (!await store.takeRateLimit(digest(`qr-start:${clientKey}`), now(), 6, PENDING_MS)) throw failure('LOGIN_RATE_LIMITED', 429);
    if (store.cleanupExpired) await store.cleanupExpired(now());
    await invalidate(record);
    const raw = random(), id = digest(raw), csrf = random();
    const result = await cloud('login.qr.create', { deviceName: '主线笔记网页版' });
    if (!result.sessionId || !result.pollToken || !['mini_program_scanner', 'open_platform'].includes(result.loginMode)) throw failure('LOGIN_SERVICE_INVALID_RESPONSE', 502);
    const expiry = Date.parse(result.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now()) throw failure('LOGIN_CODE_EXPIRED', 410);
    let qrUrl;
    try { qrUrl = new URL(result.loginUrl); } catch { throw failure('LOGIN_SERVICE_INVALID_RESPONSE', 502); }
    if (qrUrl.protocol !== 'https:' || qrUrl.username || qrUrl.password) throw failure('LOGIN_SERVICE_INVALID_RESPONSE', 502);
    const expiresAt = Math.min(expiry, now() + PENDING_MS);
    await store.create({ id, version: 1, kind: 'pending', csrf, expiresAt, attempts: 0, nextPollAt: now() + 3000,
      sealed: protect(key, { sessionId: result.sessionId, pollToken: result.pollToken }, `${id}:pending`) });
    return json({ status: 'waiting', csrfToken: csrf, loginMode: result.loginMode, loginUrl: qrUrl.href,
      qrDataUrl: typeof result.qrDataUrl === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(result.qrDataUrl) ? result.qrDataUrl : '',
      expiresAt: new Date(expiresAt).toISOString(), retryAfterMs: 3000 }, 200, cookie(raw, Math.floor((expiresAt - now()) / 1000)));
  }

  async function poll(record) {
    if (!record || record.kind !== 'pending') throw failure('LOGIN_SESSION_EXPIRED', 401);
    if (record.nextPollAt > now()) return json({ status: 'waiting', retryAfterMs: record.nextPollAt - now() });
    const attempts = Number(record.attempts || 0) + 1;
    const delay = Math.min(10_000, 3000 + attempts * 1000);
    // Reserve the poll before calling upstream. The lease exceeds the request
    // timeout, so two web instances cannot consume the same authorization.
    const claimed = await store.compareAndSet(record.id, record.version, { attempts, nextPollAt: now() + 20_000 });
    if (!claimed) return json({ status: 'waiting', retryAfterMs: 3000 });
    let result;
    try { result = await cloud('login.qr.poll', unprotect(key, claimed.sealed, `${record.id}:pending`)); }
    catch (error) {
      await store.compareAndSet(record.id, claimed.version, { nextPollAt: now() + delay });
      throw error;
    }
    if (record.expiresAt <= now()) {
      await store.delete(record.id);
      throw failure('LOGIN_SESSION_EXPIRED', 401);
    }
    if (result.status === 'waiting') {
      const updated = await store.compareAndSet(record.id, claimed.version, { nextPollAt: now() + delay });
      if (!updated) throw failure('LOGIN_SESSION_EXPIRED', 401);
      return json({ status: 'waiting', retryAfterMs: delay });
    }
    if (result.status !== 'authorized') {
      await store.delete(record.id);
      return json({ status: 'expired' }, 410, cookie('', 0));
    }
    if (['token', 'userId', 'workspaceId', 'deviceId'].some(field => typeof result[field] !== 'string' || !result[field] || result[field].length > 512)) {
      await store.delete(record.id);
      throw failure('LOGIN_IDENTITY_INCOMPLETE', 502);
    }
    const raw = random(), id = digest(raw), csrf = random(), expiresAt = now() + SESSION_MS;
    const account = { token: result.token, userId: result.userId, workspaceId: result.workspaceId, deviceId: result.deviceId };
    await store.create({ id, version: 1, kind: 'authenticated', csrf, expiresAt,
      sealed: protect(key, account, `${id}:authenticated`) });
    const consumed = await store.compareAndSet(record.id, claimed.version, { kind: 'consumed', nextPollAt: expiresAt });
    if (!consumed) {
      await store.delete(id);
      throw failure('LOGIN_SESSION_EXPIRED', 401);
    }
    await store.delete(record.id);
    return json({ status: 'authenticated', userId: account.userId, workspaceId: account.workspaceId,
      authMethod: 'wechat', capabilities, csrfToken: csrf, expiresAt: new Date(expiresAt).toISOString() }, 200, cookie(raw, SESSION_MS / 1000));
  }

  async function handle(request, { clientKey } = {}) {
    try {
      const url = new URL(request.url);
      if (url.origin !== origin || url.search || url.hash) throw failure('INVALID_REQUEST_URL', 400);
      const cloudbaseRoute = ['/api/auth/cloudbase/start', '/api/auth/cloudbase/exchange'].includes(url.pathname);
      const mobileRoute = ['/api/auth/wechat/mobile/start','/api/auth/wechat/mobile/finish'].includes(url.pathname);
      if (!['/api/auth/session', '/api/auth/qr', '/api/auth/qr/poll', '/api/auth/logout'].includes(url.pathname) && !(cloudbase && cloudbaseRoute) && !mobileRoute) return json({ error: 'NOT_FOUND' }, 404);
      if ((url.pathname === '/api/auth/session' && request.method !== 'GET') ||
          (url.pathname !== '/api/auth/session' && request.method !== 'POST')) return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      // Reject cross-site writes before database reads, too.
      if (request.method === 'POST') verifyWrite(request, null);
      if (mobileRoute && !mobileWechat) return json({error:'WX_MOBILE_NOT_CONFIGURED'},503);
      const record = await sessionFor(request);
      if (request.method === 'POST') verifyWrite(request, record);
      if (mobileRoute) return await mobileAuth(request,record,clientKey,url.pathname.endsWith('/start'));
      if (url.pathname === '/api/auth/session') {
        if (!record || record.kind !== 'authenticated') return json({ status: 'anonymous', capabilities, ...(['pending', 'cloudbase_pending','mobile_wechat_pending','mobile_wechat_exchanging'].includes(record?.kind) ? { csrfToken: record.csrf } : {}) });
        const account = identity(record);
        if (account.deviceId?.startsWith('wx_mobile_')) {
          if (!mobileWechat) throw failure('SESSION_INVALID',401);
          await mobileWechat.resolvePrincipal(account);
        }
        if (['phone', 'email'].includes(account.authMethod)) {
          if (!credentials[account.authMethod]) throw failure('SESSION_INVALID', 401);
          await cloudbase.resolvePrincipal(account);
        }
        const renewed = await renew(request, record, account);
        return json({ status: 'authenticated', userId: account.userId, workspaceId: account.workspaceId,
          authMethod: account.authMethod || 'wechat', maskedPhone: account.maskedPhone || '', maskedEmail: account.maskedEmail || '', capabilities,
          ...(account.mobileAttempt ? {mobileAttempt:account.mobileAttempt} : {}),
          csrfToken: record.csrf, expiresAt: new Date(renewed.expiresAt).toISOString() }, 200, renewed.sessionCookie);
      }
      if (url.pathname === '/api/auth/cloudbase/start') return await preparePhone(record, 'cloudbase');
      if (url.pathname === '/api/auth/cloudbase/exchange') return await exchange(request, record, clientKey);
      if (url.pathname === '/api/auth/qr') return await start(request, record, clientKey);
      if (url.pathname === '/api/auth/qr/poll') return await poll(record);
      await invalidate(record);
      return json({ status: 'anonymous' }, 200, cookie('', 0));
    } catch (error) {
      const code = error?.code;
      // Upstream exception messages can include credentials or response bodies.
      const known = ['SESSION_INVALID', 'LOGIN_SERVICE_UNAVAILABLE', 'LOGIN_SERVICE_INVALID_RESPONSE',
        'REQUEST_ORIGIN_REJECTED', 'REQUEST_TOKEN_REJECTED', 'NETWORK_IDENTITY_UNAVAILABLE', 'LOGIN_RATE_LIMITED',
        'LOGIN_CODE_EXPIRED', 'LOGIN_SESSION_EXPIRED', 'LOGIN_IDENTITY_INCOMPLETE', 'INVALID_REQUEST_URL'];
      const safe = known.includes(code) || mobileWechatErrors.has(code) || (cloudbase && CLOUDBASE_ERRORS.has(code));
      return json({ error: safe ? code : 'SERVICE_UNAVAILABLE' }, safe ? error.status : 503);
    }
  }

  // Server-side business adapters can obtain the established identity. Never
  // serialize this result into an HTTP response or expose a generic RPC proxy.
  async function authenticate(request, { write = false } = {}) {
    if (new URL(request.url).origin !== origin) throw failure('INVALID_REQUEST_URL', 400);
    const record = await sessionFor(request);
    if (!record || record.kind !== 'authenticated') throw failure('SESSION_INVALID', 401);
    if (write) verifyWrite(request, record);
    const account = identity(record);
    if (account.deviceId?.startsWith('wx_mobile_') && !mobileWechat) throw failure('SESSION_INVALID', 401);
    return account;
  }

  // Ends the browser session after its account was deleted. The device
  // credential is already gone, so only the session record and cookie remain.
  async function end(request) {
    const record = await sessionFor(request);
    if (record) await store.delete(record.id);
    return cookie('', 0);
  }

  return { handle, authenticate, end };
}
