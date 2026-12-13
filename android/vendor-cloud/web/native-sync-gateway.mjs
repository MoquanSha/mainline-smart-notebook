// The desktop keeps an opaque web session, never the underlying device token.
// Recheck email revocation and membership before each existing sync operation.
export function createNativeSyncGateway({ sessions, resolvePrincipal, dispatch }) {
  const allowed = new Set(['sync.pull', 'sync.push', 'sync.status']);
  return async request => {
    try {
      if (request.method !== 'POST') return Response.json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405 });
      const account = await sessions.authenticate(request, { write: true });
      await resolvePrincipal(account);
      const text = await request.text();
      if (Buffer.byteLength(text) > 850000) throw Object.assign(new Error(), { code: 'RECORD_CAPACITY' });
      const input = JSON.parse(text);
      if (!allowed.has(input.action) || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw Object.assign(new Error(), { code: 'INVALID_ACTION' });
      const result = await dispatch(input.action, input.payload, account);
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      const code = ['SESSION_INVALID', 'FORBIDDEN', 'REQUEST_ORIGIN_REJECTED', 'REQUEST_TOKEN_REJECTED', 'RECORD_CAPACITY', 'INVALID_ACTION'].includes(error.code) ? error.code : 'SERVICE_UNAVAILABLE';
      return Response.json({ ok: false, error: { code } }, { status: ['SESSION_INVALID', 'FORBIDDEN'].includes(code) ? 401 : 400, headers: { 'cache-control': 'no-store' } });
    }
  };
}
