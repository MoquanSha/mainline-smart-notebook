import { readFile } from 'node:fs/promises';
import path from 'node:path';

export function createHttpAdapter({ origin, prefix, sessions, business, desktopLogin, publicDirectory, buildInfo = {}, channel = 'test', cloudbaseEnv = '', voiceUploadOrigin = '' }) {
  if (!/^\/[a-z0-9-]+$/.test(prefix)) throw new Error('A dedicated route prefix is required');
  if (cloudbaseEnv && !/^[a-z0-9][a-z0-9-]{3,100}$/.test(cloudbaseEnv)) throw new Error('Invalid CloudBase environment ID');
  // The CloudBase Web SDK signs users in directly against the environment's auth gateway.
  if (voiceUploadOrigin && !/^https:\/\/[a-z0-9.-]+\.myqcloud\.com$/.test(voiceUploadOrigin)) throw new Error('Invalid voice storage origin');
  const connect = ["'self'", ...(voiceUploadOrigin ? [voiceUploadOrigin] : []), ...(cloudbaseEnv ? [`https://${cloudbaseEnv}.api.tcloudbasegateway.com`] : [])].join(' ');
  return async (event = {}) => {
    const method = event.httpMethod || event.requestContext?.httpMethod || 'GET';
    const route = String(event.path || event.rawPath || '/');
    const relative = route === prefix ? '/' : route.startsWith(prefix + '/') ? route.slice(prefix.length) : '';
    if (!relative) return { statusCode: 404, body: 'Not found' };
    const requestHeaders = new Headers(event.headers || {});
    const body = event.body ? event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body : undefined;
    if (body && Buffer.byteLength(body) > 900_000) return { statusCode: 413, body: 'Too large' };
    const request = new Request(origin + relative, { method, headers: requestHeaders, ...(['GET', 'HEAD'].includes(method) ? {} : { body }) });
    let response;
    if (relative.startsWith('/api/auth/')) {
      // Only platform-provided request context is trusted. Never X-Forwarded-For.
      const clientKey = event.requestContext?.sourceIp || event.requestContext?.identity?.sourceIp;
      response = await sessions.handle(request, { clientKey });
    } else if (relative === '/api/desktop-login' && desktopLogin) response = await desktopLogin(request,event.requestContext?.sourceIp || 'shared');
    else if (relative === '/api/action') response = await business(request);
    else if (relative === '/api/health') response = Response.json({ ok: true, service: 'mainline-web', channel,
      buildId: buildInfo.buildId || '', releaseSet: buildInfo.releaseSet || '' }, { headers: { 'Cache-Control': 'no-store' } });
    else if (['GET', 'HEAD'].includes(method)) {
      const asset = relative === '/' ? 'index.html' : relative.slice(1);
      const resolved = path.resolve(publicDirectory, asset);
      if (!resolved.startsWith(path.resolve(publicDirectory) + path.sep) || !/^(index\.html|assets\/[a-zA-Z0-9_.-]+\.(js|css|woff2?|png|svg))$/.test(asset)) return { statusCode: 404, body: 'Not found' };
      try {
        const buffer = await readFile(resolved);
        const type = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.svg': 'image/svg+xml' })[path.extname(asset)];
        return { statusCode: 200, isBase64Encoded: true, body: method === 'HEAD' ? '' : buffer.toString('base64'), headers: {
          'content-type': type, 'cache-control': asset === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
          'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src ${connect}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
        } };
      } catch { return { statusCode: 404, body: 'Not found' }; }
    } else return { statusCode: 404, body: 'Not found' };
    return { statusCode: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), isBase64Encoded: false };
  };
}
