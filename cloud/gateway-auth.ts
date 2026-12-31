import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { httpOrigin } from '../server/request-guard.ts';
import {
  ipMatchesTrustedProxy,
  normalizeIpAddress,
  parseTrustedProxyCidr,
  type ParsedIpCidr,
} from './config.ts';
import {
  renderLoginPage,
  renderResetPage,
  renderSignupPage,
  resolveAuthLocale,
  safeNextPath,
  sanitizeInviteCode,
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

interface WindowEntry {
  timestamps: number[];
  expiresAt: number;
}

export class SlidingWindowLimiter {
  private readonly windows = new Map<string, WindowEntry>();
  private readonly maxKeys: number;

  constructor(maxKeys = 4096) {
    this.maxKeys = maxKeys;
  }

  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    if (limit <= 0) {
      this.windows.delete(key);
      return false;
    }
    const cutoff = now - windowMs;
    const existing = this.windows.get(key);
    const timestamps = existing ? existing.timestamps.filter((t) => t > cutoff) : [];
    if (!existing && this.windows.size >= this.maxKeys) {
      this.prune(now);
      if (this.windows.size >= this.maxKeys) {
        const oldest = this.windows.keys().next().value;
        if (oldest !== undefined) this.windows.delete(oldest);
      }
    }
    if (timestamps.length >= limit) {
      if (timestamps.length > 0) {
        // Refresh insertion order so LRU eviction drops idle buckets before hot limited ones.
        this.windows.delete(key);
        this.windows.set(key, { timestamps, expiresAt: this.maxTimestamp(timestamps) + windowMs });
      } else {
        this.windows.delete(key);
      }
      return false;
    }
    timestamps.push(now);
    this.windows.delete(key);
    this.windows.set(key, { timestamps, expiresAt: this.maxTimestamp(timestamps) + windowMs });
    return true;
  }

  private prune(now: number): void {
    for (const [k, entry] of this.windows) {
      if (entry.expiresAt <= now) {
        this.windows.delete(k);
      }
    }
  }

  private maxTimestamp(timestamps: readonly number[]): number {
    let max = -Infinity;
    for (const ts of timestamps) {
      if (ts > max) max = ts;
    }
    return max;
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
const AUTH_DRAFT_COOKIE = 'opentv_auth_draft';
const AUTH_OTP_COOLDOWN_SEC = 60;

function generateCspNonce(): string {
  return randomBytes(16).toString('base64');
}

interface AuthDraft {
  inviteCode?: string;
  displayName?: string;
  email?: string;
  sentAt?: number;
}

function buildAuthDraftCookie(draft: AuthDraft, publicOrigin: string, maxAgeSec = 600): string {
  const secure = publicOrigin.startsWith('https://') ? '; Secure' : '';
  const payload = Buffer.from(JSON.stringify({
    inviteCode: (draft.inviteCode ?? '').slice(0, 64),
    displayName: (draft.displayName ?? '').slice(0, 64),
    email: (draft.email ?? '').slice(0, 254),
    ...(typeof draft.sentAt === 'number' ? { sentAt: draft.sentAt } : {}),
  }), 'utf8').toString('base64url');
  return `${AUTH_DRAFT_COOKIE}=${payload}; HttpOnly${secure}; SameSite=Lax; Path=/auth; Max-Age=${maxAgeSec}`;
}

function clearAuthDraftCookie(publicOrigin: string): string {
  const secure = publicOrigin.startsWith('https://') ? '; Secure' : '';
  return `${AUTH_DRAFT_COOKIE}=; HttpOnly${secure}; SameSite=Lax; Path=/auth; Max-Age=0`;
}

function readAuthDraftCookie(cookieHeader: string | null | undefined): AuthDraft | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0 || part.slice(0, idx).trim() !== AUTH_DRAFT_COOKIE) continue;
    const raw = part.slice(idx + 1).trim();
    if (!raw || raw.length > 2048) return undefined;
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
      return {
        inviteCode: typeof parsed.inviteCode === 'string' ? parsed.inviteCode.slice(0, 64) : undefined,
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName.slice(0, 64) : undefined,
        email: typeof parsed.email === 'string' ? parsed.email.slice(0, 254) : undefined,
        sentAt: typeof parsed.sentAt === 'number' && Number.isFinite(parsed.sentAt) ? parsed.sentAt : undefined,
      };
    } catch {
      // fail-open: ignore corrupted auth draft cookie and render blank inputs.
      return undefined;
    }
  }
  return undefined;
}

