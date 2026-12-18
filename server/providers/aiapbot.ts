import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelDescriptor, ProviderConfig, ProviderTestResult } from '../../shared/types.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_PRODUCTION_MODELS,
  AIAPBOT_PROVIDER_ID,
  aliasAiapbotModelId,
  aiapbotManifestModel,
  aiapbotModelDescriptor,
  assertAiapbotBaseUrl,
  buildAiapbotVideoWire,
  canonicalAiapbotVideoMode,
  defaultAiapbotVideoModelId,
  intersectAiapbotCatalog,
  type AiapbotManifestModel,
  type AiapbotVideoWire,
} from '../../shared/aiapbot-models.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { toAtlasMediaInput } from './atlascloud.ts';
import { generateCompatibleText, type CompatibleTextOptions } from './compatible.ts';
import { MissingProviderCredentialsError } from './errors.ts';
import type { AudioGenerationRequest, ImageGenerationRequest, TextGenerationRequest, VideoGenerationRequest } from './store.ts';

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

export type AiapbotFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

const POLL_INTERVAL_MS = 5_000;
const POLL_5XX_LIMIT = 3;
const IMAGE_POLL_BUDGET_MS = 120_000;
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

export const AIAPBOT_ORDER_WORKSPACE = 'aiapbot';

export function aiapbotAccountHash(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex');
}

