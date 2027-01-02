import { readHomePlacements } from './homePlacements.ts';
import type { Locale } from '../i18n/locale.ts';
import { BRAND } from '../../../shared/brand.ts';
import { productApiPrefix, type AuthFailure, type SessionAccount } from '@opendesignai/contracts';
import { shellFetch, type ShellSdk } from '@opendesignai/shell-sdk';
import { hostedApiPrefix, standaloneApiPrefix } from '../../../shared/api-prefix.ts';
import { localStartupRead, waitForProxyOrAbort } from '../../../shared/desktop-startup.ts';
import { abortJobRequests } from './job-poll.ts';

interface ApiMount {
  manifest: { name: string };
  sdk: Pick<ShellSdk, 'fetch' | 'session'>;
  account?: SessionAccount;
}

type SessionListener = (event: 'reset' | 'dispose') => void;

interface HostedApi {
  send: typeof shellFetch;
  session: ShellSdk['session'];
  requests: AbortController;
  paused: boolean;
  streams: Set<SessionListener>;
}

// undefined means standalone. null keeps late callbacks from reaching the
// shell's /api between teardown and the next hosted mount.
let mounted: HostedApi | null | undefined;

export function isApiMounted(): boolean {
  return !!mounted;
}

function needsLogin(account?: SessionAccount) {
  return account?.state === 'reauth-required' || (account?.state === 'signed-out' && !account.guestMode);
}

// Called by mount after connectShell(ctx.bridge), before rendering the product.
// Unmount the React root and stop the store before calling the returned disposer.
export function mountApi({ manifest, sdk, account }: ApiMount): () => void {
  if (mounted) throw new Error(`${BRAND.displayName} API already mounted`);
  const prefix = productApiPrefix(manifest.name);
  if (prefix !== hostedApiPrefix) throw new Error(`Unexpected ${BRAND.displayName} product name`);
  const host: HostedApi = {
    send: sdk.fetch ?? shellFetch, session: sdk.session,
    requests: new AbortController(), paused: needsLogin(account), streams: new Set(),
  };
  const off = sdk.session.on('accountChanged', (next) => {
    if (mounted !== host) return;
    const previous = host.requests;
    host.requests = new AbortController();
    host.paused = needsLogin(next);
    // Also stop polling between HTTP requests, before the next account can issue a read.
    abortJobRequests();
    previous.abort();
    host.streams.forEach(listener => listener('reset'));
  });
  mounted = host;
  return () => {
    if (mounted !== host) return;
    mounted = null;
    off();
    abortJobRequests();
    host.requests.abort();
    host.streams.forEach(listener => listener('dispose'));
    host.streams.clear();
  };
}

