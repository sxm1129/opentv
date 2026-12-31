import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { Hono } from 'hono';
import { renderResetPage, renderSignupPage, sanitizeInviteCode } from '../auth/pages.ts';
import { CloudAuthError, type CloudAuthService } from '../auth/service.ts';
import { handleAuthRoute, SlidingWindowLimiter } from '../gateway-auth.ts';

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of setCookieHeaders) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function createAuthApp(options: {
  requestOtp?: CloudAuthService['requestOtp'];
} = {}) {
  const origin = 'http://127.0.0.1:41999';
  const otpCalls: Array<{ email: string; purpose: string; inviteCode?: string; locale?: string }> = [];
  const authService = {
    async requestOtp(input: Parameters<CloudAuthService['requestOtp']>[0]) {
      otpCalls.push({
        email: input.email,
        purpose: input.purpose,
        inviteCode: input.inviteCode,
        locale: input.locale,
      });
      if (options.requestOtp) {
        return options.requestOtp(input);
      }
    },
  } as unknown as CloudAuthService;

  const app = new Hono();
  app.all('/auth/*', (c) =>
    handleAuthRoute(c, {
      publicOrigin: origin,
      trustedOrigins: new Set([origin]),
      authService,
      loginLimiter: new SlidingWindowLimiter(),
      signupLimiter: new SlidingWindowLimiter(),
      otpLimiter: new SlidingWindowLimiter(),
      onSessionRevoked: () => undefined,
      getClientIp: () => '127.0.0.1',
    }),
  );
  return { app, origin, otpCalls };
}

function assertMatchingCspNonce(res: Response, html: string): string {
  const csp = res.headers.get('content-security-policy') ?? '';
  const headerMatch = /script-src\s+'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp);
  assert.ok(headerMatch, `Expected script-src nonce in CSP header, got: ${csp}`);
  assert.match(csp, /connect-src\s+'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  const nonce = headerMatch[1];
  const scriptMatches = [...html.matchAll(/<script\s+nonce="([^"]+)">([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'Expected exactly one inline nonced <script> tag');
  assert.equal(scriptMatches[0][1], nonce, 'CSP header nonce must match script tag nonce');
  return scriptMatches[0][2];
}

test('auth locales keep exact key parity and no CJK in en.json', () => {
  const en = JSON.parse(readFileSync('cloud/auth/locales/en.json', 'utf8')) as Record<string, string>;
  const zh = JSON.parse(readFileSync('cloud/auth/locales/zh.json', 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0, `Empty en locale key: ${key}`);
    if (key !== 'switchLocaleLabel') {
      assert.doesNotMatch(value, /[\u4e00-\u9fff]/, `Unexpected CJK in en.${key}`);
    }
  }
  for (const [key, value] of Object.entries(zh)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0, `Empty zh locale key: ${key}`);
  }
});

test('sanitizeInviteCode enforces charset and length bounds', () => {
  assert.equal(sanitizeInviteCode('OTV-2026'), 'OTV-2026');
  assert.equal(sanitizeInviteCode('  INV_ab-12  '), 'INV_ab-12');
  assert.equal(sanitizeInviteCode('A'.repeat(64)), 'A'.repeat(64));
  assert.equal(sanitizeInviteCode('A'.repeat(65)), '');
  assert.equal(sanitizeInviteCode('"><script>alert(1)</script>'), '');
  assert.equal(sanitizeInviteCode("OTV' onclick='alert(1)"), '');
  assert.equal(sanitizeInviteCode('OTV 2026'), '');
  assert.equal(sanitizeInviteCode(undefined), '');
});

