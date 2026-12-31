import { readFileSync } from 'node:fs';

export type AuthLocale = 'en' | 'zh';

export interface AuthDictionary {
  brand: string;
  switchLocaleLabel: string;
  switchLocaleValue: string;
  loginTitle: string;
  loginSubtitle: string;
  signupTitle: string;
  signupSubtitle: string;
  emailLabel: string;
  passwordLabel: string;
  displayNameLabel: string;
  inviteCodeLabel: string;
  otpLabel: string;
  sendOtpButton: string;
  loginButton: string;
  signupButton: string;
  goToSignup: string;
  goToLogin: string;
  errorGeneric: string;
  errorInvalidCredentials: string;
  errorInviteInvalid: string;
  errorOtpInvalid: string;
  errorOtpCooldown: string;
  errorOtpRateLimit: string;
  errorKeyPoolEmpty: string;
  errorEmailExists: string;
  errorCsrf: string;
  otpSubject: string;
  otpBodyPrefix: string;
  otpBodySuffix: string;
  otpSentNotice?: string;
  goToReset?: string;
  resetTitle?: string;
  resetSubtitle?: string;
  newPasswordLabel?: string;
  resetButton?: string;
  resetSuccessNotice?: string;
  errorWeakPassword?: string;
  errorRateLimited?: string;
  otpCooldownHint?: string;
}

const DICTS: Record<AuthLocale, AuthDictionary> = {
  en: JSON.parse(readFileSync(new URL('./locales/en.json', import.meta.url), 'utf8')) as AuthDictionary,
  zh: JSON.parse(readFileSync(new URL('./locales/zh.json', import.meta.url), 'utf8')) as AuthDictionary,
};

export function resolveAuthLocale(raw: string | undefined): AuthLocale {
  return raw?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function getAuthDictionary(locale: AuthLocale): AuthDictionary {
  return DICTS[locale];
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeNextPath(raw: string | undefined | null, publicOrigin: string): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return '/';
  }
  try {
    const parsed = new URL(trimmed, publicOrigin);
    if (parsed.origin !== new URL(publicOrigin).origin) return '/';
    const out = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!out.startsWith('/') || out.startsWith('//') || out.includes('\\')) return '/';
    return out;
  } catch {
    // fail-open: fall back to home path when redirect target fails URL parsing.
    return '/';
  }
}

function authErrorText(dict: AuthDictionary, code: string | undefined): string {
  switch (code) {
    case 'INVALID_CREDENTIALS': return dict.errorInvalidCredentials;
    case 'INVITE_INVALID': return dict.errorInviteInvalid;
    case 'INVALID_OTP': return dict.errorOtpInvalid;
    case 'OTP_COOLDOWN': return dict.errorOtpCooldown;
    case 'OTP_RATE_LIMIT': return dict.errorOtpRateLimit;
    case 'INVITE_KEY_POOL_EMPTY': return dict.errorKeyPoolEmpty;
    case 'EMAIL_EXISTS': return dict.errorEmailExists;
    case 'WEAK_PASSWORD': return dict.errorWeakPassword ?? dict.errorGeneric;
    case 'RATE_LIMITED': return dict.errorRateLimited ?? dict.errorGeneric;
    case 'CSRF_INVALID': return dict.errorCsrf;
    default: return code ? dict.errorGeneric : '';
  }
}

