import {
  assertAiapbotBaseUrl,
  type AiapbotManifestModel,
} from '../../shared/aiapbot-models.ts';
import { canonicalizeAudioRequest } from '../../shared/model-capabilities.ts';
import { speechVoiceState } from '../../shared/speech-voices.ts';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import type { DnsResolver } from '../net/public-ip.ts';
import {
  aiapbotHeaders,
  aiapbotPortalError,
  assertNotFakeIpGateway,
  cancelResponseBody,
  downloadResult,
  errorText,
  httpError,
  readBoundedBytes,
  readBoundedJson,
  readBoundedText,
  readId,
  readJson,
  readStatus,
  redactAiapbotError,
  submitSignal,
  type AiapbotFetch,
} from './aiapbot-http.ts';
import { ProviderRequestError } from './errors.ts';
import { normalizeAiapbotSpeechOutput } from './aiapbot-speech-format.ts';
import { SAFE_DOWNLOAD_LIMITS, decodeBoundedBase64 } from './safe-download.ts';
import type { AudioGenerationRequest } from './store.ts';
import {
  POLL_5XX_LIMIT,
  POLL_INTERVAL_MS,
  classifyStatus,
  defaultClock,
  encodeMedia,
  pollSignal,
  requireAiapbotKey,
  runtimeModel,
  type AiapbotClock,
} from './aiapbot.ts';

function audioBillingOpenError(taskId: string): ProviderRequestError {
  return new ProviderRequestError({
    status: 409,
    code: 'provider_billing_open',
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    taskId,
    safeDetail: `Task ${taskId} may still be billing.`,
    message: `Aiapbot audio task ${taskId} may still be billing. Check the task status before submitting a new request.`,
  });
}

function assertAudioMode(model: { id: string; supportedModes: readonly string[] }, required: 'text-to-speech' | 'text-to-music' | 'text-to-sfx') {
  if (model.supportedModes.length && !model.supportedModes.includes(required)) {
    throw new Error(`${model.id} does not support ${required}. Supported modes: ${model.supportedModes.join(', ')}.`);
  }
}

function readAudioUrl(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  for (const nest of [record, record.output, record.content, Array.isArray(record.data) ? record.data[0] : undefined]) {
    if (!nest || typeof nest !== 'object') continue;
    const entry = nest as Record<string, unknown>;
    for (const key of ['audio_url', 'url', 'result_url'] as const) {
      if (typeof entry[key] === 'string' && entry[key].trim()) return entry[key].trim();
    }
  }
  return '';
}

function readAudioBase64(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  for (const nest of [record, Array.isArray(record.data) ? record.data[0] : undefined]) {
    if (!nest || typeof nest !== 'object') continue;
    const entry = nest as Record<string, unknown>;
    if (typeof entry.b64_json === 'string' && entry.b64_json.trim()) return entry.b64_json.trim();
  }
  return '';
}

async function resolveAiapbotAudioFromJson(
  request: AiapbotFetch | undefined,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt: string,
  taskId: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
  const b64 = readAudioBase64(body);
  if (b64) {
    const buffer = decodeBoundedBase64(b64, SAFE_DOWNLOAD_LIMITS.audio);
    if (buffer.length) return normalizeAiapbotSpeechOutput(buffer, undefined);
  }
  const url = readAudioUrl(body);
  if (url) {
    const downloaded = await downloadResult(request, url, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.audio, taskId, env);
    if (downloaded.buffer.length) return normalizeAiapbotSpeechOutput(downloaded.buffer, downloaded.mimeType);
  }
  return undefined;
}

