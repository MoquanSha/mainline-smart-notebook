// In-memory CloudBase for cross-client tests. Both entry points execute their
// actual authentication, business gateway and transactional order code.
import { createHash } from 'node:crypto';
import harness from '../wechat-mini-program-0.10.37-login-copy-20260905/tests/helpers/cloud-runtime.cjs';
import orderStore from '../wechat-mini-program-0.10.37-login-copy-20260905/cloudfunctions/desktopSync/column-order.js';
import { createBusinessGateway, createPrincipalResolver } from './business-gateway.mjs';
import { synchronize } from './sync-client.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
export function orderFixture() {
  const cloud = harness.cloudRuntime(), accounts = new Map();
  const gateway = createBusinessGateway({
    sessions: { authenticate: async req => accounts.get(req.headers.get('x-test-account')) },
    resolvePrincipal: createPrincipalResolver(cloud.db), store: { takeRateLimit: async () => true },
    dispatch: cloud.api.dispatchAuthenticated, saveColumnOrder: (p, edit) => orderStore.saveColumnOrder(cloud.db, p, edit)
  });
  function register(actor, userId = actor, workspaceId = 'w-' + actor) {
    if (accounts.has(actor)) return accounts.get(actor);
    const account = { userId, workspaceId, deviceId: 'pc-' + actor, token: 'mock-' + actor };
    accounts.set(actor, account);
    cloud.rows.set('devices/' + account.deviceId, { userId, workspaceId, deviceTokenHash: hash(account.token), status: 'paired',
      deletedAt: '', lastSeenAt: new Date().toISOString() });
    cloud.rows.set('memberships/membership_' + hash(workspaceId + ':' + userId).slice(0,40), { userId, workspaceId, role: 'member', status: 'active' });
    cloud.rows.set('workspaces/' + workspaceId, { status: 'active' });
    return account;
  }
  const native = (actor, action, payload) => cloud.desktop.main({ token: accounts.get(actor).token, action, payload });
  async function web(actor, action, payload, id = '') {
    const response = await gateway(new Request('https://fixture.invalid/api/action', { method: 'POST',
      headers: { 'x-test-account': actor }, body: JSON.stringify({ action, payload, requestId: id }) }));
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.code || result.error), { status: response.status });
    return result.data;
  }
  const browser = (actor, previous) => synchronize({ ...accounts.get(actor), previous, save: async () => {},
    call: (action,payload) => web(actor,action,payload) });
  return { ...cloud, register, native, web, browser };
}