function renderShell(options: {
  locale: AuthLocale;
  title: string;
  subtitle: string;
  nextPath: string;
  switchHref: string;
  errorCode?: string;
  notice?: string;
  body: string;
}): string {
  const dict = DICTS[options.locale];
  const err = authErrorText(dict, options.errorCode);
  return `<!doctype html>
<html lang="${options.locale}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(options.title)} - ${escapeHtml(dict.brand)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0c0d10; color: #f1f3f5; display: grid; place-items: center; min-height: 100vh; padding: 16px; }
  .card { width: 100%; max-width: 400px; background: #14171d; border: 1px solid #262b36; border-radius: 14px; padding: 28px; box-sizing: border-box; }
  .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; }
  .brand { font-size: 14px; font-weight: 600; color: #b5bcc9; letter-spacing: 0.02em; }
  .lang { font-size: 12px; color: #8c96a8; text-decoration: none; border: 1px solid #2d3340; border-radius: 6px; padding: 4px 8px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  p.sub { margin: 0 0 20px; font-size: 13px; color: #8c96a8; }
  label { display: block; font-size: 12px; color: #b5bcc9; margin: 12px 0 6px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #2d3340; background: #0c0d10; color: #f1f3f5; font-size: 14px; }
  input:focus { outline: none; border-color: #5b8cff; }
  .row { display: flex; gap: 8px; }
  button { width: 100%; margin-top: 18px; padding: 11px 14px; border: 0; border-radius: 8px; background: #3b6ef6; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
  button.secondary { margin-top: 0; width: auto; white-space: nowrap; background: #232833; color: #dce1ea; }
  .error { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; background: #3a1a20; border: 1px solid #6e2934; color: #ffb5c0; font-size: 13px; }
  .notice { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; background: #142b22; border: 1px solid #245c44; color: #9ae6be; font-size: 13px; }
  .link { display: block; margin-top: 16px; text-align: center; font-size: 13px; color: #8fb1ff; text-decoration: none; }
</style>
</head>
<body>
<main class="card">
  <div class="top">
    <span class="brand">${escapeHtml(dict.brand)}</span>
    <a class="lang" href="${escapeHtml(options.switchHref)}">${escapeHtml(dict.switchLocaleLabel)}</a>
  </div>
  <h1>${escapeHtml(options.title)}</h1>
  <p class="sub">${escapeHtml(options.subtitle)}</p>
  ${options.notice ? `<div class="notice" role="status">${escapeHtml(options.notice)}</div>` : ''}
  ${err ? `<div class="error" role="alert">${escapeHtml(err)}</div>` : ''}
  ${options.body}
</main>
</body>
</html>`;
}

export function renderLoginPage(options: {
  locale: AuthLocale;
  csrfToken: string;
  nextPath: string;
  errorCode?: string;
  resetSuccess?: boolean;
}): string {
  const dict = DICTS[options.locale];
  const nextEsc = escapeHtml(options.nextPath);
  const switchHref = `/auth/login?lang=${dict.switchLocaleValue}&next=${encodeURIComponent(options.nextPath)}`;
  const signupHref = `/auth/signup?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  const resetHref = `/auth/reset?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  return renderShell({
    locale: options.locale,
    title: dict.loginTitle,
    subtitle: dict.loginSubtitle,
    nextPath: options.nextPath,
    switchHref,
    errorCode: options.errorCode,
    notice: options.resetSuccess ? dict.resetSuccessNotice : undefined,
    body: `<form method="post" action="/auth/login">
      <input type="hidden" name="csrf" value="${escapeHtml(options.csrfToken)}" />
      <input type="hidden" name="next" value="${nextEsc}" />
      <label for="email">${escapeHtml(dict.emailLabel)}</label>
      <input id="email" name="email" type="email" autocomplete="email" required />
      <label for="password">${escapeHtml(dict.passwordLabel)}</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">${escapeHtml(dict.loginButton)}</button>
    </form>
    <a class="link" href="${escapeHtml(resetHref)}">${escapeHtml(dict.goToReset ?? 'Forgot password?')}</a>
    <a class="link" href="${escapeHtml(signupHref)}">${escapeHtml(dict.goToSignup)}</a>`,
  });
}

