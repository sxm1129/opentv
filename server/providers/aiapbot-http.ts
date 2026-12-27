import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { assertPublicUrlSyntax, envProxyForUrl, isFakeIpV4, isIpBlocked, normalizeHostname, type DnsResolver } from '../net/public-ip.ts';
import { proxyOptions } from './compatible-proxy.ts';
import { ProviderRequestError, type ByokErrorCode } from './errors.ts';
import {
  SAFE_DOWNLOAD_LIMITS,
  SafeDownloadError,
  decodeBoundedBase64,
  readStreamWithLimit,
  safeDownload,
  safeDownloadToFile,
} from './safe-download.ts';

const gatewayOrigin = new URL(AIAPBOT_BASE_URL).origin;
const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
};

export function inferMediaMime(input: string | Buffer, fallback?: string): string | undefined {
  if (Buffer.isBuffer(input)) return fallback;
  const trimmed = input.trim();
  if (/^(?:https?|data):/i.test(trimmed)) return fallback;
  return MEDIA_MIME_BY_EXT[path.extname(trimmed).toLowerCase()] ?? fallback;
}

export function readId(body: unknown, opts?: { allowRequestId?: boolean }): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.id === 'string' && record.id.trim()) return record.id.trim();
  if (typeof record.job_id === 'string' && record.job_id.trim()) return record.job_id.trim();
  if (opts?.allowRequestId && typeof record.request_id === 'string' && record.request_id.trim()) return record.request_id.trim();
  return '';
}

export function readErrorCode(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  const error = record.error;
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code.trim();
  }
  if (typeof record.code === 'string' && record.code.trim()) return record.code.trim();
  return '';
}

export function readStatus(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.status === 'string' && record.status.trim()) return record.status.trim();
  const output = record.output;
  if (output && typeof output === 'object' && typeof (output as { task_status?: unknown }).task_status === 'string') {
    return (output as { task_status: string }).task_status.trim();
  }
  return '';
}

export function readVideoUrl(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  for (const nest of [record, record.output, record.content]) {
    if (!nest || typeof nest !== 'object') continue;
    const entry = nest as Record<string, unknown>;
    if (typeof entry.video_url === 'string' && entry.video_url.trim()) return entry.video_url.trim();
    if (typeof entry.result_url === 'string' && entry.result_url.trim()) return entry.result_url.trim();
  }
  return '';
}

export type AiapbotFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class AiapbotRequestError extends ProviderRequestError {
  readonly gatewayCode?: string;
  constructor(status: number, safeDetail: string, opts?: { code?: ByokErrorCode; taskId?: string; gatewayCode?: string }) {
    const gatewayCode = opts?.gatewayCode?.trim() || undefined;
    const taggedDetail = gatewayCode && !safeDetail.includes(gatewayCode)
      ? (safeDetail ? `[${gatewayCode}] ${safeDetail}` : `[${gatewayCode}]`)
      : safeDetail;
    super({
      status,
      code: opts?.code,
      taskId: opts?.taskId,
      providerId: 'aiapbot',
      providerKind: 'aiapbot',
      safeDetail: taggedDetail,
      message: taggedDetail ? `Aiapbot request failed (HTTP ${status}): ${taggedDetail}` : `Aiapbot request failed (HTTP ${status}).`,
    });
    this.name = 'AiapbotRequestError';
    this.gatewayCode = gatewayCode;
  }
}

export class AiapbotPortalError extends AiapbotRequestError {
  constructor(taskId?: string) {
    super(
      402,
      taskId ? `Top up in the MaaS Portal to continue. Task ${taskId} is still billing.` : 'Top up in the MaaS Portal to continue.',
      { code: taskId ? 'provider_billing_open' : 'byok_insufficient_balance', taskId },
    );
    this.name = 'AiapbotPortalError';
  }
}

export class AiapbotResultHostError extends Error {
  readonly dnsBlocked: boolean;
  constructor(publicHttps: boolean, dnsBlocked = false) {
    super(publicHttps
      ? 'Aiapbot result host did not resolve to a public address.'
      : 'Aiapbot result URL must be a public https address.');
    this.name = 'AiapbotResultHostError';
    this.dnsBlocked = dnsBlocked;
  }
}

