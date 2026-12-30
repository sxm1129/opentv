const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/i;

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface CardRequestCheckInput {
  method?: string;
  headers?: HeaderMap;
}

export interface CardRequestCheckOptions {
  allowedMethod: 'GET' | 'POST';
  requireJsonContentType?: boolean;
}

export type CardRequestCheckResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

interface HeaderLookupResult {
  present: boolean;
  value: string | null;
}

function readSingleHeader(headers: HeaderMap | undefined, name: string): HeaderLookupResult {
  if (!headers) return { present: false, value: null };
  const target = name.toLowerCase();
  let found: HeaderLookupResult = { present: false, value: null };
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || raw === undefined) continue;
    if (found.present) return { present: true, value: null };
    if (typeof raw === 'string') {
      found = { present: true, value: raw };
    } else if (Array.isArray(raw)) {
      if (raw.length === 0) continue;
      if (raw.length > 1) return { present: true, value: null };
      found = { present: true, value: typeof raw[0] === 'string' ? raw[0] : null };
    } else {
      return { present: true, value: null };
    }
  }
  return found;
}

function parseLoopbackHostHeader(raw: string): URL | null {
  const trimmed = raw.trim();
  const match = LOOPBACK_HOST_HEADER_RE.exec(trimmed);
  if (!match) return null;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const candidate = `http://${trimmed}`;
  if (!URL.canParse(candidate)) return null;
  const parsed = new URL(candidate);
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed;
}

function parseLoopbackHttpUrl(raw: string, requireOriginOnly: boolean): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  if (!/^http:\/\//i.test(trimmed)) return null;
  if (requireOriginOnly) return parseLoopbackHostHeader(trimmed.slice(7));
  if (!URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  return parsed;
}

export function validateLocalCardRequest(
  req: CardRequestCheckInput,
  options: CardRequestCheckOptions,
): CardRequestCheckResult {
  if (req.method !== options.allowedMethod) {
    return { ok: false, status: 405, error: 'Method not allowed' };
  }

  const hostHeader = readSingleHeader(req.headers, 'host');
  const hostUrl = hostHeader.present && hostHeader.value !== null ? parseLoopbackHostHeader(hostHeader.value) : null;
  if (!hostUrl) {
    return { ok: false, status: 403, error: 'Forbidden host' };
  }

  const secFetchSite = readSingleHeader(req.headers, 'sec-fetch-site');
  if (secFetchSite.present) {
    const sfs = secFetchSite.value !== null ? secFetchSite.value.trim().toLowerCase() : '';
    const allowedGetNone = options.allowedMethod === 'GET' && sfs === 'none';
    if (!sfs || sfs === 'cross-site' || sfs === 'same-site' || (sfs !== 'same-origin' && !allowedGetNone)) {
      return { ok: false, status: 403, error: 'Forbidden fetch site' };
    }
  }

  const originHeader = readSingleHeader(req.headers, 'origin');
  if (originHeader.present) {
    const originUrl =
      originHeader.value !== null ? parseLoopbackHttpUrl(originHeader.value, true) : null;
    if (!originUrl || originUrl.host !== hostUrl.host) {
      return { ok: false, status: 403, error: 'Forbidden origin' };
    }
  } else {
    const refererHeader = readSingleHeader(req.headers, 'referer');
    if (refererHeader.present) {
      const refererUrl =
        refererHeader.value !== null ? parseLoopbackHttpUrl(refererHeader.value, false) : null;
      if (!refererUrl || refererUrl.host !== hostUrl.host) {
        return { ok: false, status: 403, error: 'Forbidden referer' };
      }
    }
  }

  if (options.requireJsonContentType) {
    const contentType = readSingleHeader(req.headers, 'content-type');
    const mediaType =
      contentType.present && contentType.value !== null
        ? (contentType.value.split(';', 1)[0]?.trim().toLowerCase() ?? '')
        : '';
    if (mediaType !== 'application/json') {
      return { ok: false, status: 415, error: 'Content-Type must be application/json' };
    }
  }

  return { ok: true };
}

export interface PendingCardEntryLike {
  id: string;
  resolve: (value: { cancelled?: boolean; payload?: Record<string, unknown> }) => void;
}

export function resolvePendingCardInteraction(
  pendingCards: Map<string, PendingCardEntryLike>,
  input: {
    callId?: string;
    cancelled?: boolean;
    payload?: Record<string, unknown>;
  },
): string | null {
  const directId = typeof input.callId === 'string' ? input.callId.trim() : '';
  if (!directId) return null;
  const entry = pendingCards.get(directId);
  if (!entry) return null;
  entry.resolve({ cancelled: Boolean(input.cancelled), payload: input.payload ?? {} });
  return entry.id;
}

export interface StudioMessageEventLike {
  origin?: unknown;
  source?: unknown;
}

export function isTrustedStudioMessage(
  event: StudioMessageEventLike,
  expectedOrigin: string,
  expectedSource?: unknown,
): boolean {
  if (typeof expectedOrigin !== 'string' || !expectedOrigin || expectedOrigin === 'null') {
    return false;
  }
  if (!parseLoopbackHttpUrl(expectedOrigin, true)) return false;
  if (typeof event.origin !== 'string' || !event.origin || event.origin === 'null') {
    return false;
  }
  if (event.origin !== expectedOrigin) return false;
  if (arguments.length >= 3) {
    return expectedSource !== null && expectedSource !== undefined && event.source === expectedSource;
  }
  return true;
}
