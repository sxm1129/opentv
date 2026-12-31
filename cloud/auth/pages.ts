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
  errorInvalidEmail?: string;
  otpSending?: string;
  otpCountdownLabel?: string;
  otpEmailRequired?: string;
  otpInviteRequired?: string;
}

const INVITE_PREFILL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CSP_NONCE_RE = /^[A-Za-z0-9+/=_-]{8,128}$/;

export function sanitizeInviteCode(raw: string | undefined | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  return INVITE_PREFILL_RE.test(trimmed) ? trimmed : '';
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
    case 'INVALID_EMAIL': return dict.errorInvalidEmail ?? dict.errorGeneric;
    case 'RATE_LIMITED': return dict.errorRateLimited ?? dict.errorGeneric;
    case 'CSRF_INVALID': return dict.errorCsrf;
    default: return code ? dict.errorGeneric : '';
  }
}

function buildOtpScript(nonce: string): string {
  if (!CSP_NONCE_RE.test(nonce)) return '';
  return `<script nonce="${escapeHtml(nonce)}">(function(){var b=document.getElementById('send-otp-btn');if(!b||!b.form||typeof window.fetch!=='function')return;var c={};try{c=JSON.parse(b.getAttribute('data-otp-config')||'{}');}catch(e){return;}var f=b.form,k=f.closest?f.closest('.card'):f.parentElement,t=null,busy=false;function q(n){var e=f.elements.namedItem(n);return e&&typeof e.value==='string'?e:null;}function s(kind,m){if(!k)return;var x=k.querySelector('[data-auth-status]');if(!x){x=document.createElement('div');x.setAttribute('data-auth-status','1');x.setAttribute('aria-live','polite');k.insertBefore(x,f);}var a=k.querySelectorAll('.notice,.error');for(var i=0;i<a.length;i++){if(a[i]!==x&&a[i].parentNode)a[i].parentNode.removeChild(a[i]);}x.className=kind==='notice'?'notice':'error';x.setAttribute('role',kind==='notice'?'status':'alert');x.textContent=m;x.hidden=false;}function cl(v){var n=Math.ceil(Number(v));return isFinite(n)&&n>0?Math.min(300,n):60;}function st(){if(t!==null){window.clearInterval(t);t=null;}}function rs(){st();b.disabled=false;b.textContent=c.sendLabel||b.textContent;}function cd(sec){st();var d=Date.now()+cl(sec)*1000;b.disabled=true;function tick(){var l=Math.ceil((d-Date.now())/1000);if(l<=0){rs();return;}b.textContent=String(c.countdown||'Resend ({sec}s)').replace('{sec}',String(l));}tick();t=window.setInterval(tick,1000);}if(Number(c.cooldownSec)>0)cd(c.cooldownSec);b.addEventListener('click',function(ev){ev.preventDefault();if(b.disabled||busy)return;var em=q('email'),evl=em?em.value.trim():'';if(!evl){s('error',c.emailRequired||(c.errors&&c.errors.GENERIC)||'Error');if(em&&em.focus)em.focus();return;}var inv=q('inviteCode'),ivl=inv?inv.value.trim():'';if(c.requireInvite&&!ivl){s('error',c.inviteRequired||(c.errors&&c.errors.GENERIC)||'Error');if(inv&&inv.focus)inv.focus();return;}var cr=q('csrf'),nx=q('next'),nm=q('displayName'),p={csrf:cr?cr.value:'',next:nx?nx.value:'/',lang:document.documentElement.lang||'en',email:evl};if(c.requireInvite){p.inviteCode=ivl;if(nm)p.displayName=nm.value;}busy=true;b.disabled=true;b.textContent=c.sending||b.textContent;window.fetch(c.url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json','X-CSRF-Token':p.csrf},body:JSON.stringify(p)}).then(function(r){return r.json().catch(function(){return {};}).then(function(j){return {ok:r.ok,data:j&&typeof j==='object'?j:{}};});}).then(function(res){if(res.ok){var sec=cl(res.data.cooldownSec),h=c.cooldownHint?' '+String(c.cooldownHint).replace('{sec}',String(sec)):'';s('notice',String(c.sentNotice||'')+h);cd(sec);return;}var code=typeof res.data.code==='string'?res.data.code:'',er=c.errors||{};s('error',er[code]||er.GENERIC||'Error');if(code==='OTP_COOLDOWN'){cd(res.data.cooldownSec);}else{rs();}}).catch(function(){s('error',(c.errors&&c.errors.GENERIC)||'Error');rs();}).finally(function(){busy=false;});});})();</script>`;
}