export async function generateAiapbotSpeech(
  req: AudioGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: { request?: AiapbotFetch; manifest?: readonly AiapbotManifestModel[] } = {},
): Promise<{ buffer: Buffer; mimeType: string }> {
  const model = runtimeModel(req.model, 'audio', options.manifest);
  if (!model) throw new Error(`${req.model} is not an Aiapbot speech model.`);
  assertAudioMode(model, 'text-to-speech');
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
  signal.throwIfAborted();
  const response = await request(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: { ...aiapbotHeaders(req.apiKey, true), ...(req.idempotencyKey?.trim() ? { 'Idempotency-Key': req.idempotencyKey.trim() } : {}) },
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

export async function generateAiapbotMusicOrSfx(
  req: AudioGenerationRequest & { baseUrl?: string; apiKey: string; model: string },
  options: {
    kind: 'music' | 'sfx';
    request?: AiapbotFetch;
    clock?: AiapbotClock;
    manifest?: readonly AiapbotManifestModel[];
    env?: Readonly<Record<string, string | undefined>>;
    resolve?: DnsResolver;
  } = { kind: 'music' },
): Promise<{ predictionId?: string; buffer: Buffer; mimeType: string }> {
  const model = runtimeModel(req.model, 'audio', options.manifest);
  if (!model) throw new Error(`${req.model} is not an Aiapbot audio model.`);
  assertAudioMode(model, options.kind === 'music' ? 'text-to-music' : 'text-to-sfx');
  const baseUrl = assertAiapbotBaseUrl(req.baseUrl);
  const request = options.request ?? fetch;
  const clock = options.clock ?? defaultClock;
  const signal = pollSignal(req.signal, options.clock, model.pollBudgetMs + 30_000);
  signal.throwIfAborted();
  const prompt = req.prompt.trim();
  if (!prompt) throw new Error(`${options.kind === 'music' ? 'Music' : 'Sound effect'} prompt is empty.`);
  if (req.duration !== undefined && (!Number.isFinite(req.duration) || req.duration <= 0 || req.duration > 360)) {
    throw new Error('Audio duration must be between 0 and 360 seconds.');
  }
  const endpoint = options.kind === 'music' ? '/audio/music' : '/audio/sfx';
  if (!options.request || options.resolve) await assertNotFakeIpGateway(baseUrl, { env: options.env, resolve: options.resolve });
  await req.beforeDispatch?.();
  signal.throwIfAborted();
  const response = await request(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: { ...aiapbotHeaders(req.apiKey, true), ...(req.idempotencyKey?.trim() ? { 'Idempotency-Key': req.idempotencyKey.trim() } : {}) },
    body: JSON.stringify({
      model: model.id,
      prompt,
      ...(req.duration !== undefined ? { duration: req.duration } : {}),
    }),
    signal: submitSignal(options.clock),
  });
  if (response.status === 402) { await cancelResponseBody(response); throw aiapbotPortalError(); }
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok) {
    throw httpError(response.status, await readBoundedText(response, signal), req.apiKey, prompt);
  }
  if (!type.includes('json')) {
    const buffer = await readBoundedBytes(response, SAFE_DOWNLOAD_LIMITS.audio, signal);
    if (!buffer.length) throw new Error(`Aiapbot ${options.kind} response was empty.`);
    return normalizeAiapbotSpeechOutput(buffer, type.split(';')[0]?.trim());
  }
  let body = await readJson(response, req.apiKey, prompt);
  const id = readId(body);
  const direct = await resolveAiapbotAudioFromJson(options.request, body, req.apiKey, signal, prompt, id || undefined, options.env);
  if (direct) return { ...(id ? { predictionId: id } : {}), ...direct };
  if (!id) throw new Error(`Aiapbot ${options.kind} response did not include audio data or a job ID.`);

  const started = clock.now();
  let serverErrors = 0;
  try {
    for (;;) {
      if (signal.aborted || clock.now() - started > model.pollBudgetMs) throw audioBillingOpenError(id);
      const polled = await request(`${baseUrl}/audio/jobs/${encodeURIComponent(id)}`, {
        method: 'GET', headers: aiapbotHeaders(req.apiKey, true), signal,
      });
      if (polled.status >= 500) {
        serverErrors += 1;
        await cancelResponseBody(polled);
        if (serverErrors >= POLL_5XX_LIMIT) throw audioBillingOpenError(id);
        await clock.wait(POLL_INTERVAL_MS, signal);
        continue;
      }
      body = await readJson(polled, req.apiKey, prompt);
      if (!polled.ok) {
        if (polled.status === 402) throw aiapbotPortalError(id);
        throw audioBillingOpenError(id);
      }
      const status = readStatus(body);
      const state = classifyStatus(status);
      if (state === 'success') {
        const resolved = await resolveAiapbotAudioFromJson(options.request, body, req.apiKey, signal, prompt, id, options.env);
        if (resolved) return { predictionId: id, ...resolved };
        const resultRes = await request(`${baseUrl}/audio/jobs/${encodeURIComponent(id)}/result`, {
          method: 'GET', headers: aiapbotHeaders(req.apiKey), redirect: 'manual', signal,
        });
        if (resultRes.status >= 300 && resultRes.status < 400) {
          const location = resultRes.headers.get('location');
          await cancelResponseBody(resultRes);
          if (!location) throw new Error('Aiapbot result URL must be a public https address.');
          let nextUrl: string;
          try { nextUrl = new URL(location, `${baseUrl}/audio/jobs/${encodeURIComponent(id)}/result`).href; } catch { throw new Error('Aiapbot result URL must be a public https address.'); }
          const downloaded = await downloadResult(options.request, nextUrl, req.apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.audio, id, options.env);
          return { predictionId: id, ...normalizeAiapbotSpeechOutput(downloaded.buffer, downloaded.mimeType) };
        }
        if (resultRes.status === 402) { await cancelResponseBody(resultRes); throw aiapbotPortalError(id); }
        if (!resultRes.ok) throw httpError(resultRes.status, await readBoundedText(resultRes, signal), req.apiKey, prompt, id);
        const resultType = (resultRes.headers.get('content-type') ?? '').toLowerCase();
        if (resultType.includes('json')) {
          const resultJson = await readBoundedJson(resultRes, req.apiKey, signal, prompt);
          const fromResult = await resolveAiapbotAudioFromJson(options.request, resultJson, req.apiKey, signal, prompt, id, options.env);
          if (fromResult) return { predictionId: id, ...fromResult };
          throw new Error(`Aiapbot ${options.kind} job succeeded without audio data.`);
        }
        const buffer = await readBoundedBytes(resultRes, SAFE_DOWNLOAD_LIMITS.audio, signal);
        if (!buffer.length) throw new Error(`Aiapbot ${options.kind} result was empty.`);
        return { predictionId: id, ...normalizeAiapbotSpeechOutput(buffer, resultType.split(';')[0]?.trim()) };
      }
      if (state === 'progress') {
        await req.onProgress?.(status);
        await clock.wait(POLL_INTERVAL_MS, signal);
        continue;
      }
      throw new Error(`Aiapbot ${options.kind} task ${id} did not complete (${status || 'unknown status'}). ${redactAiapbotError(errorText(body), req.apiKey, prompt)}`.trim());
    }
  } catch (error) {
    if (signal.aborted) throw audioBillingOpenError(id);
    throw error;
  }
}

