import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { request } from 'undici';

export interface S3ClientConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicOrigin: string;
  forcePathStyle?: boolean;
  publicOriginIncludesBucket?: 'auto' | '1' | '0';
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
}

export interface S3DeleteObjectsError {
  key: string;
  code: string;
  message?: string;
}

export interface S3DeleteObjectsResult {
  deleted: number;
  errors: S3DeleteObjectsError[];
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 150;
const DELETE_OBJECTS_BATCH_SIZE = 1_000;

export interface S3HeadResult {
  exists: boolean;
  sizeBytes?: number;
  contentType?: string;
  etag?: string;
  unavailable?: boolean;
}

export interface S3CorsProbeResult {
  ok: boolean;
  reason?: string;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeObjectKey(key: string): string {
  return key.split('/').map(encodeRfc3986).join('/');
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function amzTimestamps(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(secret: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function canonicalQuery(params: ReadonlyArray<readonly [string, string]>): string {
  // AWS SigV4 mandates UTF-8/ASCII code-point order, not locale collation.
  return [...params]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default:
        if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
        return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    }
  });
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function combineTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

export class S3Error extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'S3Error';
    this.status = status;
  }
}

export class S3Client {
  private readonly config: S3ClientConfig;
  private readonly endpointUrl: URL;
  private readonly publicUrl: URL;
  private readonly forcePathStyle: boolean;
  private readonly publicOriginIncludesBucket: 'auto' | '1' | '0';
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;

  constructor(config: S3ClientConfig) {
    this.config = config;
    this.endpointUrl = new URL(config.endpoint);
    this.publicUrl = new URL(config.publicOrigin);
    if (this.endpointUrl.protocol !== 'https:' && this.endpointUrl.protocol !== 'http:') {
      throw new Error('S3 endpoint must use http or https');
    }
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.publicOriginIncludesBucket = config.publicOriginIncludesBucket ?? 'auto';
    this.requestTimeoutMs = Number.isFinite(config.requestTimeoutMs) && (config.requestTimeoutMs ?? 0) > 0
      ? Math.trunc(config.requestTimeoutMs!)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxRetries = Number.isInteger(config.maxRetries) && (config.maxRetries ?? 0) >= 0
      ? config.maxRetries!
      : DEFAULT_MAX_RETRIES;
    this.retryBaseMs = Number.isFinite(config.retryBaseMs) && (config.retryBaseMs ?? 0) >= 0
      ? config.retryBaseMs!
      : DEFAULT_RETRY_BASE_MS;
  }

  private async withRetry<T>(callerSignal: AbortSignal | undefined, fn: (attempt: number) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      callerSignal?.throwIfAborted();
      try {
        return await fn(attempt);
      } catch (error) {
        lastError = error;
        if (callerSignal?.aborted) throw error;
        const retryable = error instanceof S3Error ? isRetryableStatus(error.status) : true;
        if (!retryable || attempt >= this.maxRetries) throw error;
        const expDelay = this.retryBaseMs * (2 ** attempt);
        const jitter = this.retryBaseMs > 0 ? Math.floor(Math.random() * this.retryBaseMs) : 0;
        await delay(expDelay + jitter, undefined, callerSignal ? { signal: callerSignal } : undefined);
      }
    }
    throw lastError;
  }

  private buildTarget(
    base: URL,
    key: string,
    query: ReadonlyArray<readonly [string, string]> = [],
    opts: { isPublicOrigin?: boolean } = {},
  ): { url: URL; host: string; canonicalUri: string } {
    const cleanKey = key.replace(/^\/+/, '');
    const encodedKey = cleanKey ? `/${encodeObjectKey(cleanKey)}` : '';
    const url = new URL(base.origin);
    let includesBucket = false;
    if (opts.isPublicOrigin) {
      if (this.publicOriginIncludesBucket === '1') {
        includesBucket = true;
      } else if (this.publicOriginIncludesBucket === 'auto') {
        const bucketPrefix = `${this.config.bucket.toLowerCase()}.`;
        includesBucket = base.hostname.toLowerCase().startsWith(bucketPrefix) || (!this.forcePathStyle && base.origin !== this.endpointUrl.origin);
      }
    }
    if (includesBucket) {
      url.hostname = base.hostname;
      url.pathname = encodedKey || '/';
    } else if (this.forcePathStyle) {
      url.pathname = `/${encodeRfc3986(this.config.bucket)}${encodedKey}`;
    } else {
      url.hostname = `${this.config.bucket}.${base.hostname}`;
      url.pathname = encodedKey || '/';
    }
    const qs = canonicalQuery(query);
    if (qs) url.search = `?${qs}`;
    return { url, host: url.host, canonicalUri: url.pathname };
  }

