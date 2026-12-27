import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, stat, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AIAPBOT_INLINE_VIDEO_MAX_BYTES,
  AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES,
  AIAPBOT_VIDEO_ENHANCE_16BIT_MAX_DURATION_SEC,
  AIAPBOT_VIDEO_ENHANCE_PRO_MAX_DURATION_SEC,
  AIAPBOT_VIDEO_ENHANCE_STANDARD_MAX_DURATION_SEC,
  buildAiapbotVideoWire,
  isAiapbotProVideoUpscaleModel,
  isAiapbotVideoUpscaleModel,
  type AiapbotManifestModel,
  type AiapbotVideoWire,
} from '../../shared/aiapbot-models.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { runCommand } from '../child-processes.ts';
import { probeMedia, resolveMediaBinaries } from '../media/ffmpeg.ts';
import { assertPublicUrlSyntax, envProxyForUrl, resolveAndValidatePublicUrl, type DnsResolver } from '../net/public-ip.ts';
import {
  AiapbotRequestError,
  aiapbotHeaders,
  assertNotFakeIpGateway,
  cancelResponseBody,
  hasActiveEnvProxy,
  httpError,
  readBoundedText,
  readId,
  readJson,
  submitSignal,
  type AiapbotFetch,
} from './aiapbot-http.ts';
import { proxyOptions } from './compatible-proxy.ts';
import { createPinnedDispatcher, createProxyDispatcher, decodeBoundedBase64, type SafeFetchInit } from './safe-download.ts';
import type { VideoGenerationRequest } from './store.ts';

const PRESIGNED_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const MP4_OR_MOV_EXTS = new Set(['.mp4', '.m4v', '.mov']);
const REMUXABLE_EXTS = new Set(['.webm', '.mkv', '.avi', '.flv', '.ts', '.mts']);
const DATA_VIDEO_RE = /^data:([^;,]+);base64,([\s\S]*)$/i;
const ALLOWED_INLINE_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/x-m4v']);

interface PresignedPostResponse {
  method?: string;
  upload_url: string;
  fields: Record<string, unknown>;
  download_url: string;
  max_bytes?: number;
}

type PreparedMedia =
  | { kind: 'none' }
  | { kind: 'http'; url: string; identity: string }
  | { kind: 'inline'; dataUrl: string; mime: 'video/mp4' | 'video/quicktime'; base64Payload: string; fileName: string; identity: string }
  | { kind: 'buffer'; bytes: Buffer; mime: 'video/mp4' | 'video/quicktime'; fileName: string; identity: string }
  | { kind: 'file'; uploadPath: string; sizeBytes: number; mime: 'video/mp4' | 'video/quicktime'; fileName: string; identity: string };

export interface PreparedAiapbotUpscale {
  key: string;
  submit: () => Promise<string>;
  cleanup: () => Promise<void>;
}

export interface AiapbotUpscaleContext {
  baseUrl: string;
  request: AiapbotFetch;
  hasCustomRequest: boolean;
  clock?: { now(): number };
  env?: Readonly<Record<string, string | undefined>>;
  resolve?: DnsResolver;
  signal: AbortSignal;
}

export function isAiapbotUpscaleRequest(model: AiapbotManifestModel, req: Pick<VideoGenerationRequest, 'mode'>): boolean {
  return canonicalizeVideoMode(req.mode) === 'upscale'
    || isAiapbotVideoUpscaleModel(model.id)
    || (model.supportedModes.length === 1 && model.supportedModes[0] === 'upscale');
}

function accountHash(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex');
}

