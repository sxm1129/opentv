import type { LookupAddress } from 'node:dns';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  assertPublicUrlSyntax,
  envProxyForUrl,
  isBlockedHostname,
  isIpBlocked,
  resolveAndValidatePublicUrl,
  type DnsResolver,
  type UrlPolicy,
} from '../net/public-ip.ts';
import { proxyOptions } from './compatible-proxy.ts';

export const SAFE_DOWNLOAD_LIMITS = {
  schema: 2 * 1024 * 1024,
  image: 50 * 1024 * 1024,
  audio: 100 * 1024 * 1024,
  video: 500 * 1024 * 1024,
  error: 64 * 1024,
  idleMs: 120_000,
} as const;

export type SafeDownloadCode =
  | 'UNSAFE_URL'
  | 'TOO_MANY_REDIRECTS'
  | 'MEDIA_TOO_LARGE'
  | 'DOWNLOAD_TIMEOUT'
  | 'HTTP_ERROR';

export class SafeDownloadError extends Error {
  readonly status: number;
  readonly code: SafeDownloadCode;
  readonly safeDetail: string;
  constructor(status: number, code: SafeDownloadCode, message: string, safeDetail = '') {
    super(message);
    this.name = 'SafeDownloadError';
    this.status = status;
    this.code = code;
    this.safeDetail = safeDetail;
  }
}

export type SafeFetchInit = RequestInit & { dispatcher?: unknown };
export type SafeFetch = (input: string | URL, init?: SafeFetchInit) => Promise<Response>;

export interface SafeDownloadOptions {
  policy?: UrlPolicy;
  allowedOrigin?: string;
  allowedOrigins?: readonly string[];
  allowNonStandardLowPorts?: boolean;
  /** Headers forwarded to every validated hop. */
  headers?: Record<string, string>;
  /** Secret headers sent only when target.origin === authOrigin. */
  authOrigin?: string;
  authHeaders?: Record<string, string>;
  maxBytes?: number;
  errorMaxBytes?: number;
  idleMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  /** Caller-supplied environment snapshot (used for NODE_USE_ENV_PROXY / NO_PROXY). */
  env?: NodeJS.ProcessEnv;
  /** Optional shared proxy dispatcher (caller retains ownership and lifecycle). */
  proxyDispatcher?: unknown;
  /** Optional fetch override (skips creating ad-hoc undici dispatchers when provided). */
  request?: SafeFetch;
  /** Optional DNS resolver override for deterministic tests. */
  resolve?: DnsResolver;
}

export interface SafeDownloadResult {
  buffer: Buffer;
  mimeType: string;
  finalUrl: string;
  status: number;
  headers: Headers;
}

const DEFAULT_SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key']);

async function cancelBodySafely(response: Response): Promise<void> {
  if (!response.body || response.bodyUsed) return;
  try {
    await response.body.cancel();
  } catch (error) {
    console.warn('[safe-download] body cancel failed:', error instanceof Error ? error.name : 'unknown');
  }
}

function buildHopHeaders(
  target: URL,
  baseHeaders: Record<string, string> | undefined,
  authOrigin: string | undefined,
  authHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  const isAuthOrigin = Boolean(authOrigin) && target.origin === authOrigin;
  if (baseHeaders) {
    for (const [key, value] of Object.entries(baseHeaders)) {
      if (!isAuthOrigin && DEFAULT_SECRET_HEADERS.has(key.toLowerCase())) continue;
      out[key] = value;
    }
  }
  if (isAuthOrigin && authHeaders) {
    for (const [key, value] of Object.entries(authHeaders)) {
      out[key] = value;
    }
  }
  return out;
}