function remainingCooldownSec(sentAt: number | undefined): number {
  if (typeof sentAt !== 'number') return 0;
  const left = Math.ceil((sentAt + 60_000 - Date.now()) / 1000);
  return left > 0 ? Math.min(left, 60) : 0;
}

class AuthBodyTooLargeError extends Error {}

const trustedProxyCache = new WeakMap<readonly string[], readonly ParsedIpCidr[]>();

function compileTrustedProxies(trustedProxyIps: readonly string[] | undefined): readonly ParsedIpCidr[] {
  if (!trustedProxyIps || trustedProxyIps.length === 0) return [];
  const cached = trustedProxyCache.get(trustedProxyIps);
  if (cached) return cached;
  const parsed: ParsedIpCidr[] = [];
  for (const entry of trustedProxyIps) {
    const cidr = parseTrustedProxyCidr(entry);
    if (cidr) parsed.push(cidr);
  }
  trustedProxyCache.set(trustedProxyIps, parsed);
  return parsed;
}

function isLoopbackAddr(raw: string | undefined): boolean {
  if (!raw) return false;
  const addr = normalizeIpAddress(raw);
  return addr === '127.0.0.1' || addr === '::1';
}

export function extractClientIp(
  req: Request,
  socketRemoteAddr?: string,
  trustedProxyIps?: readonly string[],
): string {
  const normalizedSocket = socketRemoteAddr ? normalizeIpAddress(socketRemoteAddr) : '';
  const compiled = compileTrustedProxies(trustedProxyIps);
  const isTrustedHop = (addr: string): boolean => isLoopbackAddr(addr) || ipMatchesTrustedProxy(addr, compiled);
  // Only trust forwarded IP headers from a loopback peer or a configured trusted proxy CIDR.
  if (normalizedSocket && isTrustedHop(normalizedSocket)) {
    const realIp = req.headers.get('x-real-ip')?.trim();
    if (realIp) return normalizeIpAddress(realIp) || realIp;
    const xffRaw = req.headers.get('x-forwarded-for');
    if (xffRaw) {
      const hops = xffRaw.split(',').map((part) => part.trim()).filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i -= 1) {
        const hop = normalizeIpAddress(hops[i]) || hops[i];
        if (!isTrustedHop(hop)) return hop;
      }
    }
  }
  return normalizedSocket || 'unknown';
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