function aiapbotHeaders(apiKey: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey.trim()}`,
    Accept: json ? 'application/json' : '*/*',
    'User-Agent': 'OpenTV/1.0',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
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
  const headers: Record<string, string> = { Accept: '*/*', 'User-Agent': 'OpenTV/1.0' };
  if (url.hostname.toLowerCase() === 'api.aiapbot.com') headers.Authorization = `Bearer ${apiKey.trim()}`;
  return headers;
}

function billingStillOpen(id: string): Error {
  return new Error(
    `Aiapbot video task ${id} is still billing. Retry resumes this order and does not place a new one.`,
  );
}

function errorText(body: unknown): string {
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

function httpError(status: number | undefined, body: unknown, apiKey?: string, prompt?: string): Error {
  if (status === 402) return aiapbotPortalError();
  if (status === undefined) {
    return new Error(`Aiapbot request failed: ${redactAiapbotError(errorText(body), apiKey, prompt)}`);
  }
  return new AiapbotRequestError(status, redactAiapbotError(errorText(body), apiKey, prompt));
}

async function readJson(response: Response, apiKey: string, prompt?: string): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new Error(`Aiapbot returned invalid JSON. ${redactAiapbotError(text, apiKey, prompt)}`, { cause });
  }
}

function readId(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.id === 'string' && record.id.trim()) return record.id.trim();
  if (typeof record.job_id === 'string' && record.job_id.trim()) return record.job_id.trim();
  return '';
}

function readStatus(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (typeof record.status === 'string' && record.status.trim()) return record.status.trim();
  const output = record.output;
  if (output && typeof output === 'object' && typeof (output as { task_status?: unknown }).task_status === 'string') {
    return (output as { task_status: string }).task_status.trim();
  }
  return '';
}

function readVideoUrl(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  const nests = [record, record.output, record.content];
  for (const nest of nests) {
    if (!nest || typeof nest !== 'object') continue;
    const entry = nest as Record<string, unknown>;
    if (typeof entry.video_url === 'string' && entry.video_url.trim()) return entry.video_url.trim();
    if (typeof entry.result_url === 'string' && entry.result_url.trim()) return entry.result_url.trim();
  }
  return '';
}

function classifyStatus(status: string): 'progress' | 'success' | 'terminal' | 'unknown' {
  const key = status.trim().toLowerCase();
  if (IN_PROGRESS.has(key)) return 'progress';
  if (SUCCESS.has(key)) return 'success';
  if (TERMINAL.has(key)) return 'terminal';
  return 'unknown';
}

function catalogIds(body: unknown): string[] {
  const data = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : null;
  if (!data) return [];
  const ids: string[] = [];
  for (const item of data) {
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
  if (response.status === 402) throw aiapbotPortalError();
  if (!response.ok) return unavailable('Aiapbot catalog request failed.');
  try {
    const body = await readJson(response, opts.apiKey);
    const ids = catalogIds(body);
    return {
      models: intersectAiapbotCatalog(ids, manifest, 'This model is not listed by the Aiapbot catalog.'),
      failed: false,
    };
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

function rememberTask(accepted: Map<string, Promise<string>>, key: string, pending: Promise<string>) {
  accepted.set(key, pending);
  const forget = () => { if (accepted.get(key) === pending) accepted.delete(key); };
  void pending.then(() => {
    const timer = setTimeout(forget, 60 * 60_000);
    timer.unref?.();
  }, forget);
}

async function encodeImage(input: string | Buffer, apiKey: string): Promise<string> {
  try {
    return await toAtlasMediaInput(input);
  } catch (error) {
    if (error instanceof Error && error.name === 'NodeValidationError') throw error;
    throw new Error(`Could not read the reference image. ${redactAiapbotError(error instanceof Error ? error.message : '', apiKey)}`);
  }
}

async function videoPayload(
  model: AiapbotManifestModel,
  req: VideoGenerationRequest,
  apiKey: string,
): Promise<AiapbotVideoWire> {
  const references = req.referenceImages ?? [];
  const imageUrl = req.image ? await encodeImage(req.image, apiKey) : undefined;
  const lastImageUrl = req.lastImage ? await encodeImage(req.lastImage, apiKey) : undefined;
  if (references.length) {
    for (const reference of references) await encodeImage(reference, apiKey);
  }
  return buildAiapbotVideoWire(model, {
    mode: req.mode,
    prompt: req.prompt,
    imageUrl,
    lastImageUrl,
    referenceImageCount: references.length,
    video: Boolean(req.video),
    audio: Boolean(req.audio),
    duration: req.duration,
    resolution: req.resolution,
    aspectRatio: req.aspectRatio,
  }, req.model);
}

async function downloadResult(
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
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    return { buffer: Buffer.from(await response.arrayBuffer()), mimeType };
  }
  throw new Error('Aiapbot result URL must be a public https address.');
}

async function validateVideo(buffer: Buffer, signal: AbortSignal): Promise<void> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Aiapbot videos.');
  await validateMp4Buffer(buffer, ffmpeg, signal);
}

async function videoFromSuccess(
  request: AiapbotFetch,
  baseUrl: string,
  id: string,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
): Promise<Buffer> {
  const direct = readVideoUrl(body);
  if (direct) {
    const downloaded = await downloadResult(request, direct, apiKey, signal, prompt);
    await validateVideo(downloaded.buffer, signal);
    return downloaded.buffer;
  }
  const response = await request(`${baseUrl}/video/jobs/${encodeURIComponent(id)}/result`, {
    method: 'GET',
    headers: aiapbotHeaders(apiKey),
    signal,
  });
  if (response.status === 402) throw aiapbotPortalError();
  if (!response.ok) throw httpError(response.status, await response.text(), apiKey, prompt);
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('json')) {
    const json = await readJson(response, apiKey, prompt);
    const url = readVideoUrl(json);
    if (!url) throw new Error('Aiapbot result did not include a video URL.');
    const downloaded = await downloadResult(request, url, apiKey, signal, prompt);
    await validateVideo(downloaded.buffer, signal);
    return downloaded.buffer;
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  await validateVideo(buffer, signal);
  return buffer;
}

export async function generateAiapbotVideo(
  req: VideoGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  accepted: Map<string, Promise<string>>,
  options: {
    request?: AiapbotFetch;
    clock?: AiapbotClock;
    manifest?: readonly AiapbotManifestModel[];
  } = {},
): Promise<{ predictionId: string; outputs: Array<{ buffer: Buffer; mimeType: string }> }> {
  const manifest = options.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const model = aiapbotManifestModel(req.model, manifest);
  if (!model || model.modality !== 'video') {
    throw new Error(`${req.model} is not an Aiapbot video model.`);
  }
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const clock = options.clock ?? defaultClock;
  const timeout = options.clock ? undefined : AbortSignal.timeout(model.pollBudgetMs + 60_000);
  const signals = [req.signal, timeout].filter((item): item is AbortSignal => Boolean(item));
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0] ?? new AbortController().signal;
  signal.throwIfAborted();
  const payload = await videoPayload(model, req, req.apiKey);
  const submit = async () => {
    const response = await request(`${baseUrl}/video/generations`, {
      method: 'POST',
      headers: aiapbotHeaders(req.apiKey, true),
      body: JSON.stringify(payload),
      signal,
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
  signal.throwIfAborted();
  await req.onQueueState?.({ status: 'running', reason: 'direct' });
  await req.beforeDispatch?.();
  if (key && !accepted.has(key)) rememberTask(accepted, key, submit());
  const id = await (key ? accepted.get(key)! : submit());
  const receipt = {
    taskId: id,
    taskUrl: `${baseUrl}/video/jobs/${encodeURIComponent(id)}`,
    workspaceId: AIAPBOT_ORDER_WORKSPACE,
    accountHash: aiapbotAccountHash(req.apiKey),
    modelId: model.id,
    providerId: AIAPBOT_PROVIDER_ID,
  };
  await req.onReceipt?.({ ...receipt, status: 'pending' });
  const started = clock.now();
  let serverErrors = 0;
  try {
    for (;;) {
      if (signal.aborted) throw billingStillOpen(id);
      if (clock.now() - started > model.pollBudgetMs) {
        await req.onReceipt?.({ ...receipt, status: 'pending', waitTimedOut: true });
        throw billingStillOpen(id);
      }
      const response = await request(`${baseUrl}/video/jobs/${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: aiapbotHeaders(req.apiKey, true),
        signal,
      });
      if (response.status >= 500) {
        serverErrors += 1;
        await response.text();
        if (serverErrors >= POLL_5XX_LIMIT) throw billingStillOpen(id);
        await clock.wait(POLL_INTERVAL_MS, signal);
        continue;
      }
      const body = await readJson(response, req.apiKey, req.prompt);
      if (!response.ok) {
        if (response.status === 402) throw aiapbotPortalError();
        throw billingStillOpen(id);
      }
      const status = readStatus(body);
      const kind = classifyStatus(status);
      if (kind === 'success') {
        await req.onReceipt?.({ ...receipt, status: 'succeeded' });
        const buffer = await videoFromSuccess(request, baseUrl, id, body, req.apiKey, signal, req.prompt);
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
    if (signal.aborted) throw billingStillOpen(id);
    throw error;
  }
}

