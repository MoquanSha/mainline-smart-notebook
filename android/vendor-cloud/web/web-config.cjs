'use strict';

// Deployment settings for the web service. Every default matches the current
// deployment, so an unset variable changes nothing. Invalid values fail closed.
const DEFAULTS = Object.freeze({
  prefix: '/mainline-test',
  sessionsCollection: 'web_test_sessions',
  limitsCollection: 'web_test_limits',
  emailAccountsCollection: 'email_test_accounts',
  phoneAccountsCollection: 'phone_test_accounts',
  channel: 'test',
  cloudbaseRegion: 'ap-shanghai',
});
const CHANNELS = new Set(['test', 'beta', 'production']);
const REGIONS = new Set(['ap-shanghai', 'ap-guangzhou', 'ap-singapore']);
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

function text(env, name, fallback) {
  const value = typeof env[name] === 'string' ? env[name].trim() : '';
  return value || fallback;
}

function prefixFrom(value) {
  const prefix = value.replace(/\/+$/, '');
  if (!prefix.startsWith('/') || !prefix.slice(1).split('/').every(segment => SEGMENT.test(segment))) {
    throw new Error('MAINLINE_WEB_PREFIX 必须以 / 开头，且每段只能包含字母、数字、下划线和短横线，例如 /mainline-test');
  }
  return prefix;
}

function collectionFrom(name, value) {
  if (!SEGMENT.test(value)) throw new Error(`${name} 只能包含字母、数字、下划线和短横线`);
  return value;
}

function channelFrom(value) {
  if (!CHANNELS.has(value)) throw new Error('MAINLINE_WEB_CHANNEL 只能是 test、beta 或 production');
  return value;
}

function regionFrom(value) {
  if (!REGIONS.has(value)) throw new Error('MAINLINE_CLOUDBASE_REGION 只能是 ap-shanghai、ap-guangzhou 或 ap-singapore');
  return value;
}

function webConfig(env = process.env) {
  return Object.freeze({
    prefix: prefixFrom(text(env, 'MAINLINE_WEB_PREFIX', DEFAULTS.prefix)),
    sessionsCollection: collectionFrom('MAINLINE_SESSIONS_COLLECTION', text(env, 'MAINLINE_SESSIONS_COLLECTION', DEFAULTS.sessionsCollection)),
    limitsCollection: collectionFrom('MAINLINE_LIMITS_COLLECTION', text(env, 'MAINLINE_LIMITS_COLLECTION', DEFAULTS.limitsCollection)),
    emailAccountsCollection: collectionFrom('MAINLINE_EMAIL_ACCOUNTS_COLLECTION', text(env, 'MAINLINE_EMAIL_ACCOUNTS_COLLECTION', DEFAULTS.emailAccountsCollection)),
    phoneAccountsCollection: collectionFrom('MAINLINE_PHONE_ACCOUNTS_COLLECTION', text(env, 'MAINLINE_PHONE_ACCOUNTS_COLLECTION', DEFAULTS.phoneAccountsCollection)),
    channel: channelFrom(text(env, 'MAINLINE_WEB_CHANNEL', DEFAULTS.channel)),
    cloudbaseRegion: regionFrom(text(env, 'MAINLINE_CLOUDBASE_REGION', DEFAULTS.cloudbaseRegion)),
    // Only an explicit "false" closes new registrations; any other value keeps the default open.
    registrationEnabled: text(env, 'MAINLINE_REGISTRATION_ENABLED', 'true').toLowerCase() !== 'false',
  });
}

module.exports = { DEFAULTS, webConfig };