export async function runAiapbotSpeech(
  req: AudioGenerationRequest,
  model: ModelDescriptor,
  provider: ProviderConfig,
  save: (outputs: Array<{ buffer: Buffer; mimeType: string }>, saveToPath?: string) => Promise<Array<{ buffer: Buffer; mimeType: string }>>,
  unavailable: (modelId: string, message: string) => Error,
  env?: Readonly<Record<string, string | undefined>>,
) {
  const audioMode = canonicalizeAudioRequest(req.mode, req.audioTrackKind);
  const required = audioMode === 'text-to-music' || audioMode === 'text-to-sfx' ? audioMode : 'text-to-speech';
  if (model.supportedModes?.length && !model.supportedModes.includes(required)) {
    throw unavailable(model.id, `${model.id} does not support ${required}. Supported modes: ${model.supportedModes.join(', ')}.`);
  }
  if (required === 'text-to-music' || required === 'text-to-sfx') {
    const res = await generateAiapbotMusicOrSfx(
      { ...req, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: model.id },
      { kind: required === 'text-to-music' ? 'music' : 'sfx', env },
    );
    return { modelId: model.id, providerId: provider.id, predictionId: res.predictionId, estimatedCostUsd: 0, outputs: await save([{ buffer: res.buffer, mimeType: res.mimeType }], req.saveToPath) };
  }
  const { voice, blocked } = speechVoiceState(model, { voiceId: req.voice });
  if (blocked) throw unavailable(model.id, `Invalid TTS voice for ${model.id}. Choose a supported voice.`);
  if (req.referenceAudio) await validateProviderMediaInput(req.referenceAudio, 'audio', { signal: req.signal });
  const speech = await generateAiapbotSpeech({ ...req, voice, baseUrl: provider.baseUrl, apiKey: requireAiapbotKey(provider), model: model.id });
  return { modelId: model.id, voiceId: voice, providerId: provider.id, estimatedCostUsd: 0, outputs: await save([speech], req.saveToPath) };
}
