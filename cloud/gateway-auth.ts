import type { Context } from 'hono';
import { httpOrigin } from '../server/request-guard.ts';
import {
  renderLoginPage,
  renderSignupPage,
  resolveAuthLocale,
  safeNextPath,
  type AuthLocale,
} from './auth/pages.ts';
import {
  CloudAuthError,
  generateCsrfToken,
  readSessionTokenFromCookie,
  verifyCsrfToken,
  type CloudAuthService,
  type CloudAuthSession,
} from './auth/service.ts';

export class SlidingWindowLimiter {
  private readonly windows = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(maxKeys = 4096) {
    this.maxKeys = maxKeys;
  }

  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const cutoff = now - windowMs;
    let timestamps = this.windows.get(key);
    if (timestamps) {
      timestamps = timestamps.filter((t) => t > cutoff);
    } else {
      if (this.windows.size >= this.maxKeys) {
        this.prune(cutoff);
        if (this.windows.size >= this.maxKeys) {
          const oldest = this.windows.keys().next().value;
          if (oldest !== undefined) this.windows.delete(oldest);
        }
      }
      timestamps = [];
    }
    if (timestamps.length >= limit) {
      this.windows.set(key, timestamps);
      return false;
    }
    timestamps.push(now);
    this.windows.set(key, timestamps);
    return true;
  }

  private prune(cutoff: number): void {
    for (const [k, list] of this.windows) {
      const kept = list.filter((t) => t > cutoff);
      if (kept.length === 0) this.windows.delete(k);
      else this.windows.set(k, kept);
    }
  }
}

export function csrfCookieName(publicOrigin: string): string {
  return publicOrigin.startsWith('https://') ? '__Host-opentv_csrf' : 'opentv_csrf';
}