export function apiUrl(path = ''): string {
  const prefix = mounted === undefined ? standaloneApiPrefix : hostedApiPrefix;
  for (const base of [hostedApiPrefix, standaloneApiPrefix]) {
    if (path.startsWith(base) && /^[/?#]?$/.test(path.charAt(base.length))) {
      path = path.slice(base.length);
      break;
    }
  }
  return path && !/^[/?#]/.test(path) ? prefix + '/' + path : prefix + path;
}

// A rejected operation does not necessarily mean the session expired. The
// shell may keep the same account (including a guest) without emitting an event.
async function reportFailure(host: HostedApi, failure: AuthFailure): Promise<void> {
  const generation = host.requests.signal;
  const result = await host.session.reportAuthFailure(failure);
  if (generation.aborted || !result.ok || !result.data.handled || host.paused) return;
  if (failure.status !== 401 || failure.code?.toLowerCase() === 'auth_unavailable' ||
      result.data.kind === 'auth_unavailable') return;
  const account = await host.session.getAccount();
  if (generation.aborted || !account.ok || !needsLogin(account.data) || host.paused) return;
  host.paused = true;
  host.streams.forEach(listener => listener('reset'));
}

declare const __OPENTV_MOUNTED__: boolean;
const mountedBuild = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
const standaloneFetch = (url: string, init?: RequestInit) => fetch(url, init);
// Public CMS files live outside both API prefixes. Never route these
// requests through the host with the user's signed-in session.
export function fetchHomePlacements(language: Locale, signal: AbortSignal) {
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.prismOff !== undefined) {
    return Promise.resolve(undefined);
  }
  return readHomePlacements(language, signal, standaloneFetch);
}

let pendingProxy: Promise<void> | undefined;
let waitForProxy = !mountedBuild && typeof document !== 'undefined' && document.documentElement?.dataset?.proxyPending !== undefined;
let cloudAuthRedirecting = false;
let cloudLogoutSuppressed = false;
let cloudAuthCleanup: (() => void) | undefined;
let cloudAuthBaseCleanup: (() => void) | undefined;
let cloudCsrfToken: string | undefined;
let cloudCsrfGen = 0;
let cloudCsrfFlight: Promise<{ csrfToken?: string; authRedirectRes?: Response }> | undefined;

export function isCloudDomMarker(): boolean {
  return !mountedBuild && typeof document !== 'undefined' && document.documentElement?.dataset?.opentvCloud === '1';
}

export function suppressCloudAuthRedirect(): void {
  if (!mountedBuild) cloudLogoutSuppressed = true;
}

export function registerCloudAuthCleanup(fn: (() => void) | undefined): () => void {
  if (mountedBuild) return () => {};
  cloudAuthCleanup = fn;
  if (!fn) return () => {};
  return () => { if (cloudAuthCleanup === fn) cloudAuthCleanup = undefined; };
}

export function registerCloudAuthBaseCleanup(fn: (() => void) | undefined): void {
  if (!mountedBuild) cloudAuthBaseCleanup = fn;
}

export function hasCloudAuthCleanup(): boolean {
  return !mountedBuild && Boolean(cloudAuthCleanup || cloudAuthBaseCleanup);
}

export function setCloudCsrfToken(token: string | undefined): void {
  if (!mountedBuild) {
    cloudCsrfGen += 1;
    cloudCsrfFlight = undefined;
    cloudCsrfToken = token;
  }
}

export function withCloudIdempotency(init?: RequestInit): RequestInit | undefined {
  if (!isCloudDomMarker()) return init;
  const headers = new Headers(init?.headers);
  if (!headers.has('Idempotency-Key') && typeof globalThis.crypto?.randomUUID === 'function') {
    headers.set('Idempotency-Key', globalThis.crypto.randomUUID());
  }
  return { ...init, headers: Object.fromEntries(headers) };
}

export function isPublicCloudReviewPath(normPath: string): boolean {
  return !normPath.includes('..') && !/%2e|%2f|%5c|\\/i.test(normPath) &&
    /^\/cloud\/public\/reviews\/[^/?#]+(?:\/(?:comments|status))?$/.test(normPath);
}

export function shouldRedirectCloudAuth(status: number, code: unknown, pathname: string): boolean {
  return status === 401 && code === 'cloud_auth_required' && !pathname.startsWith('/auth/');
}

export function resetCloudAuthRedirectForTest(): void {
  cloudAuthRedirecting = false;
  cloudLogoutSuppressed = false;
  cloudAuthCleanup = undefined;
  cloudAuthBaseCleanup = undefined;
  cloudCsrfGen += 1;
  cloudCsrfToken = undefined;
  cloudCsrfFlight = undefined;
}

export async function postCloudLogout(csrfToken?: string): Promise<Response> {
  if (mountedBuild) return new Response(null, { status: 204 });
  return standaloneFetch('/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
  });
}

function redirectToCloudLogin(): void {
  if (mountedBuild || cloudAuthRedirecting || cloudLogoutSuppressed || typeof window === 'undefined') return;
  cloudAuthRedirecting = true;
  abortJobRequests();
  try {
    (cloudAuthCleanup ?? cloudAuthBaseCleanup)?.();
  } catch {
    // fail-open: never block redirecting an expired cloud session to login.
  }
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.assign(`/auth/login?next=${encodeURIComponent(next)}`);
}

function extractHostedAuthCode(body: unknown): string | undefined {
  const record = typeof body === 'object' && body !== null ? (body as { code?: unknown; error?: unknown }) : undefined;
  const errField = record?.error;
  const rawCode = record?.code ?? (typeof errField === 'object' && errField !== null ? (errField as { code?: unknown }).code : errField);
  return typeof rawCode === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(rawCode) ? rawCode : undefined;
}

export async function ensureCloudCsrfToken(
  signal?: AbortSignal,
): Promise<{ csrfToken?: string; authRedirectRes?: Response }> {
  if (mounted !== undefined || mountedBuild || !isCloudDomMarker()) return {};
  if (cloudCsrfToken) return { csrfToken: cloudCsrfToken };
  if (!cloudCsrfFlight) {
    const gen = cloudCsrfGen;
    const flight: Promise<{ csrfToken?: string; authRedirectRes?: Response }> = standaloneFetch(apiUrl('/cloud/session'), { cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 401) {
          const body = await r.clone().json().catch(() => {
            // fail-open: treat non-JSON 401 session response as non-cloud-auth error.
            return null;
          }) as { code?: unknown } | null;
          const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
          if (gen === cloudCsrfGen && shouldRedirectCloudAuth(401, body?.code, pathname)) {
            redirectToCloudLogin();
            return { authRedirectRes: r };
          }
          return {};
        }
        if (!r.ok) return {};
        const d = await r.json().catch(() => {
          // fail-open: treat non-JSON session response as missing CSRF token.
          return null;
        }) as { csrfToken?: unknown } | null;
        if (gen === cloudCsrfGen && !cloudLogoutSuppressed && typeof d?.csrfToken === 'string' && d.csrfToken.length > 0) {
          cloudCsrfToken = d.csrfToken;
          return { csrfToken: cloudCsrfToken };
        }
        return {};
      })
      .catch(() => ({})) // fail-open: let server reject missing CSRF token cleanly instead of throwing before dispatch.
      .finally(() => { if (cloudCsrfFlight === flight) cloudCsrfFlight = undefined; });
    cloudCsrfFlight = flight;
  }
  const boot = await cloudCsrfFlight;
  signal?.throwIfAborted();
  return boot;
}

