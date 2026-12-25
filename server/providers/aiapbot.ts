import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelDescriptor, ProviderConfig, ProviderTestResult } from '../../shared/types.ts';
import {
  AIAPBOT_PRODUCTION_MODELS,
  AIAPBOT_PROVIDER_ID,
  aliasAiapbotModelId,
  aiapbotManifestModel,
  aiapbotModelDescriptor,
  assertAiapbotBaseUrl,
  buildAiapbotVideoWire,
  canonicalAiapbotVideoMode,
  defaultAiapbotVideoModelId,
  genericAiapbotModel,
  intersectAiapbotCatalog,
  manifestFromListedModel,
  modelsFromCatalogRows,
  pickUnpinnedAiapbotModel,
  type AiapbotManifestModel,
  type AiapbotModality,
  type AiapbotVideoWire,
} from '../../shared/aiapbot-models.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { isModelAvailable, modelMatchesMediaMode, speechVoiceState } from '../../shared/model-capabilities.ts';
import type { DnsResolver } from '../net/public-ip.ts'; import {
  AiapbotPortalError, aiapbotBillingOpenError, aiapbotHeaders, aiapbotPortalError, assertNotFakeIpGateway, cancelResponseBody, downloadResult,
  errorText, httpError, imageBuffers, inferMediaMime, raceAbort, readBoundedBytes, readBoundedJson, readBoundedText,
  readId, readJson, readStatus, readVideoUrl, redactAiapbotError, submitSignal, type AiapbotFetch,
} from './aiapbot-http.ts';
import { SAFE_DOWNLOAD_LIMITS } from './safe-download.ts';
import { clearImageTaskKeys, recordImageTaskKey } from './aiapbot-images.ts';
import { enrichAiapbotImageCapabilities, resolveAiapbotImageSize } from './aiapbot-image-size.ts';
import { fitAiapbotVideoFrame } from './aiapbot-video-frames.ts';
import { normalizeAiapbotSpeechOutput, repairStreamingWavBuffer } from './aiapbot-speech-format.ts';
import { toAtlasMediaInput } from './atlascloud.ts';
import { generateCompatibleText, type CompatibleTextOptions } from './compatible.ts';
import { MissingProviderCredentialsError, VideoPendingError, VideoRecoveryAccessError } from './errors.ts';
import { dedupeOpenDesignVideoReferenceImages } from './opendesign.ts';
import type { AudioGenerationRequest, ImageGenerationRequest, TextGenerationRequest, VideoGenerationRequest } from './store.ts';

export { AiapbotRequestError, AiapbotPortalError, aiapbotPortalError, redactAiapbotError, type AiapbotFetch } from './aiapbot-http.ts';

const POLL_INTERVAL_MS = 5_000;
const POLL_5XX_LIMIT = 3;
const IN_PROGRESS = new Set(['queued', 'running', 'processing', 'pending']);
const SUCCESS = new Set(['succeeded']);
const TERMINAL = new Set(['failed', 'cancelled', 'canceled']);

export interface AiapbotClock {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

const defaultClock: AiapbotClock = {
  now: () => Date.now(),
  wait: (ms, signal) => delay(ms, undefined, { signal }),
};

function pollSignal(caller: AbortSignal | undefined, clock: AiapbotClock | undefined, timeoutMs: number) {
  if (clock) return caller ?? new AbortController().signal;
  const deadline = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, deadline]) : deadline;
}

export const AIAPBOT_ORDER_WORKSPACE = 'aiapbot';

export function aiapbotAccountHash(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex');
}

function billingStillOpen(id: string, kind = 'video'): Error {
  return aiapbotBillingOpenError(id, kind);
}

export function classifyStatus(status: string): 'progress' | 'success' | 'terminal' | 'unknown' {
  const key = status.trim().toLowerCase();
  if (IN_PROGRESS.has(key)) return 'progress';
  if (SUCCESS.has(key)) return 'success';
  if (TERMINAL.has(key)) return 'terminal';
  return 'unknown';
}

function catalogRows(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)) {
    return (body as { data: unknown[] }).data;
  }
  return [];
}