export function buildCsrfCookie(token: string, publicOrigin: string, maxAgeSec = 1800): string {
  const name = csrfCookieName(publicOrigin);
  const secure = publicOrigin.startsWith('https://') ? '; Secure' : '';
  // __Host- cookies require Path=/ per RFC 6265bis.
  return `${name}=${token}; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function readCsrfCookie(cookieHeader: string | null | undefined, publicOrigin: string): string | undefined {
  if (!cookieHeader) return undefined;
  const target = csrfCookieName(publicOrigin);
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === target) {
      const value = part.slice(idx + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

const MAX_AUTH_BODY_BYTES = 16 * 1024;

class AuthBodyTooLargeError extends Error {}

function isLoopbackAddr(raw: string | undefined): boolean {
  if (!raw) return false;
  const addr = raw.trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function extractClientIp(req: Request, socketRemoteAddr?: string): string {
  // Only trust forwarded IP headers from a local/loopback reverse proxy peer.
  if (isLoopbackAddr(socketRemoteAddr)) {
    const realIp = req.headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
    const xff = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
  }
  return socketRemoteAddr?.trim() || 'unknown';
}

export function isTrustedRequestOrigin(req: Request, trustedOrigins: ReadonlySet<string>): boolean {
  const fetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') return false;
  const rawOrigin = req.headers.get('origin')?.trim();
  if (rawOrigin) {
    const normalized = httpOrigin(rawOrigin);
    return Boolean(normalized && trustedOrigins.has(normalized));
  }
  if (fetchSite === 'same-site') return false;
  const referer = req.headers.get('referer')?.trim();
  if (referer) {
    if (!URL.canParse(referer)) return false;
    const parsed = new URL(referer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return trustedOrigins.has(parsed.origin);
  }
  return true;
}

function wantsJson(req: Request): boolean {
  const ct = req.headers.get('content-type')?.toLowerCase() ?? '';
  const accept = req.headers.get('accept')?.toLowerCase() ?? '';
  return ct.includes('application/json') || (accept.includes('application/json') && !accept.includes('text/html'));
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Buffer> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) throw new AuthBodyTooLargeError();
  }
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // fail-open: cancel oversized auth body stream immediately.
        await reader.cancel().catch(() => undefined);
        throw new AuthBodyTooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readBodyFields(req: Request): Promise<Record<string, string>> {
  const ct = req.headers.get('content-type')?.toLowerCase() ?? '';
  if (!ct.includes('application/json') && !ct.includes('application/x-www-form-urlencoded') && !ct.includes('multipart/form-data')) {
    return {};
  }
  const bytes = await readBoundedBytes(req, MAX_AUTH_BODY_BYTES);
  const boundedReq = new Request(req.url, { method: req.method, headers: req.headers, body: new Uint8Array(bytes) });
  if (ct.includes('application/json')) {
    // fail-open: treat malformed auth request bodies as empty fields so validation fails closed cleanly.
    const parsed = await boundedReq.json().catch(() => null);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  // fail-open: treat malformed form payloads as empty fields so CSRF/validation reject cleanly.
  const form = await boundedReq.formData().catch(() => null);
  if (!form) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function htmlResponse(body: string, status: number, cookies: string[] = []): Response {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(body, { status, headers });
}

function redirectResponse(location: string, status: 302 | 303, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status, headers });
}

function pickLocale(c: Context, bodyLang?: string): AuthLocale {
  const queryLang = c.req.query('lang');
  if (queryLang) return resolveAuthLocale(queryLang);
  if (bodyLang) return resolveAuthLocale(bodyLang);
  const accept = c.req.raw.headers.get('accept-language')?.split(',')[0];
  return resolveAuthLocale(accept);
}

export interface AuthRouteDeps {
  publicOrigin: string;
  trustedOrigins: ReadonlySet<string>;
  authService: CloudAuthService;
  loginLimiter: SlidingWindowLimiter;
  signupLimiter: SlidingWindowLimiter;
  otpLimiter: SlidingWindowLimiter;
  onSessionRevoked: (sessionId: string) => void;
  getClientIp: (c: Context) => string;
}

export async function handleAuthRoute(c: Context, deps: AuthRouteDeps): Promise<Response> {
  const url = new URL(c.req.raw.url);
  const pathname = url.pathname;
  const method = c.req.method.toUpperCase();
  const nextRaw = c.req.query('next');
  const nextPath = safeNextPath(nextRaw, deps.publicOrigin);
  const existingCsrf = readCsrfCookie(c.req.raw.headers.get('cookie'), deps.publicOrigin);
  const ensureCsrf = () => {
    const token = existingCsrf ?? generateCsrfToken();
    return { token, setCookie: existingCsrf ? [] : [buildCsrfCookie(token, deps.publicOrigin)] };
  };

  if (pathname === '/auth' && method === 'GET') {
    return redirectResponse('/auth/login', 302);
  }
  if (pathname === '/auth/login' && method === 'GET') {
    const { token, setCookie } = ensureCsrf();
    return htmlResponse(renderLoginPage({ locale: pickLocale(c), csrfToken: token, nextPath }), 200, setCookie);
  }
  if (pathname === '/auth/signup' && method === 'GET') {
    const { token, setCookie } = ensureCsrf();
    return htmlResponse(renderSignupPage({ locale: pickLocale(c), csrfToken: token, nextPath, sent: c.req.query('sent') === '1' }), 200, setCookie);
  }
  if (pathname === '/auth/otp' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      return jsonMode
        ? c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID' }), 403, csrfCookie);
    }
    const ip = deps.getClientIp(c);
    if (!deps.otpLimiter.allow(`otp:${ip}`, 10, 60_000)) {
      return jsonMode
        ? c.json({ error: 'Too many verification requests', code: 'OTP_RATE_LIMIT' }, 429, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'OTP_RATE_LIMIT' }), 429, csrfCookie);
    }
    try {
      await deps.authService.requestOtp({ email: fields.email ?? '', purpose: 'signup', inviteCode: fields.inviteCode ?? '', requesterIp: ip, locale });
      if (jsonMode) return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' });
      return redirectResponse(`/auth/signup?lang=${locale}&sent=1&next=${encodeURIComponent(targetNext)}`, 303, csrfCookie);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Failed to send code', code }, status as 400, { 'Cache-Control': 'no-store' });
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: code }), status, csrfCookie);
    }
  }
  if (pathname === '/auth/signup' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      return jsonMode
        ? c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID' }), 403, csrfCookie);
    }
    const ip = deps.getClientIp(c);
    if (!deps.signupLimiter.allow(`su1m:${ip}`, 10, 60_000) || !deps.signupLimiter.allow(`su1h:${ip}`, 40, 3_600_000)) {
      return jsonMode
        ? c.json({ error: 'Too many signup attempts', code: 'RATE_LIMITED' }, 429, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'OTP_RATE_LIMIT' }), 429, csrfCookie);
    }
    try {
      const result = await deps.authService.signupWithInvite({
        email: fields.email ?? '',
        password: fields.password ?? '',
        displayName: fields.displayName ?? '',
        inviteCode: fields.inviteCode ?? '',
        otpCode: fields.otpCode ?? '',
        ipAddress: ip,
        userAgent: c.req.raw.headers.get('user-agent') ?? undefined,
      });
      const clearCsrf = buildCsrfCookie('', deps.publicOrigin, 0);
      if (jsonMode) {
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        headers.append('Set-Cookie', result.cookie);
        headers.append('Set-Cookie', clearCsrf);
        return new Response(JSON.stringify({ ok: true, session: sanitizeAuthSession(result.session) }), { status: 201, headers });
      }
      return redirectResponse(targetNext, 303, [result.cookie, clearCsrf]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Signup failed', code }, status as 400, { 'Cache-Control': 'no-store' });
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: code }), status, csrfCookie);
    }
  }
  if (pathname === '/auth/login' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      return jsonMode
        ? c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderLoginPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID' }), 403, csrfCookie);
    }
    const ip = deps.getClientIp(c);
    if (!deps.loginLimiter.allow(`li1m:${ip}`, 15, 60_000) || !deps.loginLimiter.allow(`li15m:${ip}`, 60, 900_000)) {
      return jsonMode
        ? c.json({ error: 'Too many login attempts', code: 'RATE_LIMITED' }, 429, { 'Cache-Control': 'no-store' })
        : htmlResponse(renderLoginPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'OTP_RATE_LIMIT' }), 429, csrfCookie);
    }
    try {
      const result = await deps.authService.login({
        email: fields.email ?? '',
        password: fields.password ?? '',
        ipAddress: ip,
        userAgent: c.req.raw.headers.get('user-agent') ?? undefined,
      });
      const clearCsrf = buildCsrfCookie('', deps.publicOrigin, 0);
      if (jsonMode) {
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        headers.append('Set-Cookie', result.cookie);
        headers.append('Set-Cookie', clearCsrf);
        return new Response(JSON.stringify({ ok: true, session: sanitizeAuthSession(result.session) }), { status: 200, headers });
      }
      return redirectResponse(targetNext, 303, [result.cookie, clearCsrf]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Login failed', code }, status as 401, { 'Cache-Control': 'no-store' });
      return htmlResponse(renderLoginPage({ locale, csrfToken, nextPath: targetNext, errorCode: code }), status, csrfCookie);
    }
  }
  if (pathname === '/auth/logout' && method === 'POST') {
    const jsonMode = wantsJson(c.req.raw);
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
      return c.json({ error: 'Forbidden origin', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
    }
    const rawToken = readSessionTokenFromCookie(c.req.raw.headers.get('cookie'), deps.publicOrigin);
    const active = await deps.authService.getSessionByToken(rawToken);
    if (active) {
      let fields: Record<string, string>;
      try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
      const providedCsrf = c.req.raw.headers.get('x-csrf-token') ?? fields.csrf;
      if (!verifyCsrfToken(active.csrfToken, providedCsrf)) {
        return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      }
      deps.onSessionRevoked(active.sessionId);
    }
    const clearSession = await deps.authService.logout(rawToken);
    const clearCsrf = buildCsrfCookie('', deps.publicOrigin, 0);
    if (jsonMode) {
      const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      headers.append('Set-Cookie', clearSession);
      headers.append('Set-Cookie', clearCsrf);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    }
    return redirectResponse('/auth/login', 303, [clearSession, clearCsrf]);
  }
  return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, { 'Cache-Control': 'no-store' });
}

function sanitizeAuthSession(session: CloudAuthSession) {
  return {
    user: { id: session.userId, email: session.email, displayName: session.displayName, role: session.role },
    workspace: { id: session.workspaceId, name: session.workspaceName, kind: session.workspaceKind },
    csrfToken: session.csrfToken,
  };
}