function buildOtpConfigAttr(dict: AuthDictionary, otpUrl: string, requireInvite: boolean, cooldownSec: number): string {
  const safeCooldown = Number.isFinite(cooldownSec) && cooldownSec > 0 ? Math.min(300, Math.ceil(cooldownSec)) : 0;
  return escapeHtml(JSON.stringify({
    url: otpUrl,
    requireInvite,
    cooldownSec: safeCooldown,
    sendLabel: dict.sendOtpButton,
    sending: dict.otpSending ?? 'Sending...',
    countdown: dict.otpCountdownLabel ?? 'Resend ({sec}s)',
    sentNotice: dict.otpSentNotice ?? '',
    cooldownHint: dict.otpCooldownHint ?? '',
    emailRequired: dict.otpEmailRequired ?? dict.errorInvalidEmail ?? dict.errorGeneric,
    inviteRequired: dict.otpInviteRequired ?? dict.errorInviteInvalid,
    errors: {
      GENERIC: dict.errorGeneric,
      INVALID_EMAIL: dict.errorInvalidEmail ?? dict.errorGeneric,
      INVITE_INVALID: dict.errorInviteInvalid,
      INVALID_OTP: dict.errorOtpInvalid,
      OTP_COOLDOWN: dict.errorOtpCooldown,
      OTP_RATE_LIMIT: dict.errorOtpRateLimit,
      RATE_LIMITED: dict.errorRateLimited ?? dict.errorGeneric,
      CSRF_INVALID: dict.errorCsrf,
    },
  }));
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
  script?: string;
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
  button:disabled { opacity: 0.6; cursor: not-allowed; }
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
</main>${options.script ? `\n${options.script}` : ''}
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
  cspNonce?: string;
  prefill?: { inviteCode?: string; displayName?: string; email?: string };
}): string {
  const dict = DICTS[options.locale];
  const nextEsc = escapeHtml(options.nextPath);
  const safeSwitchInvite = sanitizeInviteCode(options.prefill?.inviteCode);
  const inviteQuery = safeSwitchInvite ? `&invite=${encodeURIComponent(safeSwitchInvite)}` : '';
  const switchHref = `/auth/signup?lang=${dict.switchLocaleValue}&next=${encodeURIComponent(options.nextPath)}${inviteQuery}`;
  const loginHref = `/auth/login?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  const activeCooldown = options.cooldownSec && options.cooldownSec > 0 ? Math.min(300, Math.ceil(options.cooldownSec)) : 0;
  const cooldownHint = activeCooldown > 0 && dict.otpCooldownHint
    ? ` ${dict.otpCooldownHint.replace('{sec}', String(activeCooldown))}`
    : '';
  const notice = options.sent ? `${dict.otpSentNotice ?? ''}${cooldownHint}`.trim() : undefined;
  const otpConfig = buildOtpConfigAttr(dict, '/auth/otp', true, options.sent ? activeCooldown : 0);
  return renderShell({
    locale: options.locale,
    title: dict.signupTitle,
    subtitle: dict.signupSubtitle,
    nextPath: options.nextPath,
    switchHref,
    errorCode: options.errorCode,
    notice,
    script: options.cspNonce ? buildOtpScript(options.cspNonce) : undefined,
    body: `<form method="post" action="/auth/signup">
      <input type="hidden" name="csrf" value="${escapeHtml(options.csrfToken)}" />
      <input type="hidden" name="next" value="${nextEsc}" />
      <label for="inviteCode">${escapeHtml(dict.inviteCodeLabel)}</label>
      <input id="inviteCode" name="inviteCode" type="text" autocomplete="off" maxlength="64" value="${escapeHtml(options.prefill?.inviteCode ?? '')}" required />
      <label for="displayName">${escapeHtml(dict.displayNameLabel)}</label>
      <input id="displayName" name="displayName" type="text" autocomplete="name" maxlength="64" value="${escapeHtml(options.prefill?.displayName ?? '')}" required />
      <label for="email">${escapeHtml(dict.emailLabel)}</label>
      <div class="row">
        <input id="email" name="email" type="email" autocomplete="email" value="${escapeHtml(options.prefill?.email ?? '')}" required />
        <button id="send-otp-btn" class="secondary" type="submit" formaction="/auth/otp" formnovalidate data-otp-config="${otpConfig}">${escapeHtml(dict.sendOtpButton)}</button>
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
  cspNonce?: string;
  prefillEmail?: string;
}): string {
  const dict = DICTS[options.locale];
  const nextEsc = escapeHtml(options.nextPath);
  const switchHref = `/auth/reset?lang=${dict.switchLocaleValue}&next=${encodeURIComponent(options.nextPath)}`;
  const loginHref = `/auth/login?lang=${options.locale}&next=${encodeURIComponent(options.nextPath)}`;
  const activeCooldown = options.cooldownSec && options.cooldownSec > 0 ? Math.min(300, Math.ceil(options.cooldownSec)) : 0;
  const cooldownHint = activeCooldown > 0 && dict.otpCooldownHint
    ? ` ${dict.otpCooldownHint.replace('{sec}', String(activeCooldown))}`
    : '';
  const notice = options.sent ? `${dict.otpSentNotice ?? ''}${cooldownHint}`.trim() : undefined;
  const otpConfig = buildOtpConfigAttr(dict, '/auth/reset/otp', false, options.sent ? activeCooldown : 0);
  return renderShell({
    locale: options.locale,
    title: dict.resetTitle ?? 'Reset password',
    subtitle: dict.resetSubtitle ?? 'Verify your email to set a new password',
    nextPath: options.nextPath,
    switchHref,
    errorCode: options.errorCode,
    notice,
    script: options.cspNonce ? buildOtpScript(options.cspNonce) : undefined,
    body: `<form method="post" action="/auth/reset">
      <input type="hidden" name="csrf" value="${escapeHtml(options.csrfToken)}" />
      <input type="hidden" name="next" value="${nextEsc}" />
      <label for="email">${escapeHtml(dict.emailLabel)}</label>
      <div class="row">
        <input id="email" name="email" type="email" autocomplete="email" value="${escapeHtml(options.prefillEmail ?? '')}" required />
        <button id="send-otp-btn" class="secondary" type="submit" formaction="/auth/reset/otp" formnovalidate data-otp-config="${otpConfig}">${escapeHtml(dict.sendOtpButton)}</button>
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