export function effectiveProxyEnv(env?: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> | undefined {
  if (hasActiveEnvProxy(env) || env?.NODE_USE_ENV_PROXY === '0') return env;
  if (proxyOptions) {
    return {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxyOptions.httpProxy,
      HTTPS_PROXY: proxyOptions.httpsProxy,
      NO_PROXY: proxyOptions.noProxy,
    };
  }
  return env;
}

const fakeIpV6 = new BlockList();
fakeIpV6.addSubnet('fdfe:dcba:9876::', 48, 'ipv6');

function isFakeIpAddress(address: string): boolean {
  const normalized = normalizeHostname(address);
  return isFakeIpV4(normalized) || (isIP(normalized) === 6 && fakeIpV6.check(normalized, 'ipv6'));
}

async function isFakeIpDomain(rawUrl: string, env?: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  try {
    const syntax = assertPublicUrlSyntax(rawUrl, { policy: 'public-https' });
    if (isIP(syntax.host) !== 0 || envProxyForUrl(syntax.url, effectiveProxyEnv(env))) return false;
    const addresses = await dns.lookup(syntax.host, { all: true, order: 'ipv4first' });
    return addresses.some((entry) => isFakeIpAddress(entry.address))
      && addresses.every((entry) => isFakeIpAddress(entry.address) || !isIpBlocked(entry.address));
  } catch {
    // fail-open: only confirmed TUN Fake-IP resolution on a public HTTPS domain may fall back to /result.
    return false;
  }
}

export const AIAPBOT_SUBMIT_TIMEOUT_MS = 90_000;

export function submitSignal(clock?: { now(): number }): AbortSignal {
  return clock ? new AbortController().signal : AbortSignal.timeout(AIAPBOT_SUBMIT_TIMEOUT_MS);
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // fail-open: caller already aborted; observe detached promise settlement to prevent unhandledRejection.
    void promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

export function aiapbotBillingOpenError(taskId: string, kind = 'video'): ProviderRequestError {
  return new ProviderRequestError({
    status: 409,
    code: 'provider_billing_open',
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    taskId,
    safeDetail: `Task ${taskId} is still billing.`,
    message: `Aiapbot ${kind} task ${taskId} is still billing. Retry resumes this order and does not place a new one.`,
  });
}

export function redactAiapbotError(message: string, apiKey?: string, prompt?: string): string {
  let safe = message;
  const key = apiKey?.trim();
  if (key) safe = safe.split(key).join('***');
  const secret = prompt?.trim();
  if (secret && secret.length >= 4) safe = safe.split(secret).join('***');
  return safe
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\/(?:Users|home|private|tmp|var)\/\S+/g, '***')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '***')
    .slice(0, 400);
}

export function aiapbotPortalError(taskId?: string): AiapbotPortalError {
  return new AiapbotPortalError(taskId);
}