function catalogIds(rows: unknown[]): string[] {
  const ids: string[] = [];
  for (const item of rows) {
    if (typeof item === 'string' && item.trim()) ids.push(item.trim());
    else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const id = (item as { id: string }).id.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

export async function listAiapbotModels(opts: {
  baseUrl?: string;
  apiKey: string;
  signal?: AbortSignal;
  request?: AiapbotFetch;
  manifest?: readonly AiapbotManifestModel[];
}): Promise<{ models: ModelDescriptor[]; failed: boolean }> {
  const manifest = opts.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const unavailable = (reason: string) => ({
    models: manifest.map((model) => aiapbotModelDescriptor(model, false, reason)),
    failed: true,
  });
  const baseUrl = assertAiapbotBaseUrl(opts.baseUrl);
  const request = opts.request ?? fetch;
  let response: Response;
  try {
    response = await request(`${baseUrl}/models`, {
      method: 'GET',
      headers: aiapbotHeaders(opts.apiKey, true),
      signal: opts.signal,
    });
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return unavailable('Aiapbot catalog request failed.');
  }
  if (response.status === 402) { await cancelResponseBody(response); throw aiapbotPortalError(); }
  if (!response.ok) { await cancelResponseBody(response); return unavailable('Aiapbot catalog request failed.'); }
  try {
    const rows = catalogRows(await readJson(response, opts.apiKey));
    const models = opts.manifest
      ? intersectAiapbotCatalog(catalogIds(rows), manifest, 'This model is not listed by the Aiapbot catalog.')
      : modelsFromCatalogRows(rows);
    await enrichAiapbotImageCapabilities(models, { baseUrl, apiKey: opts.apiKey, request, signal: opts.signal });
    return { models, failed: false };
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof AiapbotPortalError) throw error;
    return unavailable('Aiapbot catalog request failed.');
  }
}

export type AiapbotRoute =
  | { action: 'skip' }
  | { action: 'missing-key'; message: string }
  | { action: 'unavailable'; modelId: string; message: string }
  | { action: 'use'; provider: ProviderConfig; modelId: string };

export function routeAiapbotModel(input: {
  rawId: string;
  resolvedId: string;
  modality: ModelDescriptor['modality'];
  explicitProviderId?: string;
  providers: readonly ProviderConfig[];
  mode?: string;
  manifest?: readonly AiapbotManifestModel[];
}): AiapbotRoute {
  const manifest = input.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const explicit = input.explicitProviderId?.trim();
  if (explicit && explicit !== AIAPBOT_PROVIDER_ID) return { action: 'skip' };

  const provider = input.providers.find((item) => item.id === AIAPBOT_PROVIDER_ID || item.kind === 'aiapbot');
  const ready = Boolean(provider?.enabled && provider.kind === 'aiapbot' && provider.apiKey?.trim());
  const raw = input.rawId.trim();
  const resolved = input.resolvedId.trim();
  const canonical = aliasAiapbotModelId(raw, manifest) ?? aliasAiapbotModelId(resolved, manifest);
  const lfRequest = raw.toLowerCase().startsWith('lf/') || resolved.toLowerCase().startsWith('lf/');
  const explicitAiapbot = explicit === AIAPBOT_PROVIDER_ID;

  if (!explicitAiapbot && !ready) {
    if (!lfRequest) return { action: 'skip' };
    if (!provider?.enabled) {
      return { action: 'missing-key', message: 'Aiapbot is disabled. Enable it in Settings and add an API key.' };
    }
    return { action: 'missing-key', message: 'Aiapbot API key is missing. Add it in Settings.' };
  }
  if (!explicitAiapbot && !canonical && !lfRequest) return { action: 'skip' };
  if (!provider || provider.kind !== 'aiapbot') {
    return { action: 'missing-key', message: 'Aiapbot provider is not configured.' };
  }
  if (!provider.enabled) {
    return { action: 'missing-key', message: 'Aiapbot is disabled. Enable it in Settings and add an API key.' };
  }
  if (!provider.apiKey?.trim()) {
    return { action: 'missing-key', message: 'Aiapbot API key is missing. Add it in Settings.' };
  }

  let modelId = canonical;
  if (!modelId && explicitAiapbot && !raw && input.modality === 'video') {
    modelId = defaultAiapbotVideoModelId(input.mode);
  }
  if (!modelId || !aiapbotManifestModel(modelId, manifest)) {
    const lfId = [raw, resolved].find((item) => item.toLowerCase().startsWith('lf/'));
    if (lfId) return { action: 'use', provider, modelId: lfId };
    return {
      action: 'unavailable',
      modelId: modelId || raw || resolved || AIAPBOT_PROVIDER_ID,
      message: 'This model is not in the Aiapbot manifest.',
    };
  }
  const model = aiapbotManifestModel(modelId, manifest)!;
  if (model.modality !== input.modality) {
    return {
      action: 'unavailable',
      modelId: model.id,
      message: `${model.id} is a ${model.modality} model and cannot be used for ${input.modality}.`,
    };
  }
  const requestedMode = /video-extend/i.test(raw) || /video-extend/i.test(resolved)
    ? 'video-extend'
    : input.mode ? canonicalAiapbotVideoMode(input.mode) : '';
  if (requestedMode && model.supportedModes.length && !model.supportedModes.includes(requestedMode)) {
    return {
      action: 'unavailable',
      modelId: model.id,
      message: `${model.id} does not support ${requestedMode}. Supported modes: ${model.supportedModes.join(', ')}.`,
    };
  }
  return { action: 'use', provider, modelId: model.id };
}

function runtimeModel(
  id: string,
  modality: AiapbotModality,
  manifest?: readonly AiapbotManifestModel[],
  listed?: ModelDescriptor,
): AiapbotManifestModel | undefined {
  const known = aiapbotManifestModel(id, manifest ?? AIAPBOT_PRODUCTION_MODELS);
  if (known) return known.modality === modality ? known : undefined;
  if (listed && listed.id === id && listed.modality === modality) {
    const fromList = manifestFromListedModel(listed);
    if (fromList?.modality === modality) return fromList;
  }
  if (manifest || !id.startsWith('lf/')) return undefined;
  return genericAiapbotModel(id, modality);
}

function rememberTask(accepted: Map<string, Promise<string>>, key: string, pending: Promise<string>) {
  accepted.set(key, pending);
  const forget = () => { if (accepted.get(key) === pending) accepted.delete(key); };
  void pending.then(() => {
    const timer = setTimeout(forget, 60 * 60_000);
    timer.unref?.();
  }, forget);
}

async function encodeMedia(input: string | Buffer, apiKey: string, mimeHint?: string): Promise<string> {
  try {
    if (Buffer.isBuffer(input)) {
      const repaired = repairStreamingWavBuffer(input);
      return await toAtlasMediaInput(repaired, repaired !== input ? 'audio/wav' : inferMediaMime(input, mimeHint));
    }
    const trimmed = input.trim();
    const mime = inferMediaMime(trimmed, mimeHint);
    if (!/^(?:https?|data):/i.test(trimmed) && (!mime || mime.startsWith('audio/'))) {
      const { readFile } = await import('node:fs/promises');
      const bytes = await readFile(trimmed);
      const repaired = repairStreamingWavBuffer(bytes);
      return await toAtlasMediaInput(repaired, repaired !== bytes ? 'audio/wav' : mime);
    }
    return await toAtlasMediaInput(trimmed, mime);
  } catch (error) {
    if (error instanceof Error && error.name === 'NodeValidationError') throw error;
    throw new Error(`Could not read the reference media. ${redactAiapbotError(error instanceof Error ? error.message : '', apiKey)}`);
  }
}

async function videoPayload(
  model: AiapbotManifestModel,
  req: VideoGenerationRequest,
  apiKey: string,
): Promise<AiapbotVideoWire> {
  const imageFrame = req.image ? await fitAiapbotVideoFrame(req.image) : undefined;
  const lastFrame = req.lastImage ? await fitAiapbotVideoFrame(req.lastImage) : undefined;
  const imageUrl = imageFrame ? await encodeMedia(imageFrame.media, apiKey, imageFrame.mimeType) : undefined;
  const lastImageUrl = lastFrame ? await encodeMedia(lastFrame.media, apiKey, lastFrame.mimeType) : undefined;
  const uniqueRefs = dedupeOpenDesignVideoReferenceImages({
    image: req.image,
    lastImage: req.lastImage,
    referenceImages: req.referenceImages,
  });
  const referenceImageUrls: string[] = [];
  for (const reference of uniqueRefs) {
    const fitted = await fitAiapbotVideoFrame(reference);
    referenceImageUrls.push(await encodeMedia(fitted.media, apiKey, fitted.mimeType));
  }
  const videoUrl = req.video ? await encodeMedia(req.video, apiKey, 'video/mp4') : undefined;
  const audioUrl = req.audio ? await encodeMedia(req.audio, apiKey, 'audio/mpeg') : undefined;
  return buildAiapbotVideoWire(model, {
    mode: req.mode,
    prompt: req.prompt,
    imageUrl,
    lastImageUrl,
    referenceImageUrls,
    videoUrl,
    audioUrl,
    duration: req.duration,
    resolution: req.resolution,
    aspectRatio: req.aspectRatio,
  }, req.model);
}

async function validateVideo(buffer: Buffer, signal: AbortSignal): Promise<void> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Aiapbot videos.');
  await validateMp4Buffer(buffer, ffmpeg, signal);
}

