import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSessionGateway, SESSION_MS, SESSION_RENEW_AFTER_MS } from './vendor-cloud/web/session-gateway.mjs';
import { createCloudBaseSessionStore } from './vendor-cloud/web/cloudbase-session-store.mjs';
import { createMobileWechat } from './vendor-cloud/web/mobile-wechat.mjs';
import { createPrincipalResolver } from './vendor-cloud/web/business-gateway.mjs';

function createMemoryCloudBaseDb() {
  const tables = new Map();
  const tableOf = name => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const api = {
    command: {
      lt: bound => ({ $lt: bound }),
    },
    collection(name) {
      const col = tableOf(name);
      return {
        doc(id) {
          return {
            async get() {
              const v = col.get(id);
              return { data: v ? [{ ...v, _id: id }] : [] };
            },
            async set(data) {
              col.set(id, { ...data });
              return {};
            },
            async update(patch) {
              const cur = col.get(id) || {};
              col.set(id, { ...cur, ...patch });
              return {};
            },
            async remove() {
              col.delete(id);
              return {};
            },
          };
        },
        where(query) {
          return {
            limit(n) {
              return {
                async get() {
                  const rows = [];
                  for (const [id, doc] of col.entries()) {
                    let ok = true;
                    for (const [k, cond] of Object.entries(query)) {
                      if (cond && typeof cond === 'object' && '$lt' in cond) {
                        if (!(new Date(doc[k]).getTime() < new Date(cond.$lt).getTime())) ok = false;
                      } else if (doc[k] !== cond) {
                        ok = false;
                      }
                    }
                    if (ok) {
                      rows.push({ ...doc, _id: id });
                      if (rows.length >= n) break;
                    }
                  }
                  return { data: rows };
                },
              };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn(api);
    },
    dump(name) {
      return [...tableOf(name).values()];
    },
  };
  return api;
}

function extractCookiePair(setCookieHeader) {
  assert.ok(setCookieHeader, 'expected Set-Cookie header');
  const [pair] = setCookieHeader.split(';');
  return pair.trim();
}

test('mobile WeChat login lasts 180 days, survives overnight (>8h), slides forward after 24h, and revokes cleanly on logout', async () => {
  assert.equal(SESSION_MS, 180 * 24 * 60 * 60_000);
  assert.equal(SESSION_RENEW_AFTER_MS, 24 * 60 * 60_000);

  let clock = Date.parse('2026-12-08T14:00:00.000Z');
  const now = () => clock;
  const origin = 'https://mainline.example.com';
  const endpoint = 'https://cloud.example.com/sync';
  const db = createMemoryCloudBaseDb();
  const store = createCloudBaseSessionStore(db, { sessions: 'web_test_sessions', limits: 'web_test_limits' });
  const resolvePrincipal = createPrincipalResolver(db, { now });

  // Seed user, workspace, membership, and linked WeChat identity
  const userId = 'user_1', workspaceId = 'space_1', unionId = 'union_abc';
  await db.collection('users').doc(userId).set({ id: userId, status: 'active', deletedAt: '' });
  await db.collection('workspaces').doc(workspaceId).set({ id: workspaceId, status: 'active', deletedAt: '' });
  const { createHash } = await import('node:crypto');
  const memberId = 'membership_' + createHash('sha256').update(`${workspaceId}:${userId}`).digest('hex').slice(0, 40);
  await db.collection('memberships').doc(memberId).set({ id: memberId, userId, workspaceId, role: 'owner', status: 'active', deletedAt: '' });
  await db.collection('identities').doc('id_mini_1').set({
    id: 'id_mini_1', provider: 'wechat_mini', unionId, userId, activeWorkspaceId: workspaceId, status: 'active', deletedAt: '',
  });

  const mobileWechat = createMobileWechat({
    appId: 'wx1234567890abcdef',
    appSecret: 'secret-for-test',
    db,
    sessionsCollection: 'web_test_sessions',
    resolvePrincipal,
    now,
    fetchImpl: async url => {
      if (String(url).includes('/sns/oauth2/access_token')) {
        return Response.json({ openid: 'open_mobile_1', access_token: 'wx_at_1', unionid: unionId, scope: 'snsapi_userinfo' });
      }
      throw new Error('unexpected fetch ' + url);
    },
  });

  const gateway = createSessionGateway({
    origin,
    endpoint,
    encryptionKey: randomBytes(32),
    store,
    now,
    mobileWechat,
  });

  // 1. Start mobile WeChat login
  const startRes = await gateway.handle(new Request(origin + '/api/auth/wechat/mobile/start', {
    method: 'POST',
    headers: { origin, 'x-mainline-client': 'web', 'content-type': 'application/json' },
    body: JSON.stringify({ intent: 'login' }),
  }), { clientKey: '1.2.3.4' });
  assert.equal(startRes.status, 200);
  const pendingCookie = extractCookiePair(startRes.headers.get('set-cookie'));
  const startBody = await startRes.json();

  // 2. Finish mobile WeChat login -> 180-day session & 180-day device credential
  const finishRes = await gateway.handle(new Request(origin + '/api/auth/wechat/mobile/finish', {
    method: 'POST',
    headers: {
      origin,
      'x-mainline-client': 'web',
      'content-type': 'application/json',
      cookie: pendingCookie,
      'x-csrf-token': startBody.csrfToken,
    },
    body: JSON.stringify({ intent: 'login', state: startBody.state, code: 'wx_code_123' }),
  }), { clientKey: '1.2.3.4' });
  assert.equal(finishRes.status, 200);
  const finishSetCookie = finishRes.headers.get('set-cookie');
  assert.match(finishSetCookie, /Max-Age=15552000\b/);
  const authCookie = extractCookiePair(finishSetCookie);
  const finishBody = await finishRes.json();
  assert.equal(finishBody.status, 'authenticated');
  assert.equal(Date.parse(finishBody.expiresAt), clock + SESSION_MS);

  const [deviceBefore] = db.dump('devices');
  assert.equal(deviceBefore.authExpiresAt, clock + SESSION_MS);

  // 3. Advance 11 hours overnight (previously failed after 8h!) -> still authenticated, no redundant DB write yet (<24h)
  clock += 11 * 60 * 60_000;
  const morningRes = await gateway.handle(new Request(origin + '/api/auth/session', {
    method: 'GET',
    headers: { cookie: authCookie },
  }));
  assert.equal(morningRes.status, 200);
  assert.equal(morningRes.headers.get('set-cookie'), null);
  const morningBody = await morningRes.json();
  assert.equal(morningBody.status, 'authenticated');
  assert.equal(morningBody.csrfToken, finishBody.csrfToken);

  // 4. Advance another 20 hours (total 31h > 24h) -> sliding renewal extends session, expireAt, device.authExpiresAt, and Set-Cookie!
  clock += 20 * 60 * 60_000;
  const renewRes = await gateway.handle(new Request(origin + '/api/auth/session', {
    method: 'GET',
    headers: { cookie: authCookie },
  }));
  assert.equal(renewRes.status, 200);
  const renewSetCookie = renewRes.headers.get('set-cookie');
  assert.ok(renewSetCookie, 'expected sliding Set-Cookie header after 24h');
  assert.match(renewSetCookie, /Max-Age=15552000\b/);
  assert.equal(extractCookiePair(renewSetCookie), authCookie);
  const renewBody = await renewRes.json();
  assert.equal(renewBody.status, 'authenticated');
  assert.equal(renewBody.csrfToken, finishBody.csrfToken);
  assert.equal(Date.parse(renewBody.expiresAt), clock + SESSION_MS);

  const [deviceAfter] = db.dump('devices');
  assert.equal(deviceAfter.authExpiresAt, clock + SESSION_MS);
  const [sessionRowAfter] = db.dump('web_test_sessions');
  assert.equal(new Date(sessionRowAfter.expireAt).getTime(), clock + SESSION_MS);

  // 5. Advance 179 days past original issue date (still within renewed 180d window!) -> cleanupExpired does NOT delete renewed session
  clock += 179 * 24 * 60 * 60_000;
  await store.cleanupExpired(clock);
  const checkAfter179d = await gateway.handle(new Request(origin + '/api/auth/session', {
    method: 'GET',
    headers: { cookie: authCookie },
  }));
  assert.equal((await checkAfter179d.json()).status, 'authenticated');

  // 6. Explicit logout revokes both session and device immediately
  const logoutRes = await gateway.handle(new Request(origin + '/api/auth/logout', {
    method: 'POST',
    headers: {
      origin,
      'x-mainline-client': 'web',
      'content-type': 'application/json',
      cookie: authCookie,
      'x-csrf-token': finishBody.csrfToken,
    },
    body: '{}',
  }));
  assert.equal(logoutRes.status, 200);
  const afterLogout = await gateway.handle(new Request(origin + '/api/auth/session', {
    method: 'GET',
    headers: { cookie: authCookie },
  }));
  assert.equal((await afterLogout.json()).status, 'anonymous');
  assert.equal(db.dump('devices')[0].status, 'revoked');
});

test('WeChat QR login also issues 180-day session and slides forward after 24h without rotating CSRF', async () => {
  let clock = Date.parse('2026-12-08T15:00:00.000Z');
  const now = () => clock;
  const origin = 'https://mainline.example.com';
  const endpoint = 'https://cloud.example.com/sync';
  const db = createMemoryCloudBaseDb();
  const store = createCloudBaseSessionStore(db, { sessions: 'web_test_sessions', limits: 'web_test_limits' });

  const gateway = createSessionGateway({
    origin,
    endpoint,
    encryptionKey: randomBytes(32),
    store,
    now,
    fetchImpl: async (_url, opts) => {
      const { action } = JSON.parse(opts.body);
      if (action === 'login.qr.create') {
        return Response.json({
          ok: true,
          data: {
            sessionId: 'qr_sess_1',
            pollToken: 'poll_tok_1',
            loginMode: 'mini_program_scanner',
            loginUrl: 'https://mainline-notebook.local/desktop-login?scene=qr_login_' + 'b'.repeat(22),
            expiresAt: new Date(clock + 600_000).toISOString(),
          },
        });
      }
      if (action === 'login.qr.poll') {
        return Response.json({
          ok: true,
          data: {
            status: 'authorized',
            token: 'dev_tok_qr',
            userId: 'user_qr',
            workspaceId: 'space_qr',
            deviceId: 'device_qr',
          },
        });
      }
      throw new Error('unexpected cloud action ' + action);
    },
  });

  const qrRes = await gateway.handle(new Request(origin + '/api/auth/qr', {
    method: 'POST',
    headers: { origin, 'x-mainline-client': 'web', 'content-type': 'application/json' },
    body: '{}',
  }), { clientKey: '5.6.7.8' });
  const qrCookie = extractCookiePair(qrRes.headers.get('set-cookie'));
  const qrBody = await qrRes.json();

  clock += 4_000;
  const pollRes = await gateway.handle(new Request(origin + '/api/auth/qr/poll', {
    method: 'POST',
    headers: {
      origin,
      'x-mainline-client': 'web',
      'content-type': 'application/json',
      cookie: qrCookie,
      'x-csrf-token': qrBody.csrfToken,
    },
    body: '{}',
  }), { clientKey: '5.6.7.8' });
  assert.equal(pollRes.status, 200);
  const pollSetCookie = pollRes.headers.get('set-cookie');
  assert.match(pollSetCookie, /Max-Age=15552000\b/);
  const authCookie = extractCookiePair(pollSetCookie);
  const pollBody = await pollRes.json();
  assert.equal(pollBody.status, 'authenticated');

  clock += 26 * 60 * 60_000;
  const sessionRes = await gateway.handle(new Request(origin + '/api/auth/session', {
    method: 'GET',
    headers: { cookie: authCookie },
  }));
  assert.match(sessionRes.headers.get('set-cookie') || '', /Max-Age=15552000\b/);
  const sessionBody = await sessionRes.json();
  assert.equal(sessionBody.status, 'authenticated');
  assert.equal(sessionBody.csrfToken, pollBody.csrfToken);
  assert.equal(Date.parse(sessionBody.expiresAt), clock + SESSION_MS);
});