export function aiapbotHeaders(apiKey: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey.trim()}`,
    Accept: json ? 'application/json' : '*/*',
    'User-Agent': 'OpenTV/1.0',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

export function errorText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.message === 'string') return record.message;
  const error = record.error;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

export function httpError(status: number | undefined, body: unknown, apiKey?: string, prompt?: string, taskId?: string): Error {
  if (status === 402) return aiapbotPortalError(taskId);
  const rawCode = readErrorCode(body);
  const gatewayCode = rawCode ? redactAiapbotError(rawCode, apiKey, prompt).slice(0, 64) || undefined : undefined;
  const detail = redactAiapbotError(errorText(body), apiKey, prompt);
  return status === undefined
    ? new Error(`Aiapbot request failed: ${gatewayCode ? `[${gatewayCode}] ${detail}`.trim() : detail}`)
    : new AiapbotRequestError(status, detail, { taskId, gatewayCode });
}

function parseJsonText(response: Response, text: string, apiKey: string, prompt?: string): unknown {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Preserve the HTTP error (notably 402) even when a gateway returns plain text.
    if (!response.ok) return text;
    throw new Error(`Aiapbot returned invalid JSON. ${redactAiapbotError(text, apiKey, prompt)}`);
  }
}

export async function readJson(response: Response, apiKey: string, prompt?: string): Promise<unknown> {
  return parseJsonText(response, await response.text(), apiKey, prompt);
}

export async function readBoundedJson(
  response: Response,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  maxBytes: number = SAFE_DOWNLOAD_LIMITS.schema,
): Promise<unknown> {
  const declared = response.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await cancelResponseBody(response);
    throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', `Download exceeded the ${maxBytes} byte limit.`);
  }
  const buf = await readStreamWithLimit(response.body, maxBytes, SAFE_DOWNLOAD_LIMITS.idleMs, signal, false);
  return parseJsonText(response, buf.toString('utf8'), apiKey, prompt);
}

export async function cancelResponseBody(response: Response): Promise<void> {
  if (!response.body || response.bodyUsed) return;
  try {
    await response.body.cancel();
  } catch (error) {
    console.warn('[aiapbot] response body cancel failed:', error instanceof Error ? error.name : 'unknown');
  }
}

export function readBoundedBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return readStreamWithLimit(response.body, maxBytes, SAFE_DOWNLOAD_LIMITS.idleMs, signal, false);
}

export async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
  return (await readStreamWithLimit(response.body, SAFE_DOWNLOAD_LIMITS.error, SAFE_DOWNLOAD_LIMITS.idleMs, signal, true)).toString('utf8');
}

export async function assertNotFakeIpGateway(
  baseUrl: string,
  opts: { env?: Readonly<Record<string, string | undefined>>; resolve?: DnsResolver } = {},
): Promise<void> {
  const parsed = new URL(baseUrl);
  if (envProxyForUrl(parsed, opts.env)) return;
  const host = normalizeHostname(parsed.hostname);
  const literal = isIP(host);
  let addresses: Array<{ address: string; family: number }>;
  if (literal === 4) {
    addresses = [{ address: host, family: 4 }];
  } else if (literal === 6) {
    return;
  } else {
    const resolve = opts.resolve ?? ((name, options) => dns.lookup(name, options));
    try {
      addresses = await resolve(host, { all: true, order: 'ipv4first' });
    } catch (error) {
      // Let normal fetch surface offline/DNS outages; only block confirmed TUN Fake-IP addresses.
      console.warn('[aiapbot] fake-ip preflight dns lookup skipped:', error instanceof Error ? error.name : 'unknown');
      return;
    }
  }
  if (addresses.some((entry) => isFakeIpV4(entry.address))) {
    throw new Error(
      'Aiapbot gateway resolved to a TUN Fake-IP address (198.18.0.0/15), which blocks media result downloads. Enable NODE_USE_ENV_PROXY=1 with HTTPS_PROXY, or add api.aiapbot.com, *.aliyuncs.com, *.minimax.cn, and *.volcvideo.com to Fake-IP bypass (or disable Fake-IP mode) before submitting billable image or video jobs.',
    );
  }
}

export function hasActiveEnvProxy(env?: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(
    env &&
    env.NODE_USE_ENV_PROXY === '1' &&
    (env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim()),
  );
}

async function mapDownloadError(error: unknown, url: string, apiKey: string, prompt?: string, taskId?: string, proxyEnv?: Readonly<Record<string, string | undefined>>): Promise<never> {
  if (error instanceof SafeDownloadError) {
    if (error.code === 'HTTP_ERROR') {
      if (error.status === 402) throw aiapbotPortalError(taskId);
      throw httpError(error.status, error.safeDetail, apiKey, prompt, taskId);
    }
    if (error.code === 'UNSAFE_URL' || error.code === 'TOO_MANY_REDIRECTS') {
      let publicHttps = false;
      try { publicHttps = new URL(url).protocol === 'https:'; } catch { publicHttps = false; }
      const dnsBlocked = error.code === 'UNSAFE_URL' && await isFakeIpDomain(url, proxyEnv);
      throw new AiapbotResultHostError(publicHttps, dnsBlocked);
    }
  }
  throw error;
}

export async function downloadResult(
  request: AiapbotFetch | undefined,
  url: string,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  maxBytes: number = SAFE_DOWNLOAD_LIMITS.video,
  taskId?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const proxyEnv = effectiveProxyEnv(env);
  try {
    const res = await safeDownload(url, {
      policy: 'public-https',
      headers: { Accept: '*/*', 'User-Agent': 'OpenTV/1.0' },
      authOrigin: gatewayOrigin,
      authHeaders: aiapbotHeaders(apiKey),
      maxBytes,
      signal,
      request,
      ...(proxyEnv !== undefined ? { env: proxyEnv as NodeJS.ProcessEnv } : {}),
    });
    return { buffer: res.buffer, mimeType: res.mimeType };
  } catch (error) {
    return mapDownloadError(error, url, apiKey, prompt, taskId, proxyEnv);
  }
}

export async function downloadResultToFile(
  request: AiapbotFetch | undefined,
  url: string,
  destTempPath: string,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  maxBytes: number = SAFE_DOWNLOAD_LIMITS.video,
  taskId?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<{ file: string; sizeBytes: number; mimeType: string }> {
  const proxyEnv = effectiveProxyEnv(env);
  try {
    const res = await safeDownloadToFile(url, destTempPath, {
      policy: 'public-https',
      headers: { Accept: '*/*', 'User-Agent': 'OpenTV/1.0' },
      authOrigin: gatewayOrigin,
      authHeaders: aiapbotHeaders(apiKey),
      maxBytes,
      signal,
      request,
      ...(proxyEnv !== undefined ? { env: proxyEnv as NodeJS.ProcessEnv } : {}),
    });
    return { file: res.file, sizeBytes: res.sizeBytes, mimeType: res.mimeType };
  } catch (error) {
    return mapDownloadError(error, url, apiKey, prompt, taskId, proxyEnv);
  }
}

// Only pass known raster containers to the decoder. A CDN can label an error page as any MIME.
function imageMimeType(buffer: Buffer): string | undefined {
  const header = buffer.toString('latin1', 0, 12);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a/.test(header)) return 'image/gif';
  if (header.startsWith('BM')) return 'image/bmp';
  if (/^ftypavi[fs]$/.test(header.slice(4))) return 'image/avif';
}

async function checkedImage(buffer: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!buffer.length) throw new Error('Aiapbot returned an empty image.');
  const mimeType = imageMimeType(buffer);
  if (!mimeType) throw new Error('Aiapbot returned unrecognized data instead of an image.');
  try {
    // A readable header alone does not rule out a truncated or corrupt result.
    await validateProviderMediaInput(buffer, 'image', { signal });
  } catch {
    signal.throwIfAborted();
    throw new Error('Aiapbot image data could not be validated.');
  }
  signal.throwIfAborted();
  return { buffer, mimeType };
}

export async function imageBuffers(
  request: AiapbotFetch | undefined,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  taskId?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  if (!body || typeof body !== 'object') return [];
  const { data } = body as { data?: unknown };
  const items: unknown[] = Array.isArray(data) && data.length ? data : [body];
  const out: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { b64_json: base64, url } = item as Record<string, unknown>;
    const href = typeof url === 'string' ? url.trim() : '';
    let image: { buffer: Buffer; mimeType: string } | undefined;
    if (typeof base64 === 'string' && base64.trim()) {
      try {
        image = await checkedImage(decodeBoundedBase64(base64, SAFE_DOWNLOAD_LIMITS.image), signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!href) throw error;
      }
    }
    if (!image && href) {
      const { buffer } = await downloadResult(request, href, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.image, taskId, env);
      image = await checkedImage(buffer, signal);
    }
    if (image) out.push(image);
  }
  // No outputs yet is normal for a queued task. A partial batch must not release its ID.
  if (out.length && out.length !== items.length) throw new Error('Aiapbot returned an incomplete image batch.');
  return out;
}
