'use strict';
const { webConfig } = require('./web-config.cjs');
let initialized;
async function initialize() {
  const path = require('node:path');
  const tcb = require('@cloudbase/node-sdk');
  const app = tcb.init({ env: process.env.CLOUDBASE_ENV_ID || process.env.TCB_ENV || process.env.SCF_NAMESPACE, timeout: 90000 });
  const db = app.database();
  const [{ createSessionGateway }, { createCloudBaseSessionStore }, { createPrincipalResolver, createBusinessGateway }, { createHttpAdapter }] = await Promise.all([
    import('./session-gateway.mjs'), import('./cloudbase-session-store.mjs'), import('./business-gateway.mjs'), import('./http-adapter.mjs')
  ]);
  const config = webConfig();
  const store = createCloudBaseSessionStore(db, { sessions: config.sessionsCollection, limits: config.limitsCollection });
  const resolvePrincipal = createPrincipalResolver(db);
  const environment = process.env.CLOUDBASE_ENV_ID || process.env.TCB_ENV || process.env.SCF_NAMESPACE;
  const emailEnabled = process.env.MAINLINE_EMAIL_LOGIN_ENABLED === 'true';
  // Phone sign-in is not supported: CloudBase withdrew its SMS resource packages on 2026-11-13,
  // so Tencent-signed SMS codes no longer work. MAINLINE_PHONE_LOGIN_ENABLED is ignored on purpose.
  const phoneEnabled = false;
  let cloudbase = null;
  if (emailEnabled || phoneEnabled) {
    const [{ createTokenVerifier, createCloudbaseLogin }, { createEmailAccounts }, { createPhoneAccounts }] = await Promise.all([
      import('./cloudbase-auth.mjs'), import('./email-accounts.mjs'), import('./phone-accounts.mjs')]);
    const email = emailEnabled ? createEmailAccounts({ db, environment, lookupKey: Buffer.from(process.env.MAINLINE_EMAIL_LOOKUP_KEY || '', 'base64') }) : null;
    const phone = phoneEnabled ? createPhoneAccounts({ db, environment, lookupKey: Buffer.from(process.env.MAINLINE_PHONE_LOOKUP_KEY || '', 'base64') }) : null;
    cloudbase = { resolvePrincipal, accounts: { email, phone },
      exchange: createCloudbaseLogin({ verify: createTokenVerifier({ environment }), email, phone, registrationEnabled: config.registrationEnabled }),
      client: { env: environment, region: config.cloudbaseRegion, email: emailEnabled, phone: phoneEnabled } };
  }
  const {createMobileWechat} = await import('./mobile-wechat.mjs');
  const mobileWechat = createMobileWechat({appId:process.env.MAINLINE_WECHAT_MOBILE_APP_ID,
    appSecret:process.env.MAINLINE_WECHAT_MOBILE_APP_SECRET, db, sessionsCollection:config.sessionsCollection, resolvePrincipal});
  const sessions = createSessionGateway({ origin: process.env.MAINLINE_WEB_ORIGIN, endpoint: process.env.MAINLINE_LOGIN_ENDPOINT,
    encryptionKey: Buffer.from(process.env.MAINLINE_WEB_KEY || '', 'base64'), store, cloudbase, mobileWechat });
  const [{ createImageUpload }, { createAccountDeletion }] = await Promise.all([import('./image-upload.mjs'), import('./account-deletion.mjs')]);
  const deleteAccount = createAccountDeletion({ db, app,
    identityCollections: [config.emailAccountsCollection, config.phoneAccountsCollection] });
  const { createVoiceTranscription, findVoiceStorage } = await import('./voice-transcription.mjs');
  const voiceUploadOrigin = await findVoiceStorage(app);
  const voiceEnv = { ...process.env, MAINLINE_VOICE_UPLOAD_ORIGIN:voiceUploadOrigin };
  const business = createBusinessGateway({ sessions, store, resolvePrincipal, transcribeVoice:createVoiceTranscription({ app, env:voiceEnv }), uploadImage: createImageUpload({db, app}), deleteAccount,
    saveColumnOrder: (principal, edit) => require('./column-order.cjs').saveColumnOrder(db, principal, edit),
    dispatch: require('./notebookApi/index.js').dispatchAuthenticated });
  const {desktopAppLogin} = await import('./desktop-app-login.mjs');
  const desktopLogin = desktopAppLogin({db,store,sessions,collection:config.sessionsCollection,resolvePrincipal});
  return createHttpAdapter({ origin: process.env.MAINLINE_WEB_ORIGIN, prefix: config.prefix, channel: config.channel, sessions, business, desktopLogin,
    voiceUploadOrigin, cloudbaseEnv: cloudbase ? environment : '',
    buildInfo: require('./build-info.json'),
    publicDirectory: path.join(__dirname, 'public') });
}
exports.main = async event => {
  initialized ||= initialize().catch(error => { initialized = null; throw error; });
  try { return await (await initialized)(event); }
  catch { return { statusCode: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: '{"error":"SERVICE_UNAVAILABLE"}' }; }
};

// CloudBase HTTP functions launch this server through scf_bootstrap. The
// service gateway strips its route prefix before forwarding the request.
// Only SCF's protected remote-address header is accepted as client identity;
// if unavailable, use one conservative shared login bucket, never a spoofable
// X-Forwarded-For value. Do not log request headers (SCF includes credentials).
if (require.main === module) {
  const http = require('node:http');
  const { prefix } = webConfig();
  http.createServer(async (request, response) => {
    try {
      const parts = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 900_000) { response.writeHead(413); response.end('Too large'); return; }
        parts.push(chunk);
      }
      const pathname = new URL(request.url, 'http://internal').pathname;
      const route = pathname === prefix || pathname.startsWith(prefix + '/') ? pathname : prefix + pathname;
      const remote = request.headers['x-scf-remote-addr'];
      const result = await exports.main({ path: route, httpMethod: request.method,
        headers: request.headers, body: Buffer.concat(parts).toString('utf8'),
        requestContext: { sourceIp: typeof remote === 'string' && remote.length < 256 ? remote : 'cloudbase-shared' } });
      response.writeHead(result.statusCode || 500, result.headers || {});
      response.end(result.isBase64Encoded ? Buffer.from(result.body || '', 'base64') : result.body || '');
    } catch {
      if (!response.headersSent) response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end('{"error":"SERVICE_UNAVAILABLE"}');
    }
  }).listen(9000, '0.0.0.0');
}
