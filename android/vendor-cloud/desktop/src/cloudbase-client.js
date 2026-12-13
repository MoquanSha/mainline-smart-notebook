// Loads the official CloudBase Web SDK only when someone uses email or phone
// sign-in, and keeps one auth instance per environment.
let cached = null;

export async function cloudbaseAuth(config) {
  if (!config?.env) throw new Error('当前站点没有开启邮箱或手机号登录。');
  if (cached?.env === config.env) return cached.auth;
  const { default: cloudbase } = await import('@cloudbase/js-sdk');
  const app = cloudbase.init({ env: config.env, region: config.region || 'ap-shanghai' });
  const auth = app.auth({ persistence: 'local' });
  cached = { env: config.env, auth };
  return auth;
}

const MESSAGES = [
  [/invalid_username_or_password|invalid_password|user_not_found|not_found/, '账号或密码不正确。'],
  [/password_not_set/, '这个账号还没有设置密码，请用验证码登录，或通过「忘记密码」设置。'],
  [/already_exists/, '该账号已注册，请直接登录。'],
  [/password_too_weak|weak_password/, '密码太简单，请使用 8～64 位，包含大小写字母、数字和符号。'],
  [/verification|invalid_code|code_invalid|expired/, '验证码不正确或已过期，请重新获取。'],
  [/resource_exhausted|rate_limit/, '操作较频繁，请稍后再试。'],
  [/captcha/, '图形验证未通过，请重试。'],
  [/permission_denied/, '登录服务拒绝了本站请求，请联系运营者检查安全域名配置。'],
  [/user_blocked|user_pending|invalid_status/, '账号暂时无法登录，可能是尝试次数过多，请稍后再试。'],
  [/unreachable|network|failed to fetch|timeout/, '无法连接腾讯云登录服务，请检查网络后重试。'],
];

// SDK calls resolve to { data, error }; turn an error into readable text.
export function sdkMessage(error) {
  const code = String(error?.code || error?.error || '');
  const text = `${code} ${String(error?.message || error?.error_description || '')}`.toLowerCase();
  for (const [pattern, message] of MESSAGES) if (pattern.test(text)) return message;
  return `登录服务返回错误${code ? `（${code}）` : ''}，请稍后重试。`;
}

export function checked(result) {
  if (result?.error) throw Object.assign(new Error(sdkMessage(result.error)), { code: 'CLOUDBASE_SDK' });
  return result?.data;
}

export async function signOutCloudbase() {
  if (cached) await cached.auth.signOut().catch(() => {});
}

// Deletes the CloudBase login account itself. CloudBase requires the password.
export async function deleteCloudbaseUser(config, password) {
  const auth = await cloudbaseAuth(config);
  checked(await auth.deleteUser({ password }));
}