export function handleCloudAuthFailure(status: number, body: unknown): boolean {
  const host = mounted;
  if (host !== undefined) {
    if (host !== null && (status === 401 || status === 503)) {
      const code = extractHostedAuthCode(body);
      if ((status === 401 && code?.toLowerCase() !== 'byok_auth_failed') || code?.toLowerCase() === 'auth_unavailable') {
        void reportFailure(host, { status, ...(code ? { code } : {}) }).catch(() => {
          // fail-open: preserve the original HTTP error even when shell reporting fails.
        });
      }
    }
    return false;
  }
  if (mountedBuild || !isCloudDomMarker() || status !== 401) return false;
  const code = typeof body === 'object' && body !== null && 'code' in body
    ? (body as { code?: unknown }).code
    : undefined;
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  if (shouldRedirectCloudAuth(status, code, pathname)) {
    // Never replay writes or redirect on provider 401 / 402 / 503.
    redirectToCloudLogin();
    return true;
  }
  return false;
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const host = mounted;
  const url = apiUrl(path);
  if (host === undefined) {
    // Pending background reads could otherwise occupy every Chromium HTTP/1
    // connection before the project, its JS chunks or the orb can load.
    if (!mountedBuild && waitForProxy && (!init?.method || init.method === 'GET') &&
        !localStartupRead(url.slice(standaloneApiPrefix.length).split('?')[0])) {
      pendingProxy ??= standaloneFetch(apiUrl('/health?media=0&waitForProxy=1'), { cache: 'no-store' })
        .then(response => response.body?.cancel())
        .catch(() => { /* fail-open: the server still gates every remote operation */ })
        .finally(() => { waitForProxy = false; });
      await waitForProxyOrAbort(pendingProxy, init?.signal);
      init?.signal?.throwIfAborted();
    }
    let nextInit = init;
    const normPath = url.slice(standaloneApiPrefix.length).split('?')[0];
    const isPublicReview = !mountedBuild && isCloudDomMarker() && isPublicCloudReviewPath(normPath);
    if (!mountedBuild && isCloudDomMarker() && !isPublicReview && init?.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method.toUpperCase())) {
      if (!cloudCsrfToken && normPath !== '/cloud/session') {
        const boot = await ensureCloudCsrfToken(init?.signal ?? undefined);
        if (boot.authRedirectRes) return boot.authRedirectRes.clone();
      }
      if (cloudCsrfToken) {
        const h = new Headers(init.headers);
        if (!h.has('X-CSRF-Token')) h.set('X-CSRF-Token', cloudCsrfToken);
        nextInit = { ...init, headers: h };
      }
    }
    const response = await standaloneFetch(url, nextInit);
    if (!mountedBuild && isCloudDomMarker() && !isPublicReview && response.status === 401) {
      // fail-open: treat non-JSON 401 bodies as non-cloud-auth errors (never redirect blindly).
      const body = await response.clone().json().catch(() => null);
      handleCloudAuthFailure(response.status, body);
    }
    return response;
  }
  if (host === null) throw new DOMException(`${BRAND.displayName} API unmounted`, 'AbortError');
  const signal = init?.signal ? AbortSignal.any([host.requests.signal, init.signal]) : host.requests.signal;
  signal.throwIfAborted();
  const response = await host.send(url, {
    ...init, signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
  });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 503) {
    const body = await response.clone().json().catch(() => null); // fail-open: treat non-JSON 401/503 body as missing auth code
    signal.throwIfAborted();
    // Only pass machine codes across the bridge, never a free-form error message.
    const code = extractHostedAuthCode(body);
    if ((response.status === 401 && code?.toLowerCase() !== 'byok_auth_failed') || code?.toLowerCase() === 'auth_unavailable') {
      // Return the original failure even when the shell is unavailable. Never replay writes.
      void reportFailure(host, { status: response.status, ...(code ? { code } : {}) }).catch(() => {}); // fail-open: preserve original HTTP response when shell reporting fails
    }
  }
  return response;
}

export function watchApiSession(listener: SessionListener): (() => void) | null {
  const host = mounted;
  if (host === null) return null;
  host?.streams.add(listener);
  return () => host?.streams.delete(listener);
}

export function canOpenEvents(): boolean {
  return mounted !== null && !mounted?.paused;
}

export function productMediaUrl(path: string): string {
  return isApiMounted() && /^\/(covers|stills)\//.test(path) ? apiUrl(path) : path;
}