export async function recoverAiapbotVideo(
  order: { taskId: string; workspaceId?: string; accountHash: string },
  apiKey: string | undefined,
  update: (status: 'succeeded' | 'failed' | 'pending') => Promise<void>,
  options: { request?: AiapbotFetch; signal?: AbortSignal } = {},
): Promise<Buffer | undefined> {
  if (order.workspaceId !== AIAPBOT_ORDER_WORKSPACE) throw new Error('Aiapbot cannot recover this video order.');
  const key = apiKey?.trim();
  if (!key || aiapbotAccountHash(key) !== order.accountHash) {
    throw billingStillOpen(order.taskId);
  }
  const request = options.request ?? fetch;
  const signal = options.signal ?? AbortSignal.timeout(60_000);
  const response = await request(`${AIAPBOT_BASE_URL}/video/jobs/${encodeURIComponent(order.taskId)}`, {
    method: 'GET',
    headers: aiapbotHeaders(key, true),
    signal,
  });
  if (!response.ok) {
    await update('pending');
    return undefined;
  }
  const body = await readJson(response, key);
  const kind = classifyStatus(readStatus(body));
  if (kind === 'terminal') {
    await update('failed');
    return undefined;
  }
  if (kind !== 'success') {
    await update('pending');
    return undefined;
  }
  const buffer = await videoFromSuccess(request, AIAPBOT_BASE_URL, order.taskId, body, key, signal);
  await update('succeeded');
  return buffer;
}

function imageItems(body: unknown): Array<{ b64_json?: string; url?: string }> {
  if (!body || typeof body !== 'object') return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.filter((item): item is { b64_json?: string; url?: string } => Boolean(item) && typeof item === 'object');
}

