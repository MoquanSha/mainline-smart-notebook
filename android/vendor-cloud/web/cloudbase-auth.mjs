// Email and phone sign-in are performed in the browser by the official
// CloudBase Web SDK (codes, passwords, captcha, password reset). The server
// only receives the resulting access token once, asks CloudBase who it
// belongs to, maps that CloudBase user to a notebook account, and then issues
// the site's own session. Browser fields never choose the user or workspace.

export const authError = (code, status = 400) => Object.assign(new Error(code), { code, status });

export function normalizeEmail(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (text.length > 254 || !/^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(text) || text.split('@')[0].length > 64 || text.includes('..')) throw authError('EMAIL_INVALID');
  return text;
}

export function normalizePhone(value) {
  const text = typeof value === 'string' ? value.trim().replace(/[ -]/g, '') : '';
  const digits = text.startsWith('+86') ? text.slice(3) : text;
  if (!/^1[3-9][0-9]{9}$/.test(digits)) throw authError('PHONE_INVALID');
  return '+86 ' + digits;
}

const INTENTS = new Set(['login', 'register', 'bind', 'reset']);
export const CLOUDBASE_ERRORS = new Set(['AUTH_REQUEST_INVALID', 'CLOUDBASE_TOKEN_INVALID', 'CLOUDBASE_SERVICE_UNAVAILABLE',
  'IDENTITY_UNSUPPORTED', 'ACCOUNT_NOT_REGISTERED', 'REGISTRATION_CLOSED', 'EMAIL_BINDING_CONFLICT', 'PHONE_BINDING_CONFLICT',
  'EMAIL_IDENTITY_INVALID', 'PHONE_IDENTITY_INVALID', 'EMAIL_SERVICE_UNAVAILABLE', 'PHONE_SERVICE_UNAVAILABLE', 'FORBIDDEN']);

// Asks CloudBase Authentication (HTTP API v1) which user owns the token.
export function createTokenVerifier({ environment, fetchImpl = fetch }) {
  if (!/^[a-z0-9][a-z0-9-]{3,100}$/.test(environment || '')) throw new Error('A CloudBase environment ID is required');
  const url = `https://${environment}.api.tcloudbasegateway.com/auth/v1/user/me`;
  return async function verify(accessToken) {
    if (typeof accessToken !== 'string' || accessToken.length < 16 || accessToken.length > 16000 || /\s/.test(accessToken)) throw authError('CLOUDBASE_TOKEN_INVALID', 401);
    let response, profile;
    try {
      response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + accessToken } });
      const text = await response.text();
      if (Buffer.byteLength(text) > 300000) throw new Error('oversized');
      profile = JSON.parse(text);
    } catch { throw authError('CLOUDBASE_SERVICE_UNAVAILABLE', 503); }
    if ([401, 403].includes(response.status) || profile?.error === 'unauthenticated' || profile?.error === 'invalid_token') throw authError('CLOUDBASE_TOKEN_INVALID', 401);
    if (!response.ok || profile?.error) throw authError('CLOUDBASE_SERVICE_UNAVAILABLE', 503);
    if (typeof profile.sub !== 'string' || !profile.sub || profile.sub.length > 256) throw authError('CLOUDBASE_TOKEN_INVALID', 401);
    if (profile.status != null && !['ACTIVE', 'DEFAULT'].includes(profile.status)) throw authError('CLOUDBASE_TOKEN_INVALID', 401);
    const result = { subject: profile.sub };
    if (profile.email && profile.email_verified !== false) { try { result.email = normalizeEmail(profile.email); } catch { /* ignore unusable email */ } }
    if (profile.phone_number) { try { result.phone = normalizePhone(profile.phone_number); } catch { /* ignore non-mainland numbers */ } }
    return result;
  };
}

// Maps a verified CloudBase user to the existing email/phone account tables,
// so accounts created by the previous server-side flow keep working.
export function createCloudbaseLogin({ verify, email = null, phone = null, registrationEnabled = true }) {
  if (typeof verify !== 'function' || (!email && !phone)) throw new Error('Token verifier and at least one account table required');
  return async function exchange({ accessToken, intent, bindTo = null }) {
    if (!INTENTS.has(intent)) throw authError('AUTH_REQUEST_INVALID');
    if ((intent === 'bind') !== Boolean(bindTo)) throw authError('AUTH_REQUEST_INVALID');
    const profile = await verify(accessToken);
    const routes = [];
    if (profile.email && email) routes.push([email, { subject: profile.subject, email: profile.email }]);
    if (profile.phone && phone) routes.push([phone, { subject: profile.subject, phone: profile.phone }]);
    if (!routes.length) throw authError('IDENTITY_UNSUPPORTED', 403);
    // Existing mappings first (and binding to the current account).
    for (const [accounts, verified] of routes) {
      try { return await accounts.establish(verified, { bindTo, resetSessions: intent === 'reset' }); }
      catch (error) { if (error.code !== 'ACCOUNT_NOT_REGISTERED') throw error; }
    }
    if (intent !== 'register') throw authError('ACCOUNT_NOT_REGISTERED');
    if (!registrationEnabled) throw authError('REGISTRATION_CLOSED', 403);
    const [accounts, verified] = routes[0];
    return accounts.establish(verified, { register: true });
  };
}

export function parseExchange(text) {
  if (Buffer.byteLength(text) > 20000) throw authError('AUTH_REQUEST_INVALID', 413);
  let body;
  try { body = JSON.parse(text); } catch { throw authError('AUTH_REQUEST_INVALID'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['accessToken', 'intent'].includes(key)) ||
      typeof body.accessToken !== 'string' || !INTENTS.has(body.intent)) throw authError('AUTH_REQUEST_INVALID');
  return body;
}