  private signHeaders(input: {
    method: string;
    canonicalUri: string;
    query: ReadonlyArray<readonly [string, string]>;
    host: string;
    headers: Record<string, string>;
    payloadHash: string;
    now?: Date;
  }): Record<string, string> {
    const { amzDate, dateStamp } = amzTimestamps(input.now ?? new Date());
    const all: Record<string, string> = {
      ...input.headers,
      host: input.host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': input.payloadHash,
    };
    const sortedNames = Object.keys(all).map((k) => k.toLowerCase()).sort();
    const lowerMap = new Map<string, string>();
    for (const [k, v] of Object.entries(all)) lowerMap.set(k.toLowerCase(), v.trim().replace(/\s+/g, ' '));
    const canonicalHeaders = sortedNames.map((n) => `${n}:${lowerMap.get(n)}\n`).join('');
    const signedHeaders = sortedNames.join(';');
    const canonicalRequest = [
      input.method.toUpperCase(),
      input.canonicalUri,
      canonicalQuery(input.query),
      canonicalHeaders,
      signedHeaders,
      input.payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${this.config.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = createHmac('sha256', signingKey(this.config.secretAccessKey, dateStamp, this.config.region))
      .update(stringToSign, 'utf8')
      .digest('hex');
    return {
      ...all,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  async putObjectFile(
    key: string,
    sourcePath: string,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<{ etag?: string; sizeBytes: number }> {
    const info = await stat(sourcePath);
    const stream = createReadStream(sourcePath);
    try {
      const etag = await this.putObjectStream(key, stream, info.size, contentType, signal);
      return { etag, sizeBytes: info.size };
    } finally {
      stream.destroy();
    }
  }

  async putObjectStream(
    key: string,
    body: Readable | Buffer | string,
    contentLength: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const target = this.buildTarget(this.endpointUrl, key);
    const payloadHash = typeof body === 'string' || Buffer.isBuffer(body) ? sha256Hex(body) : 'UNSIGNED-PAYLOAD';
    const headers = this.signHeaders({
      method: 'PUT',
      canonicalUri: target.canonicalUri,
      query: [],
      host: target.host,
      headers: {
        'content-type': contentType || 'application/octet-stream',
        'content-length': String(contentLength),
      },
      payloadHash,
    });
    const res = await request(target.url, {
      method: 'PUT',
      headers,
      body,
      signal,
      headersTimeout: this.requestTimeoutMs,
      bodyTimeout: this.requestTimeoutMs,
    });
    await res.body.dump();
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new S3Error(res.statusCode, `S3 PUT failed with status ${res.statusCode}`);
    }
    return headerString(res.headers.etag);
  }

  async getObjectStream(
    key: string,
    options: { range?: string; signal?: AbortSignal } = {},
  ): Promise<{ statusCode: number; stream: Readable; contentType?: string; contentLength?: number; contentRange?: string; etag?: string }> {
    const target = this.buildTarget(this.endpointUrl, key);
    const extraHeaders: Record<string, string> = {};
    if (options.range) extraHeaders.range = options.range;
    return this.withRetry(options.signal, async () => {
      const headers = this.signHeaders({
        method: 'GET',
        canonicalUri: target.canonicalUri,
        query: [],
        host: target.host,
        headers: extraHeaders,
        payloadHash: 'UNSIGNED-PAYLOAD',
      });
      const res = await request(target.url, {
        method: 'GET',
        headers,
        signal: options.signal,
        headersTimeout: this.requestTimeoutMs,
        bodyTimeout: this.requestTimeoutMs,
      });
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        await res.body.dump();
        throw new S3Error(res.statusCode, `S3 GET failed with status ${res.statusCode}`);
      }
      const lenRaw = headerString(res.headers['content-length']);
      const len = lenRaw !== undefined ? Number(lenRaw) : undefined;
      return {
        statusCode: res.statusCode,
        stream: res.body,
        contentType: headerString(res.headers['content-type']),
        contentLength: len !== undefined && Number.isFinite(len) ? len : undefined,
        contentRange: headerString(res.headers['content-range']),
        etag: headerString(res.headers.etag),
      };
    });
  }

  async headObject(key: string, signal?: AbortSignal): Promise<S3HeadResult> {
    const target = this.buildTarget(this.endpointUrl, key);
    try {
      return await this.withRetry(signal, async () => {
        const headers = this.signHeaders({
          method: 'HEAD',
          canonicalUri: target.canonicalUri,
          query: [],
          host: target.host,
          headers: {},
          payloadHash: 'UNSIGNED-PAYLOAD',
        });
        const res = await request(target.url, {
          method: 'HEAD',
          headers,
          signal: combineTimeoutSignal(this.requestTimeoutMs, signal),
          headersTimeout: this.requestTimeoutMs,
          bodyTimeout: this.requestTimeoutMs,
        });
        await res.body.dump();
        if (res.statusCode === 404) return { exists: false };
        if (res.statusCode === 429 || res.statusCode >= 500) {
          throw new S3Error(res.statusCode, `S3 HEAD transient status ${res.statusCode}`);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new S3Error(res.statusCode, `S3 HEAD failed with status ${res.statusCode}`);
        }
        const lenRaw = headerString(res.headers['content-length']);
        const len = lenRaw !== undefined ? Number(lenRaw) : undefined;
        return {
          exists: true,
          sizeBytes: len !== undefined && Number.isFinite(len) ? len : undefined,
          contentType: headerString(res.headers['content-type']),
          etag: headerString(res.headers.etag),
        };
      });
    } catch (error) {
      if (error instanceof S3Error && !isRetryableStatus(error.status)) throw error;
      return { exists: false, unavailable: true };
    }
  }

  async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
    const target = this.buildTarget(this.endpointUrl, key);
    await this.withRetry(signal, async () => {
      const headers = this.signHeaders({
        method: 'DELETE',
        canonicalUri: target.canonicalUri,
        query: [],
        host: target.host,
        headers: {},
        payloadHash: 'UNSIGNED-PAYLOAD',
      });
      const res = await request(target.url, {
        method: 'DELETE',
        headers,
        signal: combineTimeoutSignal(this.requestTimeoutMs, signal),
        headersTimeout: this.requestTimeoutMs,
        bodyTimeout: this.requestTimeoutMs,
      });
      await res.body.dump();
      if (res.statusCode !== 404 && (res.statusCode < 200 || res.statusCode >= 300)) {
        throw new S3Error(res.statusCode, `S3 DELETE failed with status ${res.statusCode}`);
      }
    });
  }

  async deleteObjects(keys: readonly string[], signal?: AbortSignal): Promise<S3DeleteObjectsResult> {
    if (keys.length === 0) return { deleted: 0, errors: [] };
    let deleted = 0;
    const errors: S3DeleteObjectsError[] = [];
    for (let offset = 0; offset < keys.length; offset += DELETE_OBJECTS_BATCH_SIZE) {
      const batch = keys.slice(offset, offset + DELETE_OBJECTS_BATCH_SIZE);
      const xmlBody = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${
        batch.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('')
      }</Delete>`;
      const payload = Buffer.from(xmlBody, 'utf8');
      const contentMd5 = createHash('md5').update(payload).digest('base64');
      const payloadHash = sha256Hex(payload);
      const query: ReadonlyArray<readonly [string, string]> = [['delete', '']];
      const target = this.buildTarget(this.endpointUrl, '', query);
      const xml = await this.withRetry(signal, async () => {
        const headers = this.signHeaders({
          method: 'POST',
          canonicalUri: target.canonicalUri,
          query,
          host: target.host,
          headers: {
            'content-type': 'application/xml',
            'content-length': String(payload.length),
            'content-md5': contentMd5,
          },
          payloadHash,
        });
        const res = await request(target.url, {
          method: 'POST',
          headers,
          body: payload,
          signal: combineTimeoutSignal(this.requestTimeoutMs, signal),
          headersTimeout: this.requestTimeoutMs,
          bodyTimeout: this.requestTimeoutMs,
        });
        const text = await res.body.text();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new S3Error(res.statusCode, `S3 DeleteObjects failed with status ${res.statusCode}`);
        }
        return text;
      });
      const batchErrors: S3DeleteObjectsError[] = [];
      for (const errBlock of xml.matchAll(/<Error>([\s\S]*?)<\/Error>/g)) {
        const inner = errBlock[1];
        const keyMatch = /<Key>([^<]*)<\/Key>/.exec(inner);
        const codeMatch = /<Code>([^<]*)<\/Code>/.exec(inner);
        const msgMatch = /<Message>([^<]*)<\/Message>/.exec(inner);
        const rawKey = keyMatch ? decodeXmlEntities(keyMatch[1]) : '';
        batchErrors.push({
          key: rawKey.trim() ? rawKey : 'unknown',
          code: codeMatch ? decodeXmlEntities(codeMatch[1]) : 'DeleteError',
          ...(msgMatch ? { message: decodeXmlEntities(msgMatch[1]) } : {}),
        });
      }
      deleted += Math.max(0, batch.length - batchErrors.length);
      errors.push(...batchErrors);
    }
    return { deleted, errors };
  }

  async listKeys(prefix: string, signal?: AbortSignal): Promise<string[]> {
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const query: Array<[string, string]> = [
        ['list-type', '2'],
        ['prefix', prefix],
        ['max-keys', '1000'],
      ];
      if (continuationToken) query.push(['continuation-token', continuationToken]);
      const target = this.buildTarget(this.endpointUrl, '', query);
      const xml = await this.withRetry(signal, async () => {
        const headers = this.signHeaders({
          method: 'GET',
          canonicalUri: target.canonicalUri,
          query,
          host: target.host,
          headers: {},
          payloadHash: 'UNSIGNED-PAYLOAD',
        });
        const res = await request(target.url, {
          method: 'GET',
          headers,
          signal: combineTimeoutSignal(this.requestTimeoutMs, signal),
          headersTimeout: this.requestTimeoutMs,
          bodyTimeout: this.requestTimeoutMs,
        });
        const text = await res.body.text();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new S3Error(res.statusCode, `S3 ListObjectsV2 failed with status ${res.statusCode}`);
        }
        return text;
      });
      for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        keys.push(decodeXmlEntities(match[1]));
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      const nextMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
      if (truncated && !nextMatch) {
        throw new S3Error(502, 'S3 ListObjectsV2 truncated without NextContinuationToken');
      }
      continuationToken = truncated && nextMatch ? decodeXmlEntities(nextMatch[1]) : undefined;
    } while (continuationToken);
    return keys;
  }

  async deletePrefix(prefix: string, signal?: AbortSignal): Promise<number> {
    const keys = await this.listKeys(prefix, signal);
    if (keys.length === 0) return 0;
    const result = await this.deleteObjects(keys, signal);
    if (result.errors.length > 0) {
      throw new S3Error(502, `S3 DeleteObjects reported ${result.errors.length} error(s)`);
    }
    return result.deleted;
  }

  presignUrl(
    method: 'GET' | 'PUT',
    key: string,
    expiresSec = 600,
    extraHeaders: Readonly<Record<string, string>> = {},
    now = new Date(),
  ): string {
    const bounded = Math.max(1, Math.min(604_800, Math.floor(expiresSec)));
    const { amzDate, dateStamp } = amzTimestamps(now);
    const scope = `${dateStamp}/${this.config.region}/s3/aws4_request`;
    const baseQuery: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.config.accessKeyId}/${scope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(bounded)],
      ['X-Amz-SignedHeaders', 'host'],
    ];
    for (const [k, v] of Object.entries(extraHeaders)) baseQuery.push([k, v]);
    const target = this.buildTarget(this.publicUrl, key, baseQuery, { isPublicOrigin: true });
    const canonicalRequest = [
      method,
      target.canonicalUri,
      canonicalQuery(baseQuery),
      `host:${target.host}\n`,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = createHmac('sha256', signingKey(this.config.secretAccessKey, dateStamp, this.config.region))
      .update(stringToSign, 'utf8')
      .digest('hex');
    target.url.search = `?${canonicalQuery([...baseQuery, ['X-Amz-Signature', signature]])}`;
    return target.url.toString();
  }

  presignGetUrl(key: string, expiresSec = 600, extraQuery: Readonly<Record<string, string>> = {}, now = new Date()): string {
    return this.presignUrl('GET', key, expiresSec, extraQuery, now);
  }

  presignPutUrl(key: string, expiresSec = 600, now = new Date()): string {
    return this.presignUrl('PUT', key, expiresSec, {}, now);
  }

  async probeCorsRedirect(trustedOrigins: readonly string[], signal?: AbortSignal): Promise<S3CorsProbeResult> {
    const origin = trustedOrigins[0];
    if (!origin) return { ok: false, reason: 'missing_trusted_origin' };
    const probeKey = `.opentv-probes/cors-${randomBytes(8).toString('hex')}.bin`;
    const payload = Buffer.from('opentv-cors-probe');
    try {
      await this.putObjectStream(probeKey, payload, payload.length, 'application/octet-stream', signal);
      const signed = this.presignGetUrl(probeKey, 120);
      const res = await request(signed, {
        method: 'GET',
        headers: { origin, range: 'bytes=0-3' },
        signal,
      });
      await res.body.dump();
      const allowOrigin = headerString(res.headers['access-control-allow-origin'])?.trim();
      const exposeRaw = (headerString(res.headers['access-control-expose-headers']) ?? '').toLowerCase();
      const originOk = allowOrigin === '*' || allowOrigin === origin;
      const exposesRange = exposeRaw.includes('*') || (exposeRaw.includes('content-range') && exposeRaw.includes('etag'));
      if (!originOk) return { ok: false, reason: 'cors_allow_origin_mismatch' };
      if (res.statusCode !== 206 && res.statusCode !== 200) return { ok: false, reason: `unexpected_status_${res.statusCode}` };
      if (!exposesRange) return { ok: false, reason: 'cors_missing_expose_headers' };
      return { ok: true };
    } catch {
      return { ok: false, reason: 'probe_request_failed' };
    } finally {
      // fail-open: clean up temporary CORS probe object with an independent timeout even if caller signal aborted.
      await this.deleteObject(probeKey, AbortSignal.timeout(5_000)).catch(() => undefined);
    }
  }
}