async function imageBuffers(
  request: AiapbotFetch,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  const items = imageItems(body);
  const directUrl = !items.length && body && typeof body === 'object' && typeof (body as { url?: unknown }).url === 'string'
    ? (body as { url: string }).url
    : '';
  const out: Array<{ buffer: Buffer; mimeType: string }> = [];
  const takeUrl = async (url: string) => {
    const downloaded = await downloadResult(request, url, apiKey, signal, prompt);
    out.push({
      buffer: downloaded.buffer,
      mimeType: downloaded.mimeType === 'application/octet-stream' ? 'image/png' : downloaded.mimeType,
    });
  };
  for (const item of items) {
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      const buffer = Buffer.from(item.b64_json, 'base64');
      out.push({
        buffer,
        mimeType: buffer[0] === 0xff && buffer[1] === 0xd8 ? 'image/jpeg' : 'image/png',
      });
    } else if (typeof item.url === 'string' && item.url.trim()) {
      await takeUrl(item.url.trim());
    }
  }
  if (!out.length && directUrl) await takeUrl(directUrl);
  return out;
}

export async function generateAiapbotImage(
  req: ImageGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; clock?: AiapbotClock; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<{ predictionId?: string; outputs: Array<{ buffer: Buffer; mimeType: string }> }> {
  const manifest = options.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const model = aiapbotManifestModel(req.model, manifest);
  if (!model || model.modality !== 'image') throw new Error(`${req.model} is not an Aiapbot image model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const clock = options.clock ?? defaultClock;
  const signal = req.signal ?? (options.clock ? new AbortController().signal : AbortSignal.timeout(IMAGE_POLL_BUDGET_MS + 30_000));
  signal.throwIfAborted();
  await req.beforeDispatch?.();
  const response = await request(`${baseUrl}/images/generations`, {
    method: 'POST',
    headers: aiapbotHeaders(req.apiKey, true),
    body: JSON.stringify({ model: model.id, prompt: req.prompt }),
    signal,
  });
  const body = await readJson(response, req.apiKey, req.prompt);
  if (!response.ok) throw httpError(response.status, body, req.apiKey, req.prompt);
  const immediate = await imageBuffers(request, body, req.apiKey, signal, req.prompt);
  if (immediate.length) return { outputs: immediate };
  const id = readId(body);
  const status = readStatus(body);
  if (!id || !status) throw new Error('Aiapbot image response did not include image data.');
  const started = clock.now();
  let serverErrors = 0;
  let current: unknown = body;
  let currentStatus = status;
  for (;;) {
    const kind = classifyStatus(currentStatus);
    if (kind === 'success') {
      const outputs = await imageBuffers(request, current, req.apiKey, signal, req.prompt);
      if (!outputs.length) throw new Error('Aiapbot image job succeeded without image data.');
      return { predictionId: id, outputs };
    }
    if (kind !== 'progress') {
      throw new Error(`Aiapbot image job ${id} did not complete (${currentStatus || 'unknown status'}).`);
    }
    if (clock.now() - started > IMAGE_POLL_BUDGET_MS) {
      throw new Error(`Aiapbot image poll timed out after ${IMAGE_POLL_BUDGET_MS}ms.`);
    }
    await clock.wait(POLL_INTERVAL_MS, signal);
    const polled = await request(`${baseUrl}/images/jobs/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: aiapbotHeaders(req.apiKey, true),
      signal,
    });
    if (polled.status >= 500) {
      serverErrors += 1;
      await polled.arrayBuffer();
      if (serverErrors >= POLL_5XX_LIMIT) throw new Error(`Aiapbot image poll failed (HTTP ${polled.status}).`);
      continue;
    }
    current = await readJson(polled, req.apiKey, req.prompt);
    if (!polled.ok) throw httpError(polled.status, current, req.apiKey, req.prompt);
    currentStatus = readStatus(current);
  }
}