test('GET /auth/signup prefills valid ?invite=, blocks XSS payloads, and preserves draft fields', async () => {
  const { app, origin } = createAuthApp();

  const okRes = await app.request(`${origin}/auth/signup?invite=OTV-7788&lang=en`);
  assert.equal(okRes.status, 200);
  const okHtml = await okRes.text();
  assertMatchingCspNonce(okRes, okHtml);
  assert.match(okHtml, /id="inviteCode"[^>]*value="OTV-7788"/);
  assert.match(okHtml, /href="\/auth\/signup\?lang=zh&amp;next=%2F&amp;invite=OTV-7788"/);
  assert.match(okHtml, /type="submit"[^>]*formaction="\/auth\/otp"[^>]*formnovalidate/);

  const xssRes = await app.request(`${origin}/auth/signup?invite=${encodeURIComponent('"><script>alert(1)</script>')}&lang=en`);
  assert.equal(xssRes.status, 200);
  const xssHtml = await xssRes.text();
  assertMatchingCspNonce(xssRes, xssHtml);
  assert.match(xssHtml, /id="inviteCode"[^>]*value=""/);
  assert.doesNotMatch(xssHtml, /<script>alert\(1\)<\/script>/i);

  const longRes = await app.request(`${origin}/auth/signup?invite=${'Z'.repeat(65)}&lang=en`);
  assert.equal(longRes.status, 200);
  const longHtml = await longRes.text();
  assert.match(longHtml, /id="inviteCode"[^>]*value=""/);

  // Draft cookie keeps displayName/email while valid ?invite= overrides stale inviteCode.
  const draft = Buffer.from(JSON.stringify({
    inviteCode: 'OLD-CODE',
    displayName: 'Alice',
    email: 'alice@example.com',
  }), 'utf8').toString('base64url');
  const mergedRes = await app.request(`${origin}/auth/signup?invite=NEW-CODE&lang=en`, {
    headers: { Cookie: `opentv_auth_draft=${draft}` },
  });
  const mergedHtml = await mergedRes.text();
  assert.match(mergedHtml, /id="inviteCode"[^>]*value="NEW-CODE"/);
  assert.match(mergedHtml, /id="displayName"[^>]*value="Alice"/);
  assert.match(mergedHtml, /id="email"[^>]*value="alice@example\.com"/);

  // Distinct CSP nonces per response, and login keeps CSP without script-src.
  const secondNonce = /script-src\s+'nonce-([^']+)'/.exec(xssRes.headers.get('content-security-policy') ?? '')?.[1];
  const firstNonce = /script-src\s+'nonce-([^']+)'/.exec(okRes.headers.get('content-security-policy') ?? '')?.[1];
  assert.notEqual(firstNonce, secondNonce);

  const loginRes = await app.request(`${origin}/auth/login?lang=en`);
  assert.equal(loginRes.status, 200);
  const loginCsp = loginRes.headers.get('content-security-policy') ?? '';
  assert.doesNotMatch(loginCsp, /script-src/);

  // Direct render helper still HTML-escapes untrusted inviteCode attributes.
  const escapedHtml = renderSignupPage({
    locale: 'en',
    csrfToken: 'csrf-1',
    nextPath: '/',
    cspNonce: 'nonce123456',
    prefill: { inviteCode: '"><script>alert(1)</script>' },
  });
  assert.match(escapedHtml, /value="&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
  assert.doesNotMatch(escapedHtml, /<script>alert\(1\)<\/script>/);
});