function parsedContentLength(headers: Headers): number | undefined {
  const raw = headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

export async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  idleMs: number,
  callerSignal?: AbortSignal,
  truncateOnLimit = false,
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const idleController = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, idleController.signal]) : idleController.signal;
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    if (idleMs > 0) {
      timer = setTimeout(() => {
        idleController.abort(new SafeDownloadError(504, 'DOWNLOAD_TIMEOUT', 'Download timed out waiting for data.'));
      }, idleMs);
      timer.unref?.();
    }
  };
  const onAbort = () => {
    void reader.cancel(signal.reason).catch((error: unknown) => {
      console.warn('[safe-download] reader cancel failed:', error instanceof Error ? error.name : 'unknown');
    });
  };
  signal.addEventListener('abort', onAbort, { once: true });
  resetTimer();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      resetTimer();
      if (!value?.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        if (truncateOnLimit) {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(Buffer.from(value.subarray(0, remaining)));
            total += remaining;
          }
          await reader.cancel().catch((error: unknown) => {
            console.warn('[safe-download] error body cancel failed:', error instanceof Error ? error.name : 'unknown');
          });
          break;
        }
        await reader.cancel().catch((error: unknown) => {
          console.warn('[safe-download] limit cancel failed:', error instanceof Error ? error.name : 'unknown');
        });
        throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Download exceeded the ${maxBytes} byte limit.`);
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (idleController.signal.aborted && idleController.signal.reason instanceof SafeDownloadError) {
      throw idleController.signal.reason;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export function decodeBoundedBase64(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, '');
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const estimated = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
  if (estimated > maxBytes) {
    throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Encoded payload exceeded the ${maxBytes} byte limit.`);
  }
  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.byteLength > maxBytes) {
    throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Encoded payload exceeded the ${maxBytes} byte limit.`);
  }
  return buffer;
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

type UndiciModule = typeof import('undici');

/** Packaged sidecar chunks re-export undici as `{ default }` only. */
export function resolveUndiciNamespace(mod: UndiciModule | { default?: UndiciModule }): UndiciModule {
  const named = mod as UndiciModule;
  if (typeof named.ProxyAgent === 'function' && typeof named.Agent === 'function' && typeof named.Dispatcher1Wrapper === 'function') {
    return named;
  }
  const nested = (mod as { default?: UndiciModule }).default;
  if (nested && typeof nested.ProxyAgent === 'function' && typeof nested.Agent === 'function' && typeof nested.Dispatcher1Wrapper === 'function') {
    return nested;
  }
  throw new Error('Media download transport is unavailable.');
}

async function loadUndici(): Promise<UndiciModule> {
  return resolveUndiciNamespace(await import('undici'));
}

export async function createPinnedDispatcher(address: string, family: 4 | 6) {
  const { Agent, Dispatcher1Wrapper } = await loadUndici();
  const pinned: LookupAddress = { address, family };
  return new Dispatcher1Wrapper(new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === 'object' && options.all) {
          callback(null, [pinned]);
          return;
        }
        callback(null, address, family);
      },
    },
  }));
}

export async function createProxyDispatcher(proxyUri: string) {
  // Always use ProxyAgent for a hop classified as proxied so it can never fall back to kNoProxyAgent.
  const { Dispatcher1Wrapper, ProxyAgent } = await loadUndici();
  return new Dispatcher1Wrapper(new ProxyAgent({ uri: proxyUri }));
}

async function closeDispatcher(dispatcher: { close: () => Promise<void> } | undefined): Promise<void> {
  if (!dispatcher) return;
  try {
    await dispatcher.close();
  } catch (error) {
    console.warn('[safe-download] dispatcher close failed:', error instanceof Error ? error.name : 'unknown');
  }
}

export interface SafeDownloadFileResult {
  file: string;
  sizeBytes: number;
  mimeType: string;
  finalUrl: string;
  status: number;
  headers: Headers;
}

export async function writeStreamToFileWithLimit(
  body: ReadableStream<Uint8Array> | null,
  destTempPath: string,
  maxBytes: number,
  idleMs: number,
  callerSignal?: AbortSignal,
): Promise<number> {
  const idleController = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, idleController.signal]) : idleController.signal;
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    if (idleMs > 0) {
      timer = setTimeout(() => {
        idleController.abort(new SafeDownloadError(504, 'DOWNLOAD_TIMEOUT', 'Download timed out waiting for data.'));
      }, idleMs);
      timer.unref?.();
    }
  };
  const limiter = new Transform({
    transform(chunk, _enc, done) {
      resetTimer();
      total += chunk.length;
      if (total > maxBytes) {
        done(new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Download exceeded the ${maxBytes} byte limit.`));
        return;
      }
      done(null, chunk);
    },
  });
  resetTimer();
  try {
    if (!body) {
      await pipeline(Readable.from([]), createWriteStream(destTempPath, { flags: 'wx', mode: 0o600 }), { signal });
      return 0;
    }
    const input = Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
    await pipeline(input, limiter, createWriteStream(destTempPath, { flags: 'wx', mode: 0o600 }), { signal });
    return total;
  } catch (error) {
    // fail-open: unlink partial temp file without removing a pre-existing file on EEXIST.
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      await rm(destTempPath, { force: true }).catch(() => undefined);
    }
    if (idleController.signal.aborted && idleController.signal.reason instanceof SafeDownloadError) {
      throw idleController.signal.reason;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openSafeResponse(
  url: string,
  opts: SafeDownloadOptions,
  consume: (response: Response, targetUrl: URL, maxBytes: number, idleMs: number) => Promise<void>,
): Promise<void> {
  const maxBytes = opts.maxBytes ?? SAFE_DOWNLOAD_LIMITS.video;
  const errorMaxBytes = opts.errorMaxBytes ?? SAFE_DOWNLOAD_LIMITS.error;
  const idleMs = opts.idleMs ?? SAFE_DOWNLOAD_LIMITS.idleMs;
  const maxRedirects = opts.maxRedirects ?? 5;
  const makeUrlError = (reason: string) => new SafeDownloadError(400, 'UNSAFE_URL', `Unsafe download URL: ${reason}`);
  const fetchImpl: SafeFetch = opts.request ?? ((input, init) => fetch(input, init));
  const fallbackPolicy: UrlPolicy = opts.policy === 'public-https' ? 'public-https' : 'public-http-or-https';
  const effectiveEnv: NodeJS.ProcessEnv | undefined = opts.env !== undefined
    ? opts.env
    : proxyOptions
      ? {
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: proxyOptions.httpProxy,
          HTTPS_PROXY: proxyOptions.httpsProxy,
          NO_PROXY: proxyOptions.noProxy,
        }
      : undefined;
  let allowSameOrigin = opts.policy === 'same-origin-or-public';

  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    opts.signal?.throwIfAborted();
    const hopPolicy: UrlPolicy = allowSameOrigin ? 'same-origin-or-public' : fallbackPolicy;
    const syntax = assertPublicUrlSyntax(current, {
      policy: hopPolicy,
      allowedOrigin: opts.allowedOrigin,
      allowedOrigins: opts.allowedOrigins,
      allowNonStandardLowPorts: opts.allowNonStandardLowPorts,
      makeError: makeUrlError,
    });
    // Once a hop leaves allowedOrigin, later redirects can never pivot back into loopback.
    allowSameOrigin = syntax.sameOrigin;
    // Bypass corporate proxies only for loopback/LAN/internal same-origin endpoints.
    const isLocalSameOrigin = syntax.sameOrigin
      && (isBlockedHostname(syntax.host) || (isIP(syntax.host) !== 0 && isIpBlocked(syntax.host)));
    const activeProxy = isLocalSameOrigin ? undefined : envProxyForUrl(syntax.url, effectiveEnv);
    let targetUrl = syntax.url;
    let ownedDispatcher: { close: () => Promise<void> } | undefined;
    let dispatcher: unknown;

    const preBodyController = new AbortController();
    const preBodySignal = opts.signal
      ? AbortSignal.any([opts.signal, preBodyController.signal])
      : preBodyController.signal;
    const preBodyTimer = idleMs > 0
      ? setTimeout(() => {
          preBodyController.abort(new SafeDownloadError(504, 'DOWNLOAD_TIMEOUT', 'Download timed out waiting for response headers.'));
        }, idleMs)
      : undefined;
    preBodyTimer?.unref?.();

    try {
      if (activeProxy) {
        // Keep hostname in proxy CONNECT so corporate proxies handle DNS and egress policy.
        if (opts.proxyDispatcher) {
          dispatcher = opts.proxyDispatcher;
        } else if (!opts.request) {
          const created = await createProxyDispatcher(activeProxy);
          ownedDispatcher = created;
          dispatcher = created;
        }
      } else if (!syntax.sameOrigin) {
        const resolved = await raceAbort(resolveAndValidatePublicUrl(current, {
          policy: hopPolicy,
          allowedOrigin: opts.allowedOrigin,
          allowedOrigins: opts.allowedOrigins,
          allowNonStandardLowPorts: opts.allowNonStandardLowPorts,
          makeError: makeUrlError,
          resolve: opts.resolve,
        }), preBodySignal);
        targetUrl = resolved.url;
        if (!opts.request && resolved.address && resolved.family) {
          const created = await createPinnedDispatcher(resolved.address, resolved.family);
          ownedDispatcher = created;
          dispatcher = created;
        }
      }

      const headers = buildHopHeaders(targetUrl, opts.headers, opts.authOrigin, opts.authHeaders);
      let response: Response;
      try {
        response = await fetchImpl(targetUrl.href, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: preBodySignal,
          ...(dispatcher !== undefined ? { dispatcher } : {}),
        });
      } finally {
        if (preBodyTimer) clearTimeout(preBodyTimer);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await cancelBodySafely(response);
        if (!location || hop >= maxRedirects) {
          throw new SafeDownloadError(
            400,
            hop >= maxRedirects ? 'TOO_MANY_REDIRECTS' : 'UNSAFE_URL',
            hop >= maxRedirects ? 'Too many redirects while downloading media.' : 'Redirect response is missing a Location header.',
          );
        }
        try {
          current = new URL(location, targetUrl).href;
        } catch {
          throw makeUrlError('Redirect Location URL is malformed.');
        }
        continue;
      }
      if (!response.ok) {
        const errBuf = await readStreamWithLimit(response.body, errorMaxBytes, idleMs, opts.signal, true);
        throw new SafeDownloadError(
          response.status,
          'HTTP_ERROR',
          `Download failed (HTTP ${response.status}).`,
          errBuf.toString('utf8'),
        );
      }
      const declared = parsedContentLength(response.headers);
      if (declared !== undefined && declared > maxBytes) {
        await cancelBodySafely(response);
        throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Download exceeded the ${maxBytes} byte limit.`);
      }
      await consume(response, targetUrl, maxBytes, idleMs);
      return;
    } catch (error) {
      if (preBodyController.signal.aborted && preBodyController.signal.reason instanceof SafeDownloadError) {
        throw preBodyController.signal.reason;
      }
      throw error;
    } finally {
      if (preBodyTimer) clearTimeout(preBodyTimer);
      await closeDispatcher(ownedDispatcher);
    }
  }
  throw new SafeDownloadError(400, 'TOO_MANY_REDIRECTS', 'Too many redirects while downloading media.');
}

export async function safeDownload(url: string, opts: SafeDownloadOptions = {}): Promise<SafeDownloadResult> {
  let result: SafeDownloadResult | undefined;
  await openSafeResponse(url, opts, async (response, targetUrl, maxBytes, idleMs) => {
    const buffer = await readStreamWithLimit(response.body, maxBytes, idleMs, opts.signal, false);
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    result = { buffer, mimeType, finalUrl: targetUrl.href, status: response.status, headers: response.headers };
  });
  return result!;
}

export async function safeDownloadToFile(
  url: string,
  destTempPath: string,
  opts: SafeDownloadOptions = {},
): Promise<SafeDownloadFileResult> {
  let result: SafeDownloadFileResult | undefined;
  await openSafeResponse(url, opts, async (response, targetUrl, maxBytes, idleMs) => {
    const sizeBytes = await writeStreamToFileWithLimit(response.body, destTempPath, maxBytes, idleMs, opts.signal);
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    result = { file: destTempPath, sizeBytes, mimeType, finalUrl: targetUrl.href, status: response.status, headers: response.headers };
  });
  return result!;
}

export async function safeDownloadMediaOutput(
  output: string,
  options: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    maxBytes?: number;
    policy?: UrlPolicy;
    allowedOrigin?: string;
    env?: NodeJS.ProcessEnv;
    request?: SafeFetch;
    resolve?: DnsResolver;
    fallbackMime?: (pathname: string) => string;
  } = {},
): Promise<{ buffer: Buffer; mimeType: string; sourceUrl?: string }> {
  const trimmed = output.trim();
  const dataComma = /^data:/i.test(trimmed) ? trimmed.indexOf(',') : -1;
  const dataHeader = dataComma > 5 ? /^data:([^;]+);base64$/i.exec(trimmed.slice(0, dataComma)) : null;
  if (dataHeader && dataComma + 1 < trimmed.length) {
    const mimeType = dataHeader[1].trim().toLowerCase();
    const defaultLimit = mimeType.startsWith('image/')
      ? SAFE_DOWNLOAD_LIMITS.image
      : mimeType.startsWith('audio/')
        ? SAFE_DOWNLOAD_LIMITS.audio
        : SAFE_DOWNLOAD_LIMITS.video;
    return {
      buffer: decodeBoundedBase64(trimmed.slice(dataComma + 1), options.maxBytes ?? defaultLimit),
      mimeType,
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const maxBytes = options.maxBytes ?? SAFE_DOWNLOAD_LIMITS.video;
    try {
      const timeoutSignal = AbortSignal.timeout(120_000);
      const res = await safeDownload(trimmed, {
        policy: options.policy ?? 'public-http-or-https',
        allowedOrigin: options.allowedOrigin,
        headers: options.headers,
        maxBytes,
        signal: options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal,
        env: options.env,
        request: options.request,
        resolve: options.resolve,
      });
      const mimeType = res.mimeType === 'application/octet-stream' && !res.headers.get('content-type') && options.fallbackMime
        ? options.fallbackMime(new URL(trimmed).pathname)
        : res.mimeType;
      return { buffer: res.buffer, mimeType, sourceUrl: trimmed };
    } catch (error) {
      if (error instanceof SafeDownloadError && error.code === 'HTTP_ERROR') {
        throw new Error(`Failed to download generated media (${error.status})`);
      }
      throw error;
    }
  }
  if (trimmed.length >= 64 && !/[^A-Za-z0-9+/=\s]/.test(trimmed)) {
    return { buffer: decodeBoundedBase64(trimmed, options.maxBytes ?? SAFE_DOWNLOAD_LIMITS.image), mimeType: 'image/png' };
  }
  throw new Error('Unsupported AtlasCloud media output format');
}

export async function safeDownloadMediaInput(
  input: string,
  options: {
    policy?: UrlPolicy;
    allowedOrigin?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    maxBytes: number;
    idleMs?: number;
    fallbackMime: string;
    resolve?: DnsResolver;
    request?: SafeFetch;
  },
): Promise<{ buffer: Buffer; mimeType: string; isDataUrl: boolean; sourceUrl?: string }> {
  const trimmed = input.trim();
  const dataComma = /^data:/i.test(trimmed) ? trimmed.indexOf(',') : -1;
  if (dataComma !== -1) {
    const dataHeader = dataComma > 5 ? /^data:([^;,]+);base64$/i.exec(trimmed.slice(0, dataComma)) : null;
    if (!dataHeader || dataComma + 1 >= trimmed.length) {
      throw new Error('Invalid data URL for media input.');
    }
    return {
      buffer: decodeBoundedBase64(trimmed.slice(dataComma + 1), options.maxBytes),
      mimeType: dataHeader[1].trim().toLowerCase(),
      isDataUrl: true,
    };
  }
  const res = await safeDownload(trimmed, {
    policy: options.policy ?? 'public-http-or-https',
    allowedOrigin: options.allowedOrigin,
    headers: options.headers,
    maxBytes: options.maxBytes,
    idleMs: options.idleMs ?? SAFE_DOWNLOAD_LIMITS.idleMs,
    signal: options.signal,
    resolve: options.resolve,
    request: options.request,
  });
  const hasMime = Boolean(res.headers.get('content-type')?.split(';')[0]?.trim());
  const mimeType = res.mimeType === 'application/octet-stream' && !hasMime ? options.fallbackMime : res.mimeType;
  return { buffer: res.buffer, mimeType, isDataUrl: false, sourceUrl: trimmed };
}