export async function generateAiapbotSpeech(
  req: AudioGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<{ buffer: Buffer; mimeType: string }> {
  const manifest = options.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const model = aiapbotManifestModel(req.model, manifest);
  if (!model || model.modality !== 'audio') throw new Error(`${req.model} is not an Aiapbot speech model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const signal = req.signal ?? AbortSignal.timeout(120_000);
  signal.throwIfAborted();
  if (!req.prompt.trim()) throw new Error('Speech text is empty.');
  await req.beforeDispatch?.();
  const response = await request(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: aiapbotHeaders(req.apiKey, true),
    body: JSON.stringify({
      model: model.id,
      input: req.prompt,
      ...(req.voice?.trim() ? { voice: req.voice.trim() } : {}),
      response_format: 'mp3',
    }),
    signal,
  });
  if (response.status === 402) throw aiapbotPortalError();
  if (!response.ok) throw httpError(response.status, await response.text(), req.apiKey, req.prompt);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('Aiapbot speech response was empty.');
  const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'audio/mpeg';
  return { buffer, mimeType };
}

export async function generateAiapbotText(
  req: TextGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<Awaited<ReturnType<typeof generateCompatibleText>>> {
  const manifest = options.manifest ?? AIAPBOT_PRODUCTION_MODELS;
  const model = aiapbotManifestModel(req.model, manifest);
  if (!model || model.modality !== 'text') throw new Error(`${req.model} is not an Aiapbot text model.`);
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const textOptions: CompatibleTextOptions = {
    baseUrl,
    apiKey: req.apiKey,
    model: model.id,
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

export function aiapbotDefaultProvider(now: string, apiKey: string): ProviderConfig {
  return {
    id: AIAPBOT_PROVIDER_ID, kind: 'aiapbot', name: 'Aiapbot', enabled: true, baseUrl: AIAPBOT_BASE_URL,
    ...(apiKey ? { apiKey } : {}), notes: 'MaaS channel. Base URL is fixed. Top up in the MaaS Portal.', updatedAt: now,
  };
}

export async function selectAiapbot(input: {
  rawId: string; resolvedId: string; modality: ModelDescriptor['modality']; explicitProviderId?: string;
  providers: readonly ProviderConfig[]; mode?: string; signal?: AbortSignal;
}, fail: { missing(message: string): Error; unavailable(modelId: string, message: string): Error }): Promise<{ model: ModelDescriptor; provider: ProviderConfig } | undefined> {
  const route = routeAiapbotModel(input);
  if (route.action === 'skip') return undefined;
  if (route.action === 'missing-key') throw fail.missing(route.message);
  if (route.action === 'unavailable') throw fail.unavailable(route.modelId, route.message);
  const listed = await listAiapbotModels({ baseUrl: route.provider.baseUrl, apiKey: route.provider.apiKey ?? '', signal: input.signal });
  const model = listed.models.find((item) => item.id === route.modelId && item.modality === input.modality);
  if (listed.failed || !model || model.available === false) {
    throw fail.unavailable(route.modelId, 'Aiapbot catalog does not list this model, so it was not sent to another provider.');
  }
  return { model, provider: route.provider };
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

export async function runAiapbotImage(req: ImageGenerationRequest, modelId: string, provider: ProviderConfig, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>) {
  const res = await generateAiapbotImage({ ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: modelId });
  return { modelId, providerId: provider.id, predictionId: res.predictionId, estimatedCostUsd: 0, outputs: await save(res.outputs, req.saveToPath) };
}

export async function runAiapbotVideo(req: VideoGenerationRequest, modelId: string, provider: ProviderConfig, tasks: Map<string, Promise<string>>, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>) {
  const result = await generateAiapbotVideo({ ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: modelId }, tasks);
  return { modelId, providerId: provider.id, predictionId: result.predictionId, estimatedCostUsd: 0, outputs: await save(result.outputs, req.saveToPath) };
}

export async function runAiapbotSpeech(req: AudioGenerationRequest, modelId: string, provider: ProviderConfig, save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>) {
  const speech = await generateAiapbotSpeech({ ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: modelId });
  return { modelId, providerId: provider.id, estimatedCostUsd: 0, outputs: await save([speech], req.saveToPath) };
}