export async function videoFromSuccess(
  request: AiapbotFetch | undefined,
  baseUrl: string,
  id: string,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string, env?: Readonly<Record<string, string | undefined>>,
): Promise<Buffer> {
  const direct = readVideoUrl(body);
  if (direct) {
    const downloaded = await downloadResult(request, direct, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
    await validateVideo(downloaded.buffer, signal);
    return downloaded.buffer;
  }
  const resultUrl = `${baseUrl}/video/jobs/${encodeURIComponent(id)}/result`;
  const response = await (request ?? fetch)(resultUrl, {
    method: 'GET',
    headers: aiapbotHeaders(apiKey),
    redirect: 'manual',
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    await cancelResponseBody(response);
    if (!location) throw new Error('Aiapbot result URL must be a public https address.');
    let nextUrl: string;
    try { nextUrl = new URL(location, resultUrl).href; } catch { throw new Error('Aiapbot result URL must be a public https address.'); }
    const downloaded = await downloadResult(request, nextUrl, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
    await validateVideo(downloaded.buffer, signal);
    return downloaded.buffer;
  }
  if (response.status === 402) { await cancelResponseBody(response); throw aiapbotPortalError(id); }
  if (!response.ok) throw httpError(response.status, await readBoundedText(response, signal), apiKey, prompt, id);
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('json')) {
    const json = await readBoundedJson(response, apiKey, signal, prompt);
    const url = readVideoUrl(json);
    if (!url) throw new Error('Aiapbot result did not include a video URL.');
    const downloaded = await downloadResult(request, url, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
    await validateVideo(downloaded.buffer, signal);
    return downloaded.buffer;
  }
  const buffer = await readBoundedBytes(response, SAFE_DOWNLOAD_LIMITS.video, signal);
  await validateVideo(buffer, signal);
  return buffer;
}

export async function generateAiapbotVideo(
  req: VideoGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  accepted: Map<string, Promise<string>>,
  options: {
    request?: AiapbotFetch;
    clock?: AiapbotClock;
    manifest?: readonly AiapbotManifestModel[]; descriptor?: ModelDescriptor;
    env?: Readonly<Record<string, string | undefined>>; resolve?: DnsResolver;
  } = {},
): Promise<{ predictionId: string; outputs: Array<{ buffer: Buffer; mimeType: string }> }> {
  const model = runtimeModel(req.model, 'video', options.manifest, options.descriptor);
  if (!model) {
    throw new Error(`${req.model} is not an Aiapbot video model.`);
  }
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const clock = options.clock ?? defaultClock;
  const signal = pollSignal(req.signal, options.clock, model.pollBudgetMs + 60_000);
  signal.throwIfAborted();
  const payload = await videoPayload(model, req, req.apiKey);
  const submit = async () => {
    const response = await request(`${baseUrl}/video/generations`, {
      method: 'POST', headers: aiapbotHeaders(req.apiKey, true), body: JSON.stringify(payload), signal: submitSignal(options.clock),
    });
    const body = await readJson(response, req.apiKey, req.prompt);
    if (!response.ok) throw httpError(response.status, body, req.apiKey, req.prompt);
    const id = readId(body);
    if (!id) throw new Error('Aiapbot did not return a video task ID.');
    return id;
  };
  const key = req.idempotencyKey
    ? createHash('sha256').update(JSON.stringify([baseUrl, req.apiKey, req.idempotencyKey, payload])).digest('hex')
    : '';
  let id: string;
  signal.throwIfAborted();
  await req.onQueueState?.({ status: 'running', reason: 'direct' });
  let existing = key ? accepted.get(key) : undefined;
  if (!existing) {
    signal.throwIfAborted();
    if (!options.request || options.resolve) await assertNotFakeIpGateway(baseUrl, { env: options.env, resolve: options.resolve });
    await req.beforeDispatch?.();
    signal.throwIfAborted();
    existing = key ? accepted.get(key) : undefined;
  }
  if (existing) {
    id = await raceAbort(existing, signal);
  } else {
    const pendingSubmit = submit();
    if (key) rememberTask(accepted, key, pendingSubmit);
    id = await raceAbort(pendingSubmit, signal);
  }
  const receipt = {
    taskId: id, taskUrl: `${baseUrl}/video/jobs/${encodeURIComponent(id)}`, workspaceId: AIAPBOT_ORDER_WORKSPACE,
    accountHash: aiapbotAccountHash(req.apiKey), modelId: model.id, providerId: AIAPBOT_PROVIDER_ID,
  };
  await req.onReceipt?.({ ...receipt, status: 'pending' });
  const started = clock.now();
  let serverErrors = 0;
  let videoSucceeded = false;
  const pending = async () => {
    if (!videoSucceeded) await req.onReceipt?.({ ...receipt, status: 'pending', waitTimedOut: true });
    return new VideoPendingError(id, true);
  };
  try {
    for (;;) {
      if (signal.aborted || clock.now() - started > model.pollBudgetMs) throw await pending();
      const response = await request(`${baseUrl}/video/jobs/${encodeURIComponent(id)}`, {
        method: 'GET', headers: aiapbotHeaders(req.apiKey, true), signal,
      });
      if (response.status >= 500) {
        serverErrors += 1;
        await cancelResponseBody(response);
        if (serverErrors >= POLL_5XX_LIMIT) throw await pending();
        await clock.wait(POLL_INTERVAL_MS, signal);
        continue;
      }
      const body = await readJson(response, req.apiKey, req.prompt);
      if (!response.ok) {
        if (response.status === 402) throw aiapbotPortalError(id);
        throw await pending();
      }
      const status = readStatus(body);
      const kind = classifyStatus(status);
      if (kind === 'success') {
        await req.onReceipt?.({ ...receipt, status: 'succeeded' });
        videoSucceeded = true;
        const buffer = await videoFromSuccess(options.request, baseUrl, id, body, req.apiKey, signal, req.prompt, options.env);
        return { predictionId: id, outputs: [{ buffer, mimeType: 'video/mp4' }] };
      }
      if (kind === 'progress') {
        await req.onProgress?.(status);
        await clock.wait(POLL_INTERVAL_MS, signal);
        continue;
      }
      if (kind === 'terminal') await req.onReceipt?.({ ...receipt, status: 'failed' });
      throw new Error(`Aiapbot video task ${id} did not complete (${status || 'unknown status'}). ${redactAiapbotError(errorText(body), req.apiKey, req.prompt)}`.trim());
    }
  } catch (error) {
    if (signal.aborted) throw await pending();
    throw error;
  }
}

export { recoverAiapbotVideo } from './aiapbot-video-recovery.ts';

type AiapbotImageSubmit = { id?: string; body: unknown };
const inflightImageSubmits = new WeakMap<Map<string, Promise<string>>, Map<string, Promise<AiapbotImageSubmit>>>();

function inflightImageMap(accepted: Map<string, Promise<string>>) {
  let map = inflightImageSubmits.get(accepted);
  if (!map) {
    map = new Map();
    inflightImageSubmits.set(accepted, map);
  }
  return map;
}

function imageTaskKey(req: ImageGenerationRequest & { apiKey: string }, baseUrl: string, payload: string) {
  const scope = req.resumeScope?.trim();
  const identity = scope
    ? [scope, req.mode ?? '', req.aspectRatio ?? '', req.resolution ?? '',
      req.referenceImages?.map(ref => typeof ref === 'string' ? ref : `buf:${ref.length}`) ?? []]
    : req.idempotencyKey;
  if (!identity) return '';
  // Hash the exact request bytes, including the ordered references, without serializing them twice.
  return createHash('sha256').update(JSON.stringify([baseUrl, req.apiKey, identity])).update(payload).digest('hex');
}

export async function generateAiapbotImage(
  req: ImageGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: {
    request?: AiapbotFetch;
    clock?: AiapbotClock;
    manifest?: readonly AiapbotManifestModel[]; tasks?: Map<string, Promise<string>>;
    env?: Readonly<Record<string, string | undefined>>; resolve?: DnsResolver;
  } = {},
): Promise<{ predictionId?: string; outputs: Array<{ buffer: Buffer; mimeType: string }> }> {
  const model = runtimeModel(req.model, 'image', options.manifest);
  if (!model) throw new Error(`${req.model} is not an Aiapbot image model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const clock = options.clock ?? defaultClock;
  const signal = pollSignal(req.signal, options.clock, model.pollBudgetMs + 30_000);
  const accountHash = aiapbotAccountHash(req.apiKey);
  const resume = req.resumeImageOrder?.taskId?.trim() ? req.resumeImageOrder : undefined;
  if (resume && resume.accountHash !== accountHash) throw new VideoRecoveryAccessError(403);
  signal.throwIfAborted();
  const readImages = (body: unknown, taskId?: string) => imageBuffers(options.request, body, req.apiKey, signal, req.prompt, taskId, options.env);
  const accepted = options.tasks;
  let key = '';
  let task: Promise<string> | undefined;
  let forget = async () => {};
  let isCurrentTask = () => true;
  let id: string;
  let current: unknown;
  if (resume) {
    id = resume.taskId.trim();
    forget = async () => { if (accepted) clearImageTaskKeys(accepted, id); };
  } else {
    const references: string[] = [];
    for (const reference of req.referenceImages ?? []) references.push(await encodeMedia(reference, req.apiKey));
    const size = await resolveAiapbotImageSize(req, req.apiKey, model.id, baseUrl, request, signal);
    const payload = JSON.stringify({
      model: model.id, prompt: req.prompt, ...(size ? { size } : {}),
      ...(references.length === 1 ? { image: references[0] } : {}), ...(references.length > 1 ? { image: references } : {}),
    });
    const submit = async (): Promise<AiapbotImageSubmit> => {
      const response = await request(`${baseUrl}/images/generations`, { method: 'POST', headers: aiapbotHeaders(req.apiKey, true), body: payload, signal: submitSignal(options.clock) });
      const body = await readJson(response, req.apiKey, req.prompt);
      if (!response.ok) throw httpError(response.status, body, req.apiKey, req.prompt);
      return { id: readId(body) || undefined, body };
    };
    const syncOutputs = async (body: unknown) => {
      const outputs = await readImages(body);
      if (!outputs.length) throw new Error('Aiapbot image response did not include image data.');
      return { outputs };
    };
    key = accepted ? imageTaskKey(req, baseUrl, payload) : '';
    const inflight = accepted && key ? inflightImageMap(accepted) : undefined;
    task = key ? accepted?.get(key) : undefined;
    isCurrentTask = () => task !== undefined && accepted?.get(key) === task;
    forget = async () => { if (isCurrentTask()) accepted?.delete(key); };
    let existing = !task ? inflight?.get(key) : undefined;
    if (!task && !existing) {
      signal.throwIfAborted();
      if (!options.request || options.resolve) await assertNotFakeIpGateway(baseUrl, { env: options.env, resolve: options.resolve });
      await req.beforeDispatch?.();
      signal.throwIfAborted();
      task = key ? accepted?.get(key) : undefined;
      existing = !task ? inflight?.get(key) : undefined;
    }
    if (task) {
      id = await raceAbort(task, signal);
    } else if (existing) {
      const submitted = await raceAbort(existing, signal);
      if (!submitted.id) return syncOutputs(submitted.body);
      id = submitted.id;
      task = accepted?.get(key);
    } else if (accepted && inflight) {
      const tracked = submit().then((result) => {
        if (result.id) {
          task = Promise.resolve(result.id); rememberTask(accepted, key, task); recordImageTaskKey(accepted, result.id, key);
          // fail-open: caller already aborted; keep detached receipt write best-effort without poisoning shared waiters.
          if (signal.aborted) void req.onImageReceipt?.({ taskId: result.id, accountHash, modelId: model.id, status: 'pending', waitTimedOut: true })?.catch(() => {});
        }
        return result;
      }).finally(() => { if (inflight.get(key) === tracked) inflight.delete(key); });
      // fail-open: detached submit stays observed by active waiters and inflight cleanup.
      void tracked.catch(() => {});
      inflight.set(key, tracked);
      const submitted = await raceAbort(tracked, signal);
      if (!submitted.id) return syncOutputs(submitted.body);
      id = submitted.id;
      current = submitted.body;
    } else {
      const submitted = await raceAbort(submit(), signal);
      if (!submitted.id) return syncOutputs(submitted.body);
      id = submitted.id;
      current = submitted.body;
    }
    await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'pending', ...(signal.aborted ? { waitTimedOut: true } : {}) });
    if (signal.aborted) { await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'pending', waitTimedOut: true }); throw billingStillOpen(id, 'image'); }
  }
  let imageSucceeded = false;
  let skipWait = Boolean(resume);
  const unresolved = async () => {
    if (isCurrentTask() && !imageSucceeded) await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'pending', waitTimedOut: true });
    return isCurrentTask() ? billingStillOpen(id, 'image') : new Error(`Aiapbot image task ${id} may still be running. Check the task before resubmitting.`);
  };
  const started = clock.now();
  let serverErrors = 0;
  let initial = current !== undefined;
  let currentStatus = readStatus(current) || 'processing';
  try {
    for (;;) {
      signal.throwIfAborted();
      const kind = classifyStatus(currentStatus);
      if (kind === 'terminal') {
        await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'failed' });
        await forget();
        throw new Error(`Aiapbot image job ${id} did not complete (${currentStatus}).`);
      }
      if (kind === 'success') { await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'succeeded' }); imageSucceeded = true; }
      if (initial || kind === 'success') {
        initial = false;
        const outputs = await readImages(current, id);
        if (outputs.length) {
          if (!imageSucceeded) await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'succeeded' });
          imageSucceeded = true; await forget();
          return { predictionId: id, outputs };
        }
        if (kind === 'success') throw new Error('Aiapbot image job succeeded without image data.');
      }
      if (kind === 'unknown' || clock.now() - started > model.pollBudgetMs) throw await unresolved();
      if (skipWait) skipWait = false; else await clock.wait(POLL_INTERVAL_MS, signal);
      const polled = await request(`${baseUrl}/images/jobs/${encodeURIComponent(id)}`, { method: 'GET', headers: aiapbotHeaders(req.apiKey, true), signal });
      if (polled.status >= 500) {
        serverErrors += 1; await cancelResponseBody(polled);
        if (serverErrors >= POLL_5XX_LIMIT) throw await unresolved();
        continue;
      }
      try { current = await readJson(polled, req.apiKey, req.prompt); } catch (err) { if (!imageSucceeded && !signal.aborted) await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'pending', waitTimedOut: true }); throw err; }
      if (!polled.ok) {
        if (polled.status === 402) { if ((!accepted || isCurrentTask()) && !imageSucceeded) await req.onImageReceipt?.({ taskId: id, accountHash, modelId: model.id, status: 'pending', waitTimedOut: true }); throw aiapbotPortalError(id); }
        throw await unresolved();
      }
      currentStatus = readStatus(current);
      // Let status-less poll payloads try readImages before falling through to unresolved().
      initial = !currentStatus;
    }
  } catch (error) {
    if (signal.aborted) throw await unresolved();
    throw error;
  }
}

export async function generateAiapbotSpeech(
  req: AudioGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<{ buffer: Buffer; mimeType: string }> {
  const model = runtimeModel(req.model, 'audio', options.manifest);
  if (!model) throw new Error(`${req.model} is not an Aiapbot speech model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const signal = req.signal ?? AbortSignal.timeout(120_000);
  signal.throwIfAborted();
  if (!req.prompt.trim()) throw new Error('Speech text is empty.');
  const referenceAudio = req.referenceAudio
    ? await encodeMedia(req.referenceAudio, req.apiKey, 'audio/wav')
    : undefined;
  signal.throwIfAborted();
  await req.beforeDispatch?.();
  const response = await request(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: aiapbotHeaders(req.apiKey, true),
    body: JSON.stringify({
      model: model.id,
      input: req.prompt,
      ...(req.voice?.trim() ? { voice: req.voice.trim() } : {}),
      ...(referenceAudio ? { reference_audio: referenceAudio } : {}),
      response_format: 'mp3',
    }),
    signal,
  });
  if (response.status === 402) { await cancelResponseBody(response); throw aiapbotPortalError(); }
  if (!response.ok) throw httpError(response.status, await readBoundedText(response, signal), req.apiKey, req.prompt);
  const buffer = await readBoundedBytes(response, SAFE_DOWNLOAD_LIMITS.audio, signal);
  if (!buffer.length) throw new Error('Aiapbot speech response was empty.');
  return normalizeAiapbotSpeechOutput(buffer, response.headers.get('content-type')?.split(';')[0]?.trim());
}

export async function generateAiapbotText(
  req: TextGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<Awaited<ReturnType<typeof generateCompatibleText>>> {
  const model = runtimeModel(req.model, 'text', options.manifest);
  if (!model) throw new Error(`${req.model} is not an Aiapbot text model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const textOptions: CompatibleTextOptions = {
    redirect: req.authorizeText ? 'error' : undefined,
    baseUrl, apiKey: req.apiKey, model: model.id,
    messages: req.messages,
    tools: req.tools,
    temperature: req.temperature,
    maxTokens: req.maxTokens,
    stream: req.stream,
    responseFormat: req.responseFormat,
    onDelta: req.onDelta,
    onReasoningDelta: req.onReasoningDelta,
    signal: req.signal,
    httpError: (status, body) => httpError(status, body, req.apiKey),
  };
  return generateCompatibleText(textOptions, request);
}

import { aiapbotDefaultProvider } from './byok-defaults.ts';

export { aiapbotDefaultProvider };

export async function selectAiapbot(input: {
  rawId: string; resolvedId: string; modality: ModelDescriptor['modality']; explicitProviderId?: string;
  providers: readonly ProviderConfig[]; mode?: string; signal?: AbortSignal;
}, fail: { missing(message: string): Error; unavailable(modelId: string, message: string): Error }): Promise<{ model: ModelDescriptor; provider: ProviderConfig } | undefined> {
  const omitted = !input.rawId.trim();
  if (omitted && !input.explicitProviderId?.trim()) return undefined;
  const route = routeAiapbotModel(input);
  if (route.action === 'skip') return undefined;
  if (route.action === 'missing-key') throw fail.missing(route.message);
  if (route.action === 'unavailable' && !omitted) throw fail.unavailable(route.modelId, route.message);
  const provider = route.action === 'use' ? route.provider
    : input.providers.find((item) => item.id === AIAPBOT_PROVIDER_ID || item.kind === 'aiapbot');
  if (!provider || provider.kind !== 'aiapbot' || !provider.apiKey?.trim()) {
    throw fail.unavailable(omitted ? AIAPBOT_PROVIDER_ID : (route.action === 'unavailable' ? route.modelId : AIAPBOT_PROVIDER_ID), route.action === 'unavailable' ? route.message : 'Aiapbot provider is not configured.');
  }
  const listed = await listAiapbotModels({ baseUrl: provider.baseUrl, apiKey: provider.apiKey ?? '', signal: input.signal });
  if (omitted) {
    const modality = input.modality === 'image' || input.modality === 'video' || input.modality === 'audio' || input.modality === 'text'
      ? input.modality : undefined;
    const picked = modality ? pickUnpinnedAiapbotModel(
      listed.models, [provider], modality, input.mode, isModelAvailable,
      (model, mediaModality, mode) => modelMatchesMediaMode(model, mediaModality, mode),
    ) : undefined;
    if (listed.failed || !picked) throw fail.unavailable(AIAPBOT_PROVIDER_ID, 'Aiapbot catalog does not list this model, so it was not sent to another provider.');
    return { model: picked, provider };
  }
  const model = listed.models.find((item) => item.id === (route.action === 'use' ? route.modelId : '') && item.modality === input.modality);
  if (listed.failed || !model || model.available === false) {
    throw fail.unavailable(route.action === 'use' ? route.modelId : AIAPBOT_PROVIDER_ID, 'Aiapbot catalog does not list this model, so it was not sent to another provider.');
  }
  return { model, provider };
}

export async function testAiapbotProviderResult(input: { id: string; baseUrl?: string; apiKey?: string; started: number }): Promise<ProviderTestResult> {
  let listed: Awaited<ReturnType<typeof listAiapbotModels>>;
  try {
    listed = await listAiapbotModels({ baseUrl: input.baseUrl, apiKey: input.apiKey ?? '' });
  } catch (error) {
    if (error instanceof AiapbotPortalError) return { ok: false, message: error.message, latencyMs: Date.now() - input.started };
    throw error;
  }
  const available = listed.models.filter((model) => model.available !== false);
  return {
    ok: !listed.failed && available.length > 0,
    message: listed.failed ? 'Failed to fetch the Aiapbot catalog.' : available.length > 0 ? `Connected (${available.length} models).` : 'Catalog request failed or returned 0 models.',
    models: listed.models.map((model) => ({ ...model, providerId: input.id })),
    modelCount: available.length,
    latencyMs: Date.now() - input.started,
  };
}

export async function loadAiapbotCatalog(
  provider: ProviderConfig, signal: AbortSignal | undefined, reportFailure: (error?: unknown) => void,
): Promise<ModelDescriptor[]> {
  if (!provider.apiKey?.trim()) return [];
  try {
    const listed = await listAiapbotModels({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, signal });
    if (listed.failed) reportFailure();
    return listed.models;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    reportFailure(error);
    const reason = error instanceof AiapbotPortalError ? error.message : 'Aiapbot catalog request failed.';
    return AIAPBOT_PRODUCTION_MODELS.map((model) => aiapbotModelDescriptor(model, false, reason));
  }
}

function requireAiapbotKey(provider: ProviderConfig): string {
  const apiKey = provider.apiKey?.trim();
  if (!apiKey) throw new MissingProviderCredentialsError('Aiapbot API key is missing. Add it in Settings.');
  return apiKey;
}

export async function runAiapbotText(req: TextGenerationRequest, modelId: string, provider: ProviderConfig) {
  const res = await generateAiapbotText({ ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: modelId });
  return { ...res, modelId, providerId: provider.id, estimatedCostUsd: 0 };
}

export async function runAiapbotImage(req: ImageGenerationRequest, modelId: string, provider: ProviderConfig, tasks: Map<string, Promise<string>>, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>, clock?: AiapbotClock, env?: Readonly<Record<string, string | undefined>>) {
  const res = await generateAiapbotImage(
    { ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: modelId },
    { tasks, clock, env },
  );
  return { modelId, providerId: provider.id, predictionId: res.predictionId, estimatedCostUsd: 0, outputs: await save(res.outputs, req.saveToPath) };
}

export async function runAiapbotVideo(req: VideoGenerationRequest, model: ModelDescriptor, provider: ProviderConfig, tasks: Map<string, Promise<string>>, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>, env?: Readonly<Record<string, string | undefined>>) {
  const result = await generateAiapbotVideo({ ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: model.id }, tasks, { descriptor: model, env });
  return { modelId: model.id, providerId: provider.id, predictionId: result.predictionId, estimatedCostUsd: 0, outputs: await save(result.outputs, req.saveToPath) };
}

export async function runAiapbotSpeech(req: AudioGenerationRequest, model: ModelDescriptor, provider: ProviderConfig, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>, unavailable: (modelId: string, message: string) => Error) {
  const { voice, blocked } = speechVoiceState(model, { voiceId: req.voice });
  if (blocked) throw unavailable(model.id, `Invalid TTS voice for ${model.id}. Choose a supported voice.`);
  if (req.referenceAudio) await validateProviderMediaInput(req.referenceAudio, 'audio', { signal: req.signal });
  const speech = await generateAiapbotSpeech({ ...req, voice, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: model.id });
  return { modelId: model.id, voiceId: voice, providerId: provider.id, estimatedCostUsd: 0, outputs: await save([speech], req.saveToPath) };
}