function deriveIdempotencyKey(baseKey: string | undefined, fingerprint: string, suffix: string): string {
  const trimmed = baseKey?.trim();
  if (!trimmed) return randomUUID();
  const hex = createHash('sha256').update(`${trimmed}:${fingerprint}:${suffix}`).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function estimateBase64Bytes(base64Payload: string): number {
  const cleaned = base64Payload.replace(/\s+/g, '');
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function isTooLargeError(sizeBytes: number, limitBytes = AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES): AiapbotRequestError {
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
  const limitMb = Math.round(limitBytes / (1024 * 1024));
  return new AiapbotRequestError(
    413,
    `Video file (${sizeMb}MB) exceeds the ${limitMb}MB limit for Aiapbot video upscale. Please trim or compress it first.`,
    { gatewayCode: 'PAYLOAD_TOO_LARGE' },
  );
}

function unsupportedFormatError(extOrMime: string): AiapbotRequestError {
  return new AiapbotRequestError(
    400,
    `Unsupported video format "${extOrMime || 'unknown'}". Aiapbot video upscale only supports MP4 (.mp4) or MOV (.mov).`,
    { gatewayCode: 'MEDIA_FORMAT_UNSUPPORTED' },
  );
}

function is16BitRequest(extra?: Readonly<Record<string, unknown>>): boolean {
  if (!extra) return false;
  return Number(extra.bit_depth) === 16
    || String(extra.pix_fmt ?? '').trim().toLowerCase() === 'gbrp16le'
    || String(extra.codec ?? '').trim().toLowerCase() === 'ffv1';
}

function maxDurationForUpscale(modelId: string, extra?: Readonly<Record<string, unknown>>): number {
  if (is16BitRequest(extra)) return AIAPBOT_VIDEO_ENHANCE_16BIT_MAX_DURATION_SEC;
  if (isAiapbotProVideoUpscaleModel(modelId)) return AIAPBOT_VIDEO_ENHANCE_PRO_MAX_DURATION_SEC;
  return AIAPBOT_VIDEO_ENHANCE_STANDARD_MAX_DURATION_SEC;
}

function mimeFromBuffer(buf: Buffer): 'video/mp4' | 'video/quicktime' {
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp' && buf.subarray(8, 12).toString('latin1') === 'qt  ') {
    return 'video/quicktime';
  }
  return 'video/mp4';
}

function normalizeMime(raw: string): 'video/mp4' | 'video/quicktime' {
  return raw.toLowerCase() === 'video/quicktime' ? 'video/quicktime' : 'video/mp4';
}

function uploadSignal(caller: AbortSignal, clock?: { now(): number }): AbortSignal {
  if (clock) return caller;
  return AbortSignal.any([caller, AbortSignal.timeout(PRESIGNED_UPLOAD_TIMEOUT_MS)]);
}

function isSourceJobFallbackError(error: unknown): boolean {
  if (!(error instanceof AiapbotRequestError)) return false;
  if (error.status === 404) return error.gatewayCode === 'TASK_NOT_FOUND';
  if (error.status === 409) return error.gatewayCode === 'TASK_STATE_CONFLICT';
  return false;
}

interface SafeTargetUrl {
  url: URL;
  proxyUri?: string;
  address?: string;
  family?: 4 | 6;
}

function effectiveProxyEnv(env?: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> | undefined {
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

async function assertSafeHttpsUrl(
  rawUrl: string,
  label: string,
  ctx: Pick<AiapbotUpscaleContext, 'hasCustomRequest' | 'env' | 'resolve'>,
): Promise<SafeTargetUrl> {
  const makeError = (reason: string) => new Error(`Aiapbot ${label} URL is unsafe: ${reason}`);
  const syntax = assertPublicUrlSyntax(rawUrl, { policy: 'public-https', makeError });
  if (ctx.hasCustomRequest && !ctx.resolve) return { url: syntax.url };
  const env = effectiveProxyEnv(ctx.env);
  const proxyUri = envProxyForUrl(syntax.url, env);
  if (proxyUri) return { url: syntax.url, proxyUri };
  await assertNotFakeIpGateway(syntax.url.href, { env, resolve: ctx.resolve });
  const resolved = await resolveAndValidatePublicUrl(syntax.url.href, {
    policy: 'public-https',
    makeError,
    resolve: ctx.resolve,
  });
  return { url: resolved.url, address: resolved.address, family: resolved.family };
}

async function uploadBufferViaPresigned(
  bytes: Buffer,
  mime: 'video/mp4' | 'video/quicktime',
  fileName: string,
  apiKey: string,
  prompt: string | undefined,
  ctx: AiapbotUpscaleContext,
): Promise<string> {
  const size = bytes.byteLength;
  if (size <= 0) {
    throw new AiapbotRequestError(400, 'Local video file is empty.', { gatewayCode: 'PARAM_INVALID' });
  }
  if (size > AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES) throw isTooLargeError(size);

  const query = new URLSearchParams({ file_type: mime, file_size: String(size) });
  const presignRes = await ctx.request(`${ctx.baseUrl}/video/assets/presigned?${query.toString()}`, {
    method: 'GET',
    headers: aiapbotHeaders(apiKey, true),
    signal: submitSignal(ctx.clock),
  });
  const presignBody = await readJson(presignRes, apiKey, prompt);
  if (!presignRes.ok) throw httpError(presignRes.status, presignBody, apiKey, prompt);
  const presigned = presignBody as Partial<PresignedPostResponse> | null;
  if (
    !presigned
    || typeof presigned.upload_url !== 'string'
    || typeof presigned.download_url !== 'string'
    || !presigned.fields
    || typeof presigned.fields !== 'object'
    || Array.isArray(presigned.fields)
  ) {
    throw new Error('Aiapbot presigned upload response is missing required fields.');
  }
  if (presigned.method && presigned.method.toUpperCase() !== 'POST') {
    throw new Error(`Unsupported presigned upload method: ${presigned.method}.`);
  }
  if (typeof presigned.max_bytes === 'number' && Number.isFinite(presigned.max_bytes) && presigned.max_bytes > 0 && size > presigned.max_bytes) {
    throw isTooLargeError(size, presigned.max_bytes);
  }
  const uploadTarget = await assertSafeHttpsUrl(presigned.upload_url, 'presigned upload', ctx);
  await assertSafeHttpsUrl(presigned.download_url, 'presigned download', ctx);

  // OSS V4 requires all signed policy fields before `file`, and forbids forwarding Authorization.
  const form = new FormData();
  for (const [key, value] of Object.entries(presigned.fields)) {
    if (value !== undefined && value !== null) form.append(key, String(value));
  }
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fileName);

  let ownedDispatcher: { close: () => Promise<void> } | undefined;
  if (!ctx.hasCustomRequest) {
    if (uploadTarget.proxyUri) ownedDispatcher = await createProxyDispatcher(uploadTarget.proxyUri);
    else if (uploadTarget.address && uploadTarget.family) ownedDispatcher = await createPinnedDispatcher(uploadTarget.address, uploadTarget.family);
  }
  try {
    const init: SafeFetchInit = {
      method: 'POST',
      body: form,
      redirect: 'manual',
      signal: uploadSignal(ctx.signal, ctx.clock),
      ...(ownedDispatcher ? { dispatcher: ownedDispatcher } : {}),
    };
    const uploadRes = await ctx.request(uploadTarget.url.href, init);
    if (!uploadRes.ok) {
      // fail-open: preserve OSS HTTP status even if error body cannot be read completely.
      const errBody = await readBoundedText(uploadRes, ctx.signal).catch(() => '');
      throw httpError(uploadRes.status, errBody, apiKey, prompt);
    }
    await cancelResponseBody(uploadRes);
  } finally {
    if (ownedDispatcher) {
      // fail-open: best-effort dispatcher teardown.
      await ownedDispatcher.close().catch(() => undefined);
    }
  }
  return presigned.download_url;
}

async function remuxToFaststartMp4(filePath: string, signal: AbortSignal): Promise<{ tmpDir: string; outPath: string } | undefined> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) return undefined;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-remux-'));
  const outPath = path.join(tmpDir, 'input.mp4');
  try {
    await runCommand(ffmpeg, [
      '-y', '-v', 'error', '-i', filePath,
      '-c', 'copy', '-movflags', '+faststart',
      outPath,
    ], { signal, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    const info = await stat(outPath);
    if (info.size <= 0) {
      // fail-open: best-effort temp directory cleanup.
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      return undefined;
    }
    return { tmpDir, outPath };
  } catch {
    // fail-open: best-effort temp directory cleanup; return undefined so caller surfaces MEDIA_FORMAT_UNSUPPORTED.
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    signal.throwIfAborted();
    return undefined;
  }
}

async function prepareVideoMedia(
  video: string | Buffer | undefined,
  modelId: string,
  extraParams: Readonly<Record<string, unknown>> | undefined,
  signal: AbortSignal,
): Promise<{ media: PreparedMedia; probedFps?: number; tempDirs: string[] }> {
  const tempDirs: string[] = [];
  if (video === undefined) return { media: { kind: 'none' }, tempDirs };
  if (Buffer.isBuffer(video)) {
    if (video.byteLength <= 0) {
      throw new AiapbotRequestError(400, 'Local video file is empty.', { gatewayCode: 'PARAM_INVALID' });
    }
    if (video.byteLength > AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES) throw isTooLargeError(video.byteLength);
    const mime = mimeFromBuffer(video);
    const identity = `buf:${createHash('sha256').update(video).digest('hex')}`;
    return {
      media: { kind: 'buffer', bytes: video, mime, fileName: mime === 'video/quicktime' ? 'input.mov' : 'input.mp4', identity },
      tempDirs,
    };
  }
  const trimmed = video.trim();
  if (!trimmed) return { media: { kind: 'none' }, tempDirs };
  if (/^https?:\/\//i.test(trimmed)) {
    return { media: { kind: 'http', url: trimmed, identity: `url:${trimmed}` }, tempDirs };
  }
  const dataMatch = DATA_VIDEO_RE.exec(trimmed);
  if (dataMatch) {
    const rawMime = (dataMatch[1] ?? '').trim().toLowerCase();
    const base64Payload = dataMatch[2] ?? '';
    if (!ALLOWED_INLINE_VIDEO_MIMES.has(rawMime)) throw unsupportedFormatError(rawMime);
    const mime = normalizeMime(rawMime);
    const estimatedBytes = estimateBase64Bytes(base64Payload);
    if (estimatedBytes > AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES) throw isTooLargeError(estimatedBytes);
    const fileName = mime === 'video/quicktime' ? 'input.mov' : 'input.mp4';
    const identity = `data:${createHash('sha256').update(trimmed).digest('hex')}`;
    if (estimatedBytes <= AIAPBOT_INLINE_VIDEO_MAX_BYTES) {
      return { media: { kind: 'inline', dataUrl: trimmed, mime, base64Payload, fileName, identity }, tempDirs };
    }
    const decoded = decodeBoundedBase64(base64Payload, AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES);
    return { media: { kind: 'buffer', bytes: decoded, mime, fileName, identity }, tempDirs };
  }
  if (/^data:/i.test(trimmed)) {
    throw unsupportedFormatError(trimmed.slice(5, 40).split(/[;,]/)[0] || 'data');
  }

  // Local disk file path
  const fileStat = await stat(trimmed);
  if (fileStat.size <= 0) {
    throw new AiapbotRequestError(400, 'Local video file is empty.', { gatewayCode: 'PARAM_INVALID' });
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (MP4_OR_MOV_EXTS.has(ext) && fileStat.size > AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES) {
    throw isTooLargeError(fileStat.size);
  }
  let uploadPath = trimmed;
  let sizeBytes = fileStat.size;
  let mime: 'video/mp4' | 'video/quicktime';
  let fileName = path.basename(trimmed) || 'input.mp4';
  try {
    if (MP4_OR_MOV_EXTS.has(ext)) {
      mime = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
    } else if (REMUXABLE_EXTS.has(ext)) {
      const remuxed = await remuxToFaststartMp4(trimmed, signal);
      if (!remuxed) throw unsupportedFormatError(ext);
      tempDirs.push(remuxed.tmpDir);
      uploadPath = remuxed.outPath;
      sizeBytes = (await stat(uploadPath)).size;
      mime = 'video/mp4';
      fileName = `${path.basename(trimmed, ext) || 'input'}.mp4`;
      if (sizeBytes > AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES) throw isTooLargeError(sizeBytes);
    } else {
      throw unsupportedFormatError(ext);
    }

    let probedFps: number | undefined;
    try {
      const probe = await probeMedia(uploadPath, signal);
      const maxSec = maxDurationForUpscale(modelId, extraParams);
      if (probe.durationSec > maxSec) {
        throw new AiapbotRequestError(
          400,
          `Video exceeds the ${maxSec}s maximum duration for Aiapbot video upscale (${Math.ceil(probe.durationSec)}s).`,
          { gatewayCode: 'PARAM_INVALID' },
        );
      }
      if (typeof probe.fps === 'number' && Number.isFinite(probe.fps) && probe.fps > 0) {
        probedFps = Math.min(120, Math.max(15, Math.round(probe.fps)));
      }
    } catch (error) {
      if (error instanceof AiapbotRequestError) throw error;
      signal.throwIfAborted();
      // fail-open: ffprobe may be missing in stripped/offline environments; gateway enforces duration and format.
    }

    const identity = `file:${trimmed}:${fileStat.size}:${Math.trunc(fileStat.mtimeMs)}`;
    return { media: { kind: 'file', uploadPath, sizeBytes, mime, fileName, identity }, probedFps, tempDirs };
  } catch (error) {
    while (tempDirs.length) {
      // fail-open: best-effort temp directory cleanup on validation error.
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

async function probeLocalFpsBestEffort(video: string | Buffer | undefined, signal: AbortSignal): Promise<number | undefined> {
  if (typeof video !== 'string') return undefined;
  const trimmed = video.trim();
  if (!trimmed || /^(?:https?|data):/i.test(trimmed)) return undefined;
  try {
    const probe = await probeMedia(trimmed, signal);
    if (typeof probe.fps === 'number' && Number.isFinite(probe.fps) && probe.fps > 0) {
      return Math.min(120, Math.max(15, Math.round(probe.fps)));
    }
  } catch {
    signal.throwIfAborted();
    // fail-open: best-effort local fps hint for Scheme C; missing/unreadable copy does not block source_job_id.
  }
  return undefined;
}

function quickVideoIdentity(video: string | Buffer | undefined): string {
  if (video === undefined) return '';
  if (Buffer.isBuffer(video)) return `buf:${createHash('sha256').update(video).digest('hex')}`;
  const trimmed = video.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return `url:${trimmed}`;
  if (/^data:/i.test(trimmed)) return `data:${createHash('sha256').update(trimmed).digest('hex')}`;
  return `file:${trimmed}`;
}

export async function prepareAiapbotVideoUpscale(
  model: AiapbotManifestModel,
  req: VideoGenerationRequest & { apiKey: string },
  ctx: AiapbotUpscaleContext,
): Promise<PreparedAiapbotUpscale> {
  if (!model.supportedModes.includes('upscale')) {
    throw new Error(`${model.id} does not support upscale. Supported modes: ${model.supportedModes.join(', ')}.`);
  }
  const sourceJobId = req.sourceJobId?.trim() || undefined;
  const canTrySourceJob = Boolean(
    sourceJobId && (req.sourceAccountHash === undefined || (Boolean(req.sourceAccountHash.trim()) && req.sourceAccountHash === accountHash(req.apiKey))),
  );
  const tempDirs: string[] = [];
  const cleanup = async () => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      // fail-open: best-effort temp directory cleanup.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  const eagerPrepared = canTrySourceJob
    ? undefined
    : await prepareVideoMedia(req.video, model.id, req.extraParams, ctx.signal);
  if (eagerPrepared) tempDirs.push(...eagerPrepared.tempDirs);

  try {
    const probedFps = eagerPrepared
      ? eagerPrepared.probedFps
      : (typeof req.extraParams?.fps === 'number' && Number.isFinite(req.extraParams.fps)
        ? undefined
        : await probeLocalFpsBestEffort(req.video, ctx.signal));
    if (!canTrySourceJob && (!eagerPrepared || eagerPrepared.media.kind === 'none')) {
      throw new Error(`${model.id} upscale requires an input video.`);
    }
    const fps = typeof req.extraParams?.fps === 'number' && Number.isFinite(req.extraParams.fps)
      ? Math.min(120, Math.max(15, Math.round(req.extraParams.fps)))
      : (probedFps ?? 30);

    // Dry-run validate resolution, resolution_limit, fps, source_job_id, and model-specific params BEFORE any upload.
    const validationDraft = canTrySourceJob
      ? { mode: 'upscale', prompt: '', sourceJobId, resolution: req.resolution, fps, extraParams: req.extraParams }
      : {
          mode: 'upscale',
          prompt: '',
          videoUrl: eagerPrepared!.media.kind === 'http'
            ? eagerPrepared!.media.url
            : eagerPrepared!.media.kind === 'inline'
              ? eagerPrepared!.media.dataUrl
              : 'https://placeholder.invalid/video.mp4',
          resolution: req.resolution,
          fps,
          extraParams: req.extraParams,
        };
    const validatedWire = buildAiapbotVideoWire(model, validationDraft, req.model);
    const requestFingerprint = createHash('sha256').update(JSON.stringify([
      model.id,
      validatedWire.resolution ?? '',
      validatedWire.resolution_limit ?? '',
      validatedWire.fps ?? 30,
      canTrySourceJob ? sourceJobId : '',
      eagerPrepared ? (eagerPrepared.media.kind === 'none' ? '' : eagerPrepared.media.identity) : quickVideoIdentity(req.video),
      req.extraParams ?? {},
    ])).digest('hex');

    const postGeneration = async (wire: AiapbotVideoWire, idempotencySuffix: string) => {
      const response = await ctx.request(`${ctx.baseUrl}/video/generations`, {
        method: 'POST',
        headers: {
          ...aiapbotHeaders(req.apiKey, true),
          'Idempotency-Key': deriveIdempotencyKey(req.idempotencyKey, requestFingerprint, idempotencySuffix),
        },
        body: JSON.stringify(wire),
        signal: submitSignal(ctx.clock),
      });
      const body = await readJson(response, req.apiKey, req.prompt);
      if (!response.ok) throw httpError(response.status, body, req.apiKey, req.prompt);
      const id = readId(body, { allowRequestId: true });
      if (!id) throw new Error('Aiapbot did not return a video task ID.');
      return id;
    };

    const key = req.idempotencyKey
      ? createHash('sha256').update(JSON.stringify([ctx.baseUrl, req.apiKey, req.idempotencyKey, requestFingerprint])).digest('hex')
      : '';

    const hasFallbackInput = req.video !== undefined && (typeof req.video !== 'string' || Boolean(req.video.trim()));
    const submit = async (): Promise<string> => {
      try {
        // Path C: zero-upload chaining from same-account upstream MaaS job (no eager local size/format block).
        if (canTrySourceJob && sourceJobId) {
          const srcWire = buildAiapbotVideoWire(model, {
            mode: 'upscale', prompt: '', sourceJobId, resolution: req.resolution, fps, extraParams: req.extraParams,
          }, req.model);
          try {
            return await postGeneration(srcWire, 'upscale-src');
          } catch (error) {
            if (!hasFallbackInput || !isSourceJobFallbackError(error)) throw error;
          }
        }

        const prepared = eagerPrepared ?? await prepareVideoMedia(req.video, model.id, req.extraParams, ctx.signal);
        if (!eagerPrepared) tempDirs.push(...prepared.tempDirs);
        const media = prepared.media;
        const fallbackFps = typeof req.extraParams?.fps === 'number' && Number.isFinite(req.extraParams.fps)
          ? Math.min(120, Math.max(15, Math.round(req.extraParams.fps)))
          : (prepared.probedFps ?? fps);
        if (media.kind === 'none') {
          throw new Error(`${model.id} upscale requires an input video.`);
        }
        if (media.kind === 'http') {
          const httpWire = buildAiapbotVideoWire(model, {
            mode: 'upscale', prompt: '', videoUrl: media.url, resolution: req.resolution, fps: fallbackFps, extraParams: req.extraParams,
          }, req.model);
          return await postGeneration(httpWire, 'upscale-http');
        }
        if (media.kind === 'inline') {
          const inlineWire = buildAiapbotVideoWire(model, {
            mode: 'upscale', prompt: '', videoUrl: media.dataUrl, resolution: req.resolution, fps: fallbackFps, extraParams: req.extraParams,
          }, req.model);
          try {
            return await postGeneration(inlineWire, 'upscale-inline');
          } catch (error) {
            if (!(error instanceof AiapbotRequestError) || error.status !== 413) throw error;
            const decoded = decodeBoundedBase64(media.base64Payload, AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES);
            const downloadUrl = await uploadBufferViaPresigned(decoded, media.mime, media.fileName, req.apiKey, req.prompt, ctx);
            const presignedWire = buildAiapbotVideoWire(model, {
              mode: 'upscale', prompt: '', videoUrl: downloadUrl, resolution: req.resolution, fps: fallbackFps, extraParams: req.extraParams,
            }, req.model);
            return await postGeneration(presignedWire, 'upscale-presign');
          }
        }
        const bytes = media.kind === 'buffer' ? media.bytes : await readFile(media.uploadPath);
        const downloadUrl = await uploadBufferViaPresigned(bytes, media.mime, media.fileName, req.apiKey, req.prompt, ctx);
        const presignedWire = buildAiapbotVideoWire(model, {
          mode: 'upscale', prompt: '', videoUrl: downloadUrl, resolution: req.resolution, fps: fallbackFps, extraParams: req.extraParams,
        }, req.model);
        return await postGeneration(presignedWire, 'upscale-presign');
      } finally {
        await cleanup();
      }
    };

    return { key, submit, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