export function renderSignupPage(options: {
  locale: AuthLocale;
  csrfToken: string;
  nextPath: string;
  errorCode?: string;
  sent?: boolean;
  cooldownSec?: number;
  prefill?: { inviteCode?: string; displayName?: string; email?: string };
}): string {
  const dict = DICTS[options.locale];
  const nextEsc = escapeHtml(options.nextPath);
  const switchHref = `/auth/signup?lang=${dict.switchLocaleValue}&next=${encodeURIComponent(options.nextPath)}`;
  const loginHref = `/auth/login?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  const cooldownHint = options.cooldownSec && options.cooldownSec > 0 && dict.otpCooldownHint
    ? ` ${dict.otpCooldownHint.replace('{sec}', String(options.cooldownSec))}`
    : '';
  const notice = options.sent ? `${dict.otpSentNotice ?? ''}${cooldownHint}`.trim() : undefined;
  return renderShell({
    locale: options.locale,
    title: dict.signupTitle,
    subtitle: dict.signupSubtitle,
    nextPath: options.nextPath,
    switchHref,
    errorCode: options.errorCode,
    notice,
    body: `<form method="post" action="/auth/signup">
      <input type="hidden" name="csrf" value="${escapeHtml(options.csrfToken)}" />
      <input type="hidden" name="next" value="${nextEsc}" />
      <label for="inviteCode">${escapeHtml(dict.inviteCodeLabel)}</label>
      <input id="inviteCode" name="inviteCode" type="text" autocomplete="off" value="${escapeHtml(options.prefill?.inviteCode ?? '')}" required />
      <label for="displayName">${escapeHtml(dict.displayNameLabel)}</label>
      <input id="displayName" name="displayName" type="text" autocomplete="name" maxlength="64" value="${escapeHtml(options.prefill?.displayName ?? '')}" required />
      <label for="email">${escapeHtml(dict.emailLabel)}</label>
      <div class="row">
        <input id="email" name="email" type="email" autocomplete="email" value="${escapeHtml(options.prefill?.email ?? '')}" required />
        <button class="secondary" type="submit" formaction="/auth/otp" formnovalidate>${escapeHtml(dict.sendOtpButton)}</button>
      </div>
      <label for="otpCode">${escapeHtml(dict.otpLabel)}</label>
      <input id="otpCode" name="otpCode" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required />
      <label for="password">${escapeHtml(dict.passwordLabel)}</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required />
      <button type="submit">${escapeHtml(dict.signupButton)}</button>
    </form>
    <a class="link" href="${escapeHtml(loginHref)}">${escapeHtml(dict.goToLogin)}</a>`,
  });
}

export function renderResetPage(options: {
  locale: AuthLocale;
  csrfToken: string;
  nextPath: string;
  errorCode?: string;
  sent?: boolean;
  cooldownSec?: number;
  prefillEmail?: string;
}): string {
  const dict = DICTS[options.locale];
  const nextEsc = escapeHtml(options.nextPath);
  const switchHref = `/auth/reset?lang=${dict.switchLocaleValue}&next=${encodeURIComponent(options.nextPath)}`;
  const loginHref = `/auth/login?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  const cooldownHint = options.cooldownSec && options.cooldownSec > 0 && dict.otpCooldownHint
    ? ` ${dict.otpCooldownHint.replace('{sec}', String(options.cooldownSec))}`
    : '';
  const notice = options.sent ? `${dict.otpSentNotice ?? ''}${cooldownHint}`.trim() : undefined;
  return renderShell({
    locale: options.locale,
    title: dict.resetTitle ?? 'Reset password',
    subtitle: dict.resetSubtitle ?? 'Verify your email to set a new password',
    nextPath: options.nextPath,
    switchHref,
    errorCode: options.errorCode,
    notice,
    body: `<form method="post" action="/auth/reset">
      <input type="hidden" name="csrf" value="${escapeHtml(options.csrfToken)}" />
      <input type="hidden" name="next" value="${nextEsc}" />
      <label for="email">${escapeHtml(dict.emailLabel)}</label>
      <div class="row">
        <input id="email" name="email" type="email" autocomplete="email" value="${escapeHtml(options.prefillEmail ?? '')}" required />
        <button class="secondary" type="submit" formaction="/auth/reset/otp" formnovalidate>${escapeHtml(dict.sendOtpButton)}</button>
      </div>
      <label for="otpCode">${escapeHtml(dict.otpLabel)}</label>
      <input id="otpCode" name="otpCode" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required />
      <label for="password">${escapeHtml(dict.newPasswordLabel ?? dict.passwordLabel)}</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required />
      <button type="submit">${escapeHtml(dict.resetButton ?? 'Update password')}</button>
    </form>
    <a class="link" href="${escapeHtml(loginHref)}">${escapeHtml(dict.goToLogin)}</a>`,
  });
}
