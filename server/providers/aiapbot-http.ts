import path from 'node:path';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';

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

export function readId(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.id === 'string' && record.id.trim()) return record.id.trim();
  if (typeof record.job_id === 'string' && record.job_id.trim()) return record.job_id.trim();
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

export class AiapbotRequestError extends Error {
  readonly status: number;
  readonly safeDetail: string;
  constructor(status: number, safeDetail: string) {
    super(safeDetail ? `Aiapbot request failed (HTTP ${status}): ${safeDetail}` : `Aiapbot request failed (HTTP ${status}).`);
    this.name = 'AiapbotRequestError';
    this.status = status;
    this.safeDetail = safeDetail;
  }
}

export class AiapbotPortalError extends AiapbotRequestError {
  constructor() {
    super(402, 'Top up in the MaaS Portal to continue.');
    this.name = 'AiapbotPortalError';
  }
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

export function aiapbotPortalError(): AiapbotPortalError {
  return new AiapbotPortalError();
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

export function httpError(status: number | undefined, body: unknown, apiKey?: string, prompt?: string): Error {
  if (status === 402) return aiapbotPortalError();
  const detail = redactAiapbotError(errorText(body), apiKey, prompt);
  return status === undefined
    ? new Error(`Aiapbot request failed: ${detail}`)
    : new AiapbotRequestError(status, detail);
}

export async function readJson(response: Response, apiKey: string, prompt?: string): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Preserve the HTTP error (notably 402) even when a gateway returns plain text.
    if (!response.ok) return text;
    throw new Error(`Aiapbot returned invalid JSON. ${redactAiapbotError(text, apiKey, prompt)}`);
  }
}

function ipv4FromMapped(host: string): string | undefined {
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  return dotted?.[1];
}

function isPrivateIpv4(host: string): boolean {
  const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!dotted || dotted.slice(1).some((part) => Number(part) > 255)) return false;
  const a = Number(dotted[1]);
  const b = Number(dotted[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return a === 192 && b === 168;
}

function isBlockedResultHost(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
    const mapped = ipv4FromMapped(host);
    if (!mapped) return false;
    host = mapped;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  return isPrivateIpv4(host);
}

function assertPublicResultUrl(url: string): URL {
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password || parsed.protocol !== 'https:' || isBlockedResultHost(parsed.hostname)) {
    throw new Error('Aiapbot result URL must be a public https address.');
  }
  return parsed;
}

function resultHeaders(url: URL, apiKey: string): Record<string, string> {
  return url.origin === gatewayOrigin ? aiapbotHeaders(apiKey) : { Accept: '*/*', 'User-Agent': 'OpenTV/1.0' };
}

export async function downloadResult(
  request: AiapbotFetch,
  url: string,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    const parsed = assertPublicResultUrl(current);
    const response = await request(parsed.href, {
      method: 'GET',
      headers: resultHeaders(parsed, apiKey),
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Aiapbot result URL must be a public https address.');
      current = new URL(location, parsed).href;
      continue;
    }
    if (response.status === 402) throw aiapbotPortalError();
    if (!response.ok) throw httpError(response.status, await response.text(), apiKey, prompt);
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    return { buffer: Buffer.from(await response.arrayBuffer()), mimeType };
  }
  throw new Error('Aiapbot result URL must be a public https address.');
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
  request: AiapbotFetch,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  if (!body || typeof body !== 'object') return [];
  const { data } = body as { data?: unknown };
  const items: unknown[] = Array.isArray(data) && data.length ? data : [body];
  const out: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { b64_json: base64, url } = item as Record<string, unknown>;
    if (typeof base64 === 'string' && base64.trim()) {
      out.push(await checkedImage(Buffer.from(base64, 'base64'), signal));
    } else if (typeof url === 'string' && url.trim()) {
      const { buffer } = await downloadResult(request, url.trim(), apiKey, signal, prompt);
      out.push(await checkedImage(buffer, signal));
    }
  }
  // No outputs yet is normal for a queued task. A partial batch must not release its ID.
  if (out.length && out.length !== items.length) throw new Error('Aiapbot returned an incomplete image batch.');
  return out;
}