test('POST /auth/otp and /auth/reset/otp return cooldownSec: 60 in JSON mode, preserve no-JS PRG, and hide internals', async () => {
  const { app, origin, otpCalls } = createAuthApp();
  const signupGet = await app.request(`${origin}/auth/signup?lang=en`);
  const csrf = extractCookies(signupGet.headers.getSetCookie()).get('opentv_csrf')!;

  const jsonRes = await app.request(`${origin}/auth/otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Cookie: `opentv_csrf=${csrf}`,
      Origin: origin,
    },
    body: JSON.stringify({ email: 'alice@example.com', inviteCode: 'OTV-2026', csrf }),
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await jsonRes.json(), { ok: true, cooldownSec: 60 });

  const resetGet = await app.request(`${origin}/auth/reset?lang=en`);
  const resetHtml = await resetGet.text();
  assertMatchingCspNonce(resetGet, resetHtml);
  assert.match(resetHtml, /type="submit"[^>]*formaction="\/auth\/reset\/otp"[^>]*formnovalidate/);

  const resetJsonRes = await app.request(`${origin}/auth/reset/otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Cookie: `opentv_csrf=${csrf}`,
      Origin: origin,
    },
    body: JSON.stringify({ email: 'alice@example.com', csrf }),
  });
  assert.equal(resetJsonRes.status, 200);
  assert.deepEqual(await resetJsonRes.json(), { ok: true, cooldownSec: 60 });

  // No-JS form submission still redirects via 303 PRG.
  const formRes = await app.request(`${origin}/auth/otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
      Cookie: `opentv_csrf=${csrf}`,
      Origin: origin,
    },
    body: new URLSearchParams({
      csrf,
      inviteCode: 'OTV-2026',
      displayName: 'Alice',
      email: 'alice@example.com',
      next: '/',
      lang: 'en',
    }).toString(),
  });
  assert.equal(formRes.status, 303);
  assert.equal(formRes.headers.get('location'), '/auth/signup?lang=en&sent=1&next=%2F');
  assert.equal(otpCalls.length, 3);

  // Unexpected internal failure must not leak secret or stack trace.
  const failing = createAuthApp({
    requestOtp: async () => {
      throw new Error('SMTP_SECRET_PASSWORD_LEAK');
    },
  });
  const fg = await failing.app.request(`${origin}/auth/signup?lang=en`);
  const fCsrf = extractCookies(fg.headers.getSetCookie()).get('opentv_csrf')!;
  const failRes = await failing.app.request(`${origin}/auth/otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Cookie: `opentv_csrf=${fCsrf}`,
      Origin: origin,
    },
    body: JSON.stringify({ email: 'alice@example.com', inviteCode: 'OTV-2026', csrf: fCsrf }),
  });
  assert.equal(failRes.status, 500);
  const failText = await failRes.text();
  assert.deepEqual(JSON.parse(failText), { error: 'Failed to send code', code: 'INTERNAL' });
  assert.doesNotMatch(failText, /SMTP_SECRET_PASSWORD_LEAK/);

  // HTML error response on /auth/otp still includes matching CSP nonce for progressive enhancement.
  const htmlErr = createAuthApp({
    requestOtp: async () => {
      throw new CloudAuthError(429, 'OTP_COOLDOWN', 'Please wait before requesting another code');
    },
  });
  const hg = await htmlErr.app.request(`${origin}/auth/signup?lang=en`);
  const hCsrf = extractCookies(hg.headers.getSetCookie()).get('opentv_csrf')!;
  const htmlErrRes = await htmlErr.app.request(`${origin}/auth/otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
      Cookie: `opentv_csrf=${hCsrf}`,
      Origin: origin,
    },
    body: new URLSearchParams({ csrf: hCsrf, email: 'a@example.com', inviteCode: 'OTV-1', lang: 'en' }).toString(),
  });
  assert.equal(htmlErrRes.status, 429);
  assertMatchingCspNonce(htmlErrRes, await htmlErrRes.text());
});

test('progressive OTP script sends fetch JSON, preserves fields, runs 60s countdown, and hides raw errors', async () => {
  const html = renderSignupPage({
    locale: 'en',
    csrfToken: 'csrf-tok',
    nextPath: '/workspace',
    cspNonce: 'nonceABCDEF12',
    prefill: { inviteCode: 'OTV-2026', displayName: 'Alice', email: 'alice@example.com' },
  });
  const cfgMatch = /data-otp-config="([^"]+)"/.exec(html);
  const scriptMatch = /<script nonce="nonceABCDEF12">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(cfgMatch && scriptMatch);

  const fields: Record<string, { value: string; focus: () => void }> = {
    csrf: { value: 'csrf-tok', focus: () => undefined },
    next: { value: '/workspace', focus: () => undefined },
    inviteCode: { value: 'OTV-2026', focus: () => undefined },
    displayName: { value: 'Alice', focus: () => undefined },
    email: { value: 'alice@example.com', focus: () => undefined },
    otpCode: { value: '123456', focus: () => undefined },
    password: { value: 'SuperSecret123!', focus: () => undefined },
  };
  interface MockStatusNode {
    className: string;
    textContent: string;
    hidden: boolean;
    attrs: Record<string, string>;
    setAttribute(k: string, v: string): void;
  }
  const state: {
    statusNode: MockStatusNode | null;
    clickHandler: ((ev: { preventDefault: () => void }) => void) | null;
    intervalFn: (() => void) | null;
  } = {
    statusNode: null,
    clickHandler: null,
    intervalFn: null,
  };
  let nowMs = 1_000_000;
  const fetchCalls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  let nextFetchResponse: { ok: boolean; json: Record<string, unknown> } = {
    ok: true,
    json: { ok: true, cooldownSec: 60 },
  };

  const form = {
    elements: { namedItem: (name: string) => fields[name] ?? null },
    closest: () => card,
  };
  const card = {
    querySelector: (sel: string) => (sel === '[data-auth-status]' ? state.statusNode : null),
    querySelectorAll: () => [],
    insertBefore: (el: MockStatusNode) => {
      state.statusNode = el;
    },
  };
  const btn = {
    form,
    disabled: false,
    textContent: 'Send code',
    getAttribute: (name: string) => (name === 'data-otp-config' ? decodeHtmlAttr(cfgMatch[1]) : null),
    addEventListener: (ev: string, fn: (e: { preventDefault: () => void }) => void) => {
      if (ev === 'click') state.clickHandler = fn;
    },
  };

  class FakeDate {
    static now() {
      return nowMs;
    }
  }
  const sandbox = {
    Date: FakeDate,
    document: {
      documentElement: { lang: 'en' },
      getElementById: (id: string) => (id === 'send-otp-btn' ? btn : null),
      createElement: () => ({
        className: '',
        textContent: '',
        hidden: true,
        attrs: {} as Record<string, string>,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
      }),
    },
    window: {
      fetch: async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
        fetchCalls.push({ url, init });
        return {
          ok: nextFetchResponse.ok,
          json: async () => nextFetchResponse.json,
        };
      },
      setInterval: (fn: () => void) => {
        state.intervalFn = fn;
        return 1;
      },
      clearInterval: () => {
        state.intervalFn = null;
      },
    },
  };

  vm.runInNewContext(scriptMatch[1], sandbox);
  assert.ok(state.clickHandler);

  let prevented = false;
  state.clickHandler({ preventDefault: () => { prevented = true; } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(prevented, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/auth/otp');
  assert.equal(fetchCalls[0].init.method, 'POST');
  assert.equal(fetchCalls[0].init.headers.Accept, 'application/json');
  assert.equal(fetchCalls[0].init.headers['Content-Type'], 'application/json');
  const sentBody = JSON.parse(fetchCalls[0].init.body) as Record<string, string>;
  assert.equal(sentBody.email, 'alice@example.com');
  assert.equal(sentBody.inviteCode, 'OTV-2026');
  assert.equal('password' in sentBody, false, 'OTP request must never include password');

  // All form inputs stay preserved.
  assert.equal(fields.inviteCode.value, 'OTV-2026');
  assert.equal(fields.displayName.value, 'Alice');
  assert.equal(fields.otpCode.value, '123456');
  assert.equal(fields.password.value, 'SuperSecret123!');

  // Inline success notice + 60s countdown active.
  assert.equal(state.statusNode?.className, 'notice');
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, 'Resend (60s)');

  // Advance clock 10s -> 50s remaining; advance past 60s -> re-enabled.
  nowMs += 10_000;
  state.intervalFn?.();
  assert.equal(btn.textContent, 'Resend (50s)');
  assert.equal(btn.disabled, true);

  nowMs += 50_000;
  state.intervalFn?.();
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, 'Send code');

  // Error response uses localized copy instead of raw server error string.
  nextFetchResponse = { ok: false, json: { ok: false, code: 'INVITE_INVALID', error: 'RAW_DB_ERR' } };
  state.clickHandler({ preventDefault: () => undefined });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(state.statusNode?.className, 'error');
  assert.doesNotMatch(state.statusNode?.textContent ?? '', /RAW_DB_ERR/);
  assert.equal(btn.disabled, false);

  // OTP_COOLDOWN starts countdown cleanly even without server cooldownSec.
  nextFetchResponse = { ok: false, json: { ok: false, code: 'OTP_COOLDOWN' } };
  state.clickHandler({ preventDefault: () => undefined });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(state.statusNode?.className, 'error');
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, 'Resend (60s)');

  // Reset page uses /auth/reset/otp and does not require inviteCode.
  const resetHtml = renderResetPage({
    locale: 'zh',
    csrfToken: 'csrf-r',
    nextPath: '/',
    cspNonce: 'nonceRESET123',
    prefillEmail: 'alice@example.com',
  });
  const resetCfg = /data-otp-config="([^"]+)"/.exec(resetHtml);
  assert.ok(resetCfg);
  const parsedResetCfg = JSON.parse(decodeHtmlAttr(resetCfg[1])) as { url: string; requireInvite: boolean };
  assert.equal(parsedResetCfg.url, '/auth/reset/otp');
  assert.equal(parsedResetCfg.requireInvite, false);
});
