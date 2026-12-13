// A lease belongs to one authenticated user and one notebook workspace. Requests
// retain the original CSRF token even if Android reconnects during a switch.
export function ownerOf(session) {
  if (session?.status !== 'authenticated' || ![session.userId, session.workspaceId].every(
    value => typeof value === 'string' && value.length > 0 && value.length <= 512)) return '';
  return JSON.stringify([session.userId, session.workspaceId]);
}

export const pendingKey = owner => owner + ':pending';
export const removedSession = () => Object.assign(new Error('账号已经切换'), {code: 'ACCOUNT_CHANGED'});
const remembered = 'android-notebook.last.v1', locked = 'android-notebook.signed-out.v1';

export class AccountGate {
  constructor(storage, transport) {
    this.storage = storage;
    this.transport = transport;
    this.version = 0;
    this.controller = new AbortController();
    this.session = null;
    this.csrf = '';
  }
  rotate() {
    this.version++;
    this.controller.abort();
    this.controller = new AbortController();
    this.session = null;
    this.csrf = '';
  }
  isLocked() { return this.storage.getItem(locked) === '1'; }
  remember(value) {
    const {status, userId, workspaceId, authMethod, maskedEmail, expiresAt, capabilities} = value;
    this.storage.setItem(remembered, JSON.stringify({status, userId, workspaceId, authMethod, maskedEmail, expiresAt, capabilities}));
  }
  offline() {
    if (this.isLocked()) return null;
    let value;
    try { value = JSON.parse(this.storage.getItem(remembered)); } catch { return null; }
    return ownerOf(value) && Date.parse(value.expiresAt) > Date.now() ? value : null;
  }
  activate(value, verified = true) {
    if (!ownerOf(value) || this.isLocked()) throw removedSession();
    if (ownerOf(this.session) !== ownerOf(value)) this.rotate();
    this.session = value;
    this.csrf = verified ? value.csrfToken || '' : '';
    if (verified) this.remember(value);
    return this.lease();
  }
  lease() {
    return {owner:ownerOf(this.session), version:this.version, csrf:this.csrf, signal:this.controller.signal};
  }
  check(lease) {
    if (lease.version !== this.version || lease.owner !== ownerOf(this.session)) throw removedSession();
  }
  async request(path, body, lease = this.lease()) {
    this.check(lease);
    const result = await this.transport(path, body, lease.csrf, lease.signal);
    this.check(lease);
    return result;
  }
  lock() {
    this.storage.setItem(locked, '1');
    this.storage.removeItem(remembered);
    this.rotate();
  }
  async finishLogout() {
    if (!this.isLocked()) return;
    if (this.signingOut) return this.signingOut;
    const lease = this.lease();
    const job = (async () => {
      const current = await this.request('/api/auth/session', undefined, lease);
      if (current.csrfToken) {
        await this.request('/api/auth/logout', {}, {...lease, csrf:current.csrfToken});
      }
      this.check(lease);
      this.storage.removeItem(locked);
    })();
    this.signingOut = job;
    try { await job; }
    finally { if (this.signingOut === job) this.signingOut = null; }
  }
  // Called before reading cloud changes or replaying offline edits on reconnect.
  async verify(lease) {
    const value = await this.request('/api/auth/session', undefined, lease);
    if (!lease.owner || ownerOf(value) !== lease.owner || !value.csrfToken) {
      throw Object.assign(new Error('登录账号已变化，请重新登录。待上传内容仍在原账号里。'), {code:'SESSION_INVALID'});
    }
    return this.activate(value);
  }
  async action(lease, action, payload = {}, requestId = '') {
    this.check(lease);
    if (!lease.owner || this.isLocked() || !lease.csrf) throw Object.assign(new Error('内容已存到此账号，联网后同步。'), {code:'OFFLINE'});
    const value = await this.request('/api/action', {action, payload, requestId}, lease);
    return value.data;
  }
}

export function validatePage(value, workspaceId) {
  for (const item of value?.records || []) {
    if ([item.workspaceId, item.document?.workspaceId].some(id => id && id !== workspaceId)) {
      throw new Error('同步记录的个人空间不匹配，已保留原缓存。');
    }
  }
  return value;
}