function htmlResponse(body: string, status: number, cookies: string[] = [], cspNonce?: string): Response {
  const csp = cspNonce
    ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${cspNonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
    : "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': csp,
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
    return htmlResponse(renderLoginPage({ locale: pickLocale(c), csrfToken: token, nextPath, resetSuccess: c.req.query('reset') === '1' }), 200, setCookie);
  }
  if (pathname === '/auth/signup' && method === 'GET') {
    const { token, setCookie } = ensureCsrf();
    const draft = readAuthDraftCookie(c.req.raw.headers.get('cookie'));
    const sent = c.req.query('sent') === '1';
    const queryInvite = sanitizeInviteCode(c.req.query('invite'));
    const cspNonce = generateCspNonce();
    return htmlResponse(renderSignupPage({
      locale: pickLocale(c),
      csrfToken: token,
      nextPath,
      sent,
      cooldownSec: sent ? remainingCooldownSec(draft?.sentAt) : 0,
      cspNonce,
      prefill: { ...draft, ...(queryInvite ? { inviteCode: queryInvite } : {}) },
    }), 200, setCookie, cspNonce);
  }
  if (pathname === '/auth/reset' && method === 'GET') {
    const { token, setCookie } = ensureCsrf();
    const draft = readAuthDraftCookie(c.req.raw.headers.get('cookie'));
    const sent = c.req.query('sent') === '1';
    const cspNonce = generateCspNonce();
    return htmlResponse(renderResetPage({
      locale: pickLocale(c),
      csrfToken: token,
      nextPath,
      sent,
      cooldownSec: sent ? remainingCooldownSec(draft?.sentAt) : 0,
      cspNonce,
      prefillEmail: draft?.email,
    }), 200, setCookie, cspNonce);
  }
  if (pathname === '/auth/reset/otp' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      if (jsonMode) return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID', cspNonce, prefillEmail: fields.email }), 403, csrfCookie, cspNonce);
    }
    const ip = deps.getClientIp(c);
    if (!deps.otpLimiter.allow(`rotp:${ip}`, 10, 60_000)) {
      if (jsonMode) return c.json({ error: 'Too many verification requests', code: 'OTP_RATE_LIMIT' }, 429, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'OTP_RATE_LIMIT', cspNonce, prefillEmail: fields.email }), 429, csrfCookie, cspNonce);
    }
    try {
      await deps.authService.requestOtp({ email: fields.email ?? '', purpose: 'reset_password', requesterIp: ip, locale });
      if (jsonMode) return c.json({ ok: true, cooldownSec: AUTH_OTP_COOLDOWN_SEC }, 200, { 'Cache-Control': 'no-store' });
      const draftCookie = buildAuthDraftCookie({ email: fields.email, sentAt: Date.now() }, deps.publicOrigin);
      return redirectResponse(`/auth/reset?lang=${locale}&sent=1&next=${encodeURIComponent(targetNext)}`, 303, [...csrfCookie, draftCookie]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Failed to send code', code }, status as 400, { 'Cache-Control': 'no-store' });
      const draftCookie = buildAuthDraftCookie({ email: fields.email }, deps.publicOrigin);
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: code, cspNonce, prefillEmail: fields.email }), status, [...csrfCookie, draftCookie], cspNonce);
    }
  }
  if (pathname === '/auth/reset' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      if (jsonMode) return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID', cspNonce, prefillEmail: fields.email }), 403, csrfCookie, cspNonce);
    }
    const ip = deps.getClientIp(c);
    if (!deps.loginLimiter.allow(`rst1m:${ip}`, 10, 60_000) || !deps.loginLimiter.allow(`rst15m:${ip}`, 30, 900_000)) {
      if (jsonMode) return c.json({ error: 'Too many reset attempts', code: 'RATE_LIMITED' }, 429, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'RATE_LIMITED', cspNonce, prefillEmail: fields.email }), 429, csrfCookie, cspNonce);
    }
    try {
      const result = await deps.authService.resetPassword({
        email: fields.email ?? '',
        otpCode: fields.otpCode ?? '',
        newPassword: fields.password ?? '',
      });
      for (const sid of result.revokedSessions) deps.onSessionRevoked(sid);
      const clearSession = await deps.authService.logout(undefined);
      const clearCsrf = buildCsrfCookie('', deps.publicOrigin, 0);
      const clearDraft = clearAuthDraftCookie(deps.publicOrigin);
      if (jsonMode) {
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        headers.append('Set-Cookie', clearSession);
        headers.append('Set-Cookie', clearCsrf);
        headers.append('Set-Cookie', clearDraft);
        return new Response(JSON.stringify({ ok: true, revokedSessions: result.revokedSessions.length }), { status: 200, headers });
      }
      return redirectResponse(`/auth/login?lang=${locale}&reset=1&next=${encodeURIComponent(targetNext)}`, 303, [clearSession, clearCsrf, clearDraft]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Reset failed', code }, status as 400, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderResetPage({ locale, csrfToken, nextPath: targetNext, errorCode: code, cspNonce, prefillEmail: fields.email }), status, csrfCookie, cspNonce);
    }
  }
  if (pathname === '/auth/otp' && method === 'POST') {
    let fields: Record<string, string>;
    try { fields = await readBodyFields(c.req.raw); } catch (err) { if (err instanceof AuthBodyTooLargeError) return c.json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 413, { 'Cache-Control': 'no-store' }); throw err; }
    const jsonMode = wantsJson(c.req.raw);
    const targetNext = safeNextPath(fields.next ?? nextRaw, deps.publicOrigin);
    const locale = pickLocale(c, fields.lang);
    const csrfToken = existingCsrf ?? generateCsrfToken();
    const csrfCookie = existingCsrf ? [] : [buildCsrfCookie(csrfToken, deps.publicOrigin)];
    const prefill = { inviteCode: fields.inviteCode, displayName: fields.displayName, email: fields.email };
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins) || !verifyCsrfToken(existingCsrf, fields.csrf ?? c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      if (jsonMode) return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID', cspNonce, prefill }), 403, csrfCookie, cspNonce);
    }
    const ip = deps.getClientIp(c);
    if (!deps.otpLimiter.allow(`otp:${ip}`, 10, 60_000)) {
      if (jsonMode) return c.json({ error: 'Too many verification requests', code: 'OTP_RATE_LIMIT' }, 429, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'OTP_RATE_LIMIT', cspNonce, prefill }), 429, csrfCookie, cspNonce);
    }
    try {
      await deps.authService.requestOtp({ email: fields.email ?? '', purpose: 'signup', inviteCode: fields.inviteCode ?? '', requesterIp: ip, locale });
      if (jsonMode) return c.json({ ok: true, cooldownSec: AUTH_OTP_COOLDOWN_SEC }, 200, { 'Cache-Control': 'no-store' });
      const draftCookie = buildAuthDraftCookie({ ...prefill, sentAt: Date.now() }, deps.publicOrigin);
      return redirectResponse(`/auth/signup?lang=${locale}&sent=1&next=${encodeURIComponent(targetNext)}`, 303, [...csrfCookie, draftCookie]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Failed to send code', code }, status as 400, { 'Cache-Control': 'no-store' });
      const draftCookie = buildAuthDraftCookie(prefill, deps.publicOrigin);
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: code, cspNonce, prefill }), status, [...csrfCookie, draftCookie], cspNonce);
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
      if (jsonMode) return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'CSRF_INVALID', cspNonce }), 403, csrfCookie, cspNonce);
    }
    const ip = deps.getClientIp(c);
    if (!deps.signupLimiter.allow(`su1m:${ip}`, 10, 60_000) || !deps.signupLimiter.allow(`su1h:${ip}`, 40, 3_600_000)) {
      if (jsonMode) return c.json({ error: 'Too many signup attempts', code: 'RATE_LIMITED' }, 429, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'RATE_LIMITED', cspNonce }), 429, csrfCookie, cspNonce);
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
      const clearDraft = clearAuthDraftCookie(deps.publicOrigin);
      if (jsonMode) {
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        headers.append('Set-Cookie', result.cookie);
        headers.append('Set-Cookie', clearCsrf);
        headers.append('Set-Cookie', clearDraft);
        return new Response(JSON.stringify({ ok: true, session: sanitizeAuthSession(result.session) }), { status: 201, headers });
      }
      return redirectResponse(targetNext, 303, [result.cookie, clearCsrf, clearDraft]);
    } catch (error) {
      const code = error instanceof CloudAuthError ? error.code : 'INTERNAL';
      const status = error instanceof CloudAuthError ? error.status : 500;
      const prefill = { inviteCode: fields.inviteCode, displayName: fields.displayName, email: fields.email };
      if (jsonMode) return c.json({ error: error instanceof CloudAuthError ? error.message : 'Signup failed', code }, status as 400, { 'Cache-Control': 'no-store' });
      const cspNonce = generateCspNonce();
      return htmlResponse(renderSignupPage({ locale, csrfToken, nextPath: targetNext, errorCode: code, cspNonce, prefill }), status, csrfCookie, cspNonce);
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
        : htmlResponse(renderLoginPage({ locale, csrfToken, nextPath: targetNext, errorCode: 'RATE_LIMITED' }), 429, csrfCookie);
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
