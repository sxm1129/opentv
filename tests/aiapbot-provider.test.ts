import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import {
  AiapbotPortalError,
  AiapbotRequestError,
  generateAiapbotImage,
  generateAiapbotSpeech,
  generateAiapbotText,
  generateAiapbotVideo,
  listAiapbotModels,
  recoverAiapbotVideo,
  aiapbotAccountHash,
  redactAiapbotError,
  routeAiapbotModel,
  type AiapbotClock,
  type AiapbotFetch,
} from '../server/providers/aiapbot.ts';
import { DEFAULT_ATLASCLOUD_BASE_URL } from '../server/providers/atlascloud.ts';
import { createWorkflowProviderAdapter, MissingProviderCredentialsError, ModelUnavailableError, ProviderService } from '../server/providers/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_PORTAL_URL,
  AIAPBOT_DEFAULT_AUDIO_MODEL,
  AIAPBOT_DEFAULT_IMAGE_MODEL,
  AIAPBOT_H3_PRICE_LABEL,
  AIAPBOT_PRODUCTION_MODELS,
  aiapbotModelDescriptor,
  aliasAiapbotModelId,
  buildAiapbotVideoWire,
  defaultAiapbotVideoModelId,
  hasReadyAiapbotProvider,
  modelsFromCatalogRows,
  type AiapbotManifestModel,
} from '../shared/aiapbot-models.ts';
import { reconcileNodeParamsForModel, selectMediaModel } from '../shared/model-capabilities.ts';
import { selectTextModels } from '../web/src/platform/models.ts';
import { pickVideoNodeModel } from '../web/src/store/video-node-model.ts';
import type { CanvasNode, ProviderConfig } from '../shared/types.ts';
import { makeValidJpeg, VALID_PNG_BUFFER } from './fixtures/media.ts';

const KEY = 'super-secret-key';
const PROMPT = 'do not log this prompt';
const pixelPng = VALID_PNG_BUFFER.toString('base64');
const completedImage = { status: 'succeeded', data: [{ b64_json: pixelPng }] };
const PRICE = '¥0.385/s · See Portal';

const FIXTURE: readonly AiapbotManifestModel[] = [
  ...AIAPBOT_PRODUCTION_MODELS,
  {
    id: 'lf/fixture-text',
    modality: 'text',
    displayName: 'Fixture Text',
    supportedModes: [],
    pollBudgetMs: 1_000,
    aliases: [],
  },
  {
    id: 'lf/fixture-image',
    modality: 'image',
    displayName: 'Fixture Image',
    supportedModes: ['text-to-image'],
    pollBudgetMs: 30_000,
    aliases: [],
  },
  {
    id: 'lf/fixture-speech',
    modality: 'audio',
    displayName: 'Fixture Speech',
    supportedModes: ['text-to-speech'],
    pollBudgetMs: 30_000,
    aliases: [],
  },
];

function h3(maxDataUrlChars = 6_000_000): AiapbotManifestModel {
  const model = AIAPBOT_PRODUCTION_MODELS.find((item) => item.id === 'lf/minimax-h3');
  if (!model) throw new Error('missing h3 manifest row');
  return { ...model, maxDataUrlChars };
}

function happywan(): AiapbotManifestModel {
  const model = AIAPBOT_PRODUCTION_MODELS.find((item) => item.id === 'lf/happywan');
  if (!model) throw new Error('missing happywan manifest row');
  return model;
}

function clock(): AiapbotClock & { time: number } {
  return {
    time: 0,
    now() { return this.time; },
    async wait(ms: number) { this.time += ms; },
  };
}

function provider(partial: Partial<ProviderConfig> & Pick<ProviderConfig, 'id' | 'kind'>): ProviderConfig {
  return { name: partial.id, enabled: true, ...partial };
}

test('production manifest is video-only and aliases stay on confirmed ids', () => {
  assert.equal(AIAPBOT_PORTAL_URL, 'https://maas.aiapbot.com');
  assert.deepEqual(AIAPBOT_PRODUCTION_MODELS.map((model) => model.id), ['lf/happywan', 'lf/minimax-h3']);
  assert.deepEqual(AIAPBOT_PRODUCTION_MODELS.map((model) => model.modality), ['video', 'video']);
  assert.equal(AIAPBOT_H3_PRICE_LABEL, PRICE);
  assert.equal(AIAPBOT_H3_PRICE_LABEL.includes('$'), false);
  assert.match(happywan().priceLabel ?? '', /Portal/);
  assert.deepEqual(happywan().supportedModes, [
    'text-to-video', 'image-to-video', 'first-last-frame', 'reference-to-video', 'video-to-video', 'lipsync',
  ]);
  assert.equal(happywan().durationMin, 3);
  assert.equal(happywan().durationMax, 45);
  assert.equal(happywan().pollBudgetMs, 360_000);
  assert.equal(h3().pollBudgetMs, 360_000);
  for (const alias of ['alibaba/happywan', 'alibaba/happywan/image-to-video', 'alibaba/happywan/video-extend', 'opendesign:happywan', 'happywan', 'HAPPYWAN-2.2']) {
    assert.equal(aliasAiapbotModelId(alias), 'lf/happywan');
  }
  assert.equal(aliasAiapbotModelId('MiniMax/MiniMax-H3'), 'lf/minimax-h3');
  assert.equal(aliasAiapbotModelId('minimax/h3-developer/image-to-video'), 'lf/minimax-h3');
  assert.equal(aliasAiapbotModelId('lf/seedance'), undefined);
  assert.equal(aliasAiapbotModelId('happyhorse-1.0-t2v'), undefined);
  assert.equal(aliasAiapbotModelId('wan2.7-i2v'), undefined);
  assert.equal(defaultAiapbotVideoModelId('image-to-video'), 'lf/minimax-h3');
  assert.equal(defaultAiapbotVideoModelId('video-extend'), undefined);
  assert.equal(AIAPBOT_DEFAULT_AUDIO_MODEL, 'lf/cosyvoice-v3.5-flash');
  assert.equal(AIAPBOT_DEFAULT_IMAGE_MODEL, 'lf/minimax-h3-image-pro');
  const imageModels = ['lf/minimax-h3-image', AIAPBOT_DEFAULT_IMAGE_MODEL].map((id) => ({
    id, name: id, displayName: id, providerId: 'aiapbot', providerKind: 'aiapbot' as const,
    modality: 'image' as const, categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE'], costTier: 'standard' as const,
    supportedModes: ['text-to-image', 'image-to-image'], available: true,
  }));
  const keyed = [{ id: 'aiapbot', kind: 'aiapbot' as const, enabled: true, apiKey: KEY }];
  assert.equal(selectMediaModel(imageModels, keyed, false, 'image', undefined, 'text-to-image')?.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(selectMediaModel(imageModels, keyed, false, 'image', undefined, 'image-to-image')?.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  const audioModels = ['lf/qwen-audio-3.1-tts-plus', AIAPBOT_DEFAULT_AUDIO_MODEL].map((id) => ({
    id, name: id, displayName: id, providerId: 'aiapbot', providerKind: 'aiapbot' as const,
    modality: 'audio' as const, categories: ['TEXT-TO-SPEECH'], costTier: 'standard' as const,
    supportedModes: ['text-to-speech'], available: true,
  }));
  assert.equal(selectMediaModel(audioModels, keyed, false, 'audio', undefined, 'text-to-speech')?.id, AIAPBOT_DEFAULT_AUDIO_MODEL);
  const liveAudioOnly = audioModels.filter((model) => model.id !== AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(selectMediaModel(liveAudioOnly, keyed, false, 'audio', undefined, 'text-to-speech')?.id, 'lf/qwen-audio-3.1-tts-plus');
  assert.equal(hasReadyAiapbotProvider([{ id: 'aiapbot', kind: 'aiapbot', enabled: true }]), false);
  assert.equal(hasReadyAiapbotProvider([{ id: 'aiapbot', kind: 'aiapbot', enabled: true, apiKey: 'k' }]), true);
});

test('video wire rejects unsupported mode, duration, resolution, and reference roles', () => {
  const model = h3();
  assert.throws(
    () => buildAiapbotVideoWire(happywan(), { mode: 'video-extend', prompt: 'x', aspectRatio: '16:9' }, 'alibaba/happywan/video-extend'),
    /video-extend/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', imageUrl: 'data:image/png;base64,aa' }),
    /does not accept image input/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(model, { mode: 'text-to-video', prompt: 'x', aspectRatio: 'adaptive', duration: 5, resolution: '768P' }),
    /cannot use adaptive/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(model, { mode: 'text-to-video', prompt: 'x', duration: 5, resolution: '768P' }),
    /explicit aspect ratio/,
  );
  for (const duration of [3, 16, 4.5]) {
    assert.throws(
      () => buildAiapbotVideoWire(model, { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', duration, resolution: '768P' }),
      /integer from 4 to 15/,
    );
  }
  assert.throws(
    () => buildAiapbotVideoWire(model, { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', duration: 5, resolution: '4K' }),
    /768P or 2K/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(model, {
      mode: 'image-to-video', prompt: 'x', duration: 5, resolution: '768P', imageUrl: 'data:image/png;base64,aa',
      referenceImageUrls: ['data:image/png;base64,bb'],
    }),
    /reference images/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(model, {
      mode: 'reference-to-video', prompt: 'x', duration: 5, resolution: '768P',
      referenceImageUrls: ['data:image/png;base64,aa', 'data:image/png;base64,bb'],
    }),
    /reference-to-video/,
  );
  const capped = h3(32);
  assert.throws(
    () => buildAiapbotVideoWire(capped, {
      mode: 'image-to-video', prompt: 'x', duration: 5, resolution: '768P', imageUrl: `data:image/png;base64,${'A'.repeat(80)}`,
    }),
    /character limit/,
  );

  const mapped = buildAiapbotVideoWire(model, {
    mode: 'image-to-video', prompt: 'x', duration: 15, resolution: '720p', aspectRatio: '16:9', imageUrl: 'data:image/png;base64,aa',
  });
  assert.equal(mapped.resolution, '768P');
  assert.equal(mapped.ratio, 'adaptive');
  assert.equal(mapped.aigc_watermark, false);
  assert.equal(mapped.image_url, 'data:image/png;base64,aa');
  assert.equal(mapped.last_frame, undefined);

  const hd = buildAiapbotVideoWire(model, {
    mode: 'first-last-frame', prompt: 'x', duration: 4, resolution: '1080P',
    imageUrl: 'data:image/png;base64,aa', lastImageUrl: 'data:image/png;base64,bb',
  });
  assert.equal(hd.resolution, '2K');
  assert.equal(hd.ratio, 'adaptive');
  assert.equal(hd.image_url, 'data:image/png;base64,aa');
  assert.equal(hd.last_frame, 'data:image/png;base64,bb');

  const text = buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '9:16', resolution: '720p' });
  assert.equal(text.ratio, '9:16');
  assert.equal(text.resolution, '720P');
  const draft = buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', resolution: '480p', duration: 5 });
  assert.equal(draft.resolution, '480P');
  assert.equal(buildAiapbotVideoWire(happywan(), {
    mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', duration: 45, resolution: '480p',
  }).duration, 45);
  assert.throws(
    () => buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', duration: 46 }),
    /duration/,
  );
  assert.equal(text.image_url, undefined);
  assert.equal(text.aigc_watermark, false);
  const referenced = buildAiapbotVideoWire(happywan(), {
    mode: 'reference-to-video', prompt: 'x', aspectRatio: '16:9', resolution: '480p', duration: 5,
    referenceImageUrls: ['data:image/png;base64,aa', 'data:image/png;base64,bb'],
  });
  assert.deepEqual(referenced.reference_images, ['data:image/png;base64,aa', 'data:image/png;base64,bb']);
  const edited = buildAiapbotVideoWire(happywan(), {
    mode: 'video-to-video', prompt: 'x', aspectRatio: '16:9', resolution: '720P', duration: 5,
    videoUrl: 'https://cdn.example/in.mp4',
  });
  assert.equal(edited.video_url, 'https://cdn.example/in.mp4');
  const synced = buildAiapbotVideoWire(happywan(), {
    mode: 'lipsync', prompt: 'x', aspectRatio: '16:9', resolution: '480P', duration: 5,
    videoUrl: 'https://cdn.example/in.mp4', audioUrl: 'https://cdn.example/in.mp3',
  });
  assert.equal(synced.audio_url, 'https://cdn.example/in.mp3');
});

test('redacts keys, prompts, and local paths', () => {
  const raw = `bad ${KEY} Bearer ${KEY} ${PROMPT} /Users/hs/secret/project.png`;
  const safe = redactAiapbotError(raw, KEY, PROMPT);
  assert.equal(safe.includes(KEY), false);
  assert.equal(safe.includes(PROMPT), false);
  assert.equal(safe.includes('/Users/hs'), false);
});

function callsOf(fetchImpl: AiapbotFetch & { calls: Array<{ url: string; method: string; body?: unknown; headers: Headers }> }) {
  return fetchImpl.calls;
}

function mockFetch(handler: (url: string, init: RequestInit | undefined, calls: Array<{ url: string; method: string; body?: unknown; headers: Headers }>) => Response | Promise<Response>): AiapbotFetch & { calls: Array<{ url: string; method: string; body?: unknown; headers: Headers }> } {
  const calls: Array<{ url: string; method: string; body?: unknown; headers: Headers }> = [];
  const request: AiapbotFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    const call = { url: String(input), method: init?.method ?? 'GET', body, headers };
    calls.push(call);
    assert.equal(headers.has('X-DLP-Passthrough'), false);
    return handler(call.url, init, calls);
  };
  return Object.assign(request, { calls });
}

async function mp4(): Promise<Buffer> {
  const ffmpeg = (await resolveMediaBinaries()).ffmpeg;
  assert.ok(ffmpeg, 'ffmpeg is required to validate mp4 downloads');
  return execFileSync(ffmpeg, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
  ]);
}

test('video submit polls both response shapes, downloads, and reuses idempotency', async () => {
  const media = await mp4();
  const seen = clock();
  let posts = 0;
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) {
      posts += 1;
      return Response.json(posts === 1
        ? { id: 'job-status', status: 'queued' }
        : { job_id: 'job-output' });
    }
    if (url.endsWith('/video/jobs/job-status')) {
      return Response.json({ id: 'job-status', status: 'SUCCEEDED', video_url: 'https://cdn.example/status.mp4' });
    }
    if (url.endsWith('/video/jobs/job-output')) {
      return Response.json({ job_id: 'job-output', output: { task_status: 'succeeded', result_url: 'https://cdn.example/result.mp4' } });
    }
    if (url.startsWith('https://cdn.example/')) return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const tasks = new Map<string, Promise<string>>();
  const receipts: Array<{ status?: string; taskId?: string; workspaceId?: string }> = [];
  const first = await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video', idempotencyKey: 'same',
    onReceipt: async (receipt) => { receipts.push(receipt); },
  }, tasks, { request, clock: seen });
  assert.equal(receipts[0]?.status, 'pending');
  assert.equal(receipts[0]?.taskId, 'job-status');
  assert.equal(receipts[0]?.workspaceId, 'aiapbot');
  const download = callsOf(request).find((call) => call.url.startsWith('https://cdn.example/'));
  assert.equal(download?.headers.has('authorization'), false);
  const retry = await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video', idempotencyKey: 'same',
  }, tasks, { request, clock: seen });
  assert.equal(posts, 1);
  assert.equal(first.predictionId, 'job-status');
  assert.equal(retry.predictionId, 'job-status');
  assert.equal(first.outputs[0]?.mimeType, 'video/mp4');
  const h3Tasks = new Map<string, Promise<string>>();
  const second = await generateAiapbotVideo({
    model: 'lf/minimax-h3', apiKey: KEY, prompt: PROMPT, mode: 'image-to-video', duration: 5, resolution: '720P',
    aspectRatio: '16:9', image: Buffer.from('frame'), idempotencyKey: 'other',
  }, h3Tasks, { request, clock: seen });
  assert.equal(second.predictionId, 'job-output');
  const submit = callsOf(request).find((call) => call.url.endsWith('/video/generations') && call.body && (call.body as { model?: string }).model === 'lf/minimax-h3');
  const body = submit?.body as { ratio?: string; resolution?: string; aigc_watermark?: boolean; image_url?: string };
  assert.equal(body.ratio, 'adaptive');
  assert.equal(body.resolution, '768P');
  assert.equal(body.aigc_watermark, false);
  assert.match(body.image_url ?? '', /^data:image\/png;base64,/);
  assert.equal(submit?.headers.get('authorization'), `Bearer ${KEY}`);
});

test('video result endpoint, poll 5xx, budget, and 402 stay bounded', async () => {
  const media = await mp4();
  const seen = clock();
  let polls = 0;
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'job-result' });
    if (url.endsWith('/video/jobs/job-result')) {
      polls += 1;
      if (polls === 1) return new Response('busy', { status: 503 });
      return Response.json({ id: 'job-result', status: 'succeeded' });
    }
    if (url.endsWith('/result')) return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const done = await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '1:1', mode: 'text-to-video',
  }, new Map(), { request, clock: seen });
  assert.equal(done.predictionId, 'job-result');
  assert.equal(polls, 2);

  let failures = 0;
  const failing = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'job-fail' });
    failures += 1;
    return new Response(JSON.stringify({ error: KEY, path: '/Users/hs/secret/project.png', message: PROMPT }), {
      status: 502, headers: { 'content-type': 'application/json' },
    });
  });
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
    }, new Map(), { request: failing, clock: clock() }),
    (err: unknown) => err instanceof VideoPendingError && err.taskId === 'job-fail' && err.timedOut === true,
  );
  assert.equal(failures, 3);
  const leaked = mockFetch(async () => new Response(JSON.stringify({
    error: KEY, path: '/Users/hs/secret/project.png', message: PROMPT,
  }), { status: 502, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
    }, new Map(), { request: leaked, clock: clock() }),
    (error: Error) => {
      assert.ok(error instanceof AiapbotRequestError);
      assert.equal(error.status, 502);
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes(PROMPT), false);
      assert.doesNotMatch(error.message, /\/Users\/hs/);
      return true;
    },
  );

  const slow = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'job-slow' });
    return Response.json({ id: 'job-slow', status: 'PENDING' });
  });
  const slowClock = clock();
  slowClock.wait = async () => { slowClock.time = 360_001; };
  const timed: Array<{ waitTimedOut?: boolean | 'needs_reconciliation'; status?: string }> = [];
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
      onReceipt: async (receipt) => { timed.push(receipt); },
    }, new Map(), { request: slow, clock: slowClock }),
    (err: unknown) => err instanceof VideoPendingError && err.taskId === 'job-slow' && err.timedOut === true,
  );
  assert.equal(timed.at(-1)?.status, 'pending');
  assert.equal(timed.at(-1)?.waitTimedOut, true);

  const unpaid = mockFetch(async () => Response.json({ error: { message: KEY } }, { status: 402 }));
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/minimax-h3', apiKey: KEY, prompt: PROMPT, mode: 'text-to-video', duration: 5, resolution: '2K', aspectRatio: '16:9',
    }, new Map(), { request: unpaid, clock: clock() }),
    (error: Error) => {
      assert.ok(error instanceof AiapbotPortalError);
      assert.equal(error.status, 402);
      assert.equal(error.safeDetail.includes('OpenDesign'), false);
      assert.equal(error.safeDetail.includes(KEY), false);
      return true;
    },
  );
});

test('happywan image input and oversized data URL fail before submit', async () => {
  const request = mockFetch(async () => { throw new Error('should not submit'); });
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, mode: 'text-to-video', aspectRatio: '16:9', image: Buffer.from('frame'),
    }, new Map(), { request, clock: clock() }),
    /does not accept image input/,
  );
  const tiny = [{ ...h3(), maxDataUrlChars: 40 }];
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/minimax-h3', apiKey: KEY, prompt: PROMPT, mode: 'image-to-video', duration: 5, resolution: '768P',
      image: `data:image/png;base64,${'A'.repeat(80)}`,
    }, new Map(), { request, clock: clock(), manifest: tiny }),
    /character limit/,
  );
  assert.equal(callsOf(request).length, 0);
});

test('catalog intersection hides unknown lf ids and failure stays unavailable', async () => {
  const live = mockFetch(async (url) => {
    assert.equal(url, `${AIAPBOT_BASE_URL}/models`);
    return Response.json({ data: [{ id: 'lf/happywan' }, { id: 'lf/seedance' }, { id: 'lf/minimax-h3' }] });
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request: live });
  assert.equal(listed.failed, false);
  assert.deepEqual(listed.models.map((model) => [model.id, model.available]), [
    ['lf/happywan', true],
    ['lf/minimax-h3', true],
  ]);
  assert.equal(listed.models.some((model) => model.id === 'lf/seedance'), false);
  const rich = mockFetch(async () => Response.json({ data: [
    { id: 'lf/doubao-seedance-2.5', output_modality: 'video', input_modality: 'text,image,video,audio', pricing_tiers: { '720P': { cny_per_sec: 1 }, '4K': { cny_per_sec: 2 } } },
    { id: 'lf/deepseek-v4-flash', output_modality: 'text' },
    { id: 'lf/minimax-h3-image', output_modality: 'image', input_modality: 'text,image' },
    { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', input_modality: 'text' },
    { id: 'lf/text-embedding-v4', output_modality: 'embedding' },
    { id: 'lf/qwen3-tts-flash', output_modality: 'audio', description: 'Production disabled pending price handoff' },
  ] }));
  const studio = await listAiapbotModels({ apiKey: KEY, request: rich });
  assert.deepEqual(studio.models.map((model) => model.id), [
    'lf/doubao-seedance-2.5', 'lf/deepseek-v4-flash', 'lf/minimax-h3-image', 'lf/cosyvoice-v3.5-flash',
  ]);
  const edited = studio.models.find((model) => model.id === 'lf/minimax-h3-image');
  assert.equal(edited?.supportsReferenceImages, true);
  assert.ok(edited?.supportedModes?.includes('image-to-image'));
  const seedance = studio.models.find((model) => model.id === 'lf/doubao-seedance-2.5');
  assert.equal(seedance?.modality, 'video');
  assert.deepEqual(seedance?.supportedModes, ['text-to-video', 'image-to-video', 'first-last-frame', 'video-to-video', 'lipsync']);
  assert.deepEqual(seedance?.capabilities?.resolutions, ['720P', '4K']);
  assert.equal(seedance?.capabilities?.defaultDuration, 5);
  assert.equal(seedance?.capabilities?.durations?.at(-1), 30);
  assert.equal(listed.models.find((model) => model.id === 'lf/minimax-h3')?.priceLabel, PRICE);
  assert.equal(listed.models.find((model) => model.id === 'lf/minimax-h3')?.priceUsd, undefined);

  const down = mockFetch(async () => new Response('nope', { status: 500 }));
  const failed = await listAiapbotModels({ apiKey: KEY, request: down });
  assert.equal(failed.failed, true);
  assert.equal(failed.models.length, 2);
  assert.equal(failed.models.every((model) => model.available === false), true);
});

async function tempService(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return new ProviderService(path.join(root, 'config.json'));
}

test('provider defaults, kind, base URL, diagnostics, and agent key', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-cfg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'config.json');
  await writeFile(file, JSON.stringify({
    providers: [{
      id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true,
      apiKey: 'atlas-kept', baseUrl: DEFAULT_ATLASCLOUD_BASE_URL,
    }],
  }));
  const service = new ProviderService(file);
  const listed = await service.listProviders();
  const aiapbot = listed.find((item) => item.id === 'aiapbot');
  const atlas = listed.find((item) => item.id === 'atlascloud');
  assert.equal(aiapbot?.kind, 'aiapbot');
  assert.equal(aiapbot?.enabled, true);
  assert.equal(aiapbot?.baseUrl, AIAPBOT_BASE_URL);
  assert.equal(atlas?.hasApiKey, true);
  const saved = await service.upsertProvider({ id: 'aiapbot', apiKey: KEY });
  assert.equal(saved.kind, 'aiapbot');
  assert.equal(saved.baseUrl, AIAPBOT_BASE_URL);
  await assert.rejects(
    () => service.upsertProvider({ id: 'aiapbot', baseUrl: 'https://evil.example/v1', apiKey: KEY }),
    /cannot be changed/,
  );
  assert.equal(await service.getAgentProviderApiKey({ id: 'aiapbot', kind: 'aiapbot', baseUrl: AIAPBOT_BASE_URL }), KEY);
  assert.equal(await service.getAgentProviderApiKey({ id: 'aiapbot', kind: 'fal', baseUrl: AIAPBOT_BASE_URL }), undefined);
  const diagnostics = await service.listProviderDiagnostics();
  assert.equal(diagnostics.some((item) => item.kind === 'aiapbot'), true);
  assert.equal(diagnostics.some((item) => item.kind === 'unknown'), false);
});

test('resolveModel keeps explicit providers and does not fall through', async (t) => {
  const service = await tempService(t);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'atlas-key', baseUrl: DEFAULT_ATLASCLOUD_BASE_URL });
  await service.upsertProvider({ id: 'fal', enabled: true, apiKey: 'fal-key' });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  let catalogUp = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return catalogUp
        ? Response.json({ data: [{ id: 'lf/happywan' }, { id: 'lf/minimax-h3' }, { id: 'lf/seedance' }] })
        : new Response('down', { status: 500 });
    }
    if (url.includes('api.aiapbot.com')) throw new Error(`unexpected ${url}`);
    return Response.json({ data: [] });
  });
  const happy = await service.resolveModel('happywan', 'video');
  assert.equal(happy.provider.id, 'aiapbot');
  assert.equal(happy.model.id, 'lf/happywan');
  const h3Model = await service.resolveModel('MiniMax/MiniMax-H3', 'video', undefined, undefined, { mode: 'image-to-video' });
  assert.equal(h3Model.model.id, 'lf/minimax-h3');
  assert.equal(h3Model.provider.kind, 'aiapbot');
  const atlas = await service.resolveModel('alibaba/happywan/image-to-video', 'video', 'atlascloud');
  assert.equal(atlas.provider.id, 'atlascloud');
  assert.equal(atlas.model.id, 'alibaba/happywan/image-to-video');
  const fal = await service.resolveModel('fal:demo', 'video', 'fal');
  assert.equal(fal.provider.kind, 'fal');
  assert.equal(fal.model.id, 'fal:demo');
  const ready = provider({ id: 'aiapbot', kind: 'aiapbot', apiKey: KEY });
  assert.equal(routeAiapbotModel({
    rawId: 'opendesign:happywan', resolvedId: 'opendesign:happywan', modality: 'video',
    explicitProviderId: 'opendesign-account', providers: [ready],
  }).action, 'skip');
  await assert.rejects(
    () => service.resolveModel('alibaba/happywan/video-extend', 'video', undefined, undefined, { mode: 'video-extend' }),
    /video-extend/,
  );
  catalogUp = false;
  await assert.rejects(
    () => service.resolveModel('lf/minimax-h3', 'video'),
    (error: Error) => {
      assert.ok(error instanceof ModelUnavailableError);
      assert.match(error.message, /not sent to another provider/);
      return true;
    },
  );
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: '' });
  const kept = await service.resolveModel('happywan', 'video');
  assert.equal(kept.provider.id, 'atlascloud');
  assert.notEqual(kept.model.id, 'lf/happywan');
  await assert.rejects(
    () => service.resolveModel('lf/happywan', 'video'),
    (error: Error) => error instanceof MissingProviderCredentialsError,
  );
});

test('text, image, and speech clients use fixture rows only', async () => {
  assert.equal(AIAPBOT_PRODUCTION_MODELS.some((model) => model.modality !== 'video'), false);
  const request = mockFetch(async (url, init) => {
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown; response_format?: { type?: string } };
      if (body.stream) {
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      assert.equal(body.response_format?.type, 'json_object');
      assert.ok(Array.isArray(body.tools));
      return Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] });
    }
    if (url.endsWith('/images/generations')) return Response.json({ id: 'img-1', status: 'queued' });
    if (url.endsWith('/images/jobs/img-1')) {
      return Response.json({ id: 'img-1', ...completedImage });
    }
    if (url.endsWith('/audio/speech')) return new Response(Buffer.from('mp3'), { headers: { 'content-type': 'audio/mpeg' } });
    throw new Error(`unexpected ${url}`);
  });
  const seen = clock();
  const text = await generateAiapbotText({
    model: 'lf/fixture-text', apiKey: KEY, messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'ping', description: 'Ping', parameters: {} } }],
    responseFormat: { type: 'json_object' },
  }, { request, manifest: FIXTURE });
  assert.match(text.content, /ok/);
  let streamed = '';
  await generateAiapbotText({
    model: 'lf/fixture-text', apiKey: KEY, messages: [{ role: 'user', content: 'hi' }], stream: true,
    onDelta: (delta) => { streamed += delta; },
  }, { request, manifest: FIXTURE });
  assert.equal(streamed, 'ok');
  const image = await generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', idempotencyKey: 'img-idem-1',
  }, { request, clock: seen, manifest: FIXTURE });
  assert.equal(image.predictionId, 'img-1');
  assert.deepEqual(image.outputs[0]?.buffer, VALID_PNG_BUFFER);
  const plainImageCall = callsOf(request).find((call) => call.url.endsWith('/images/generations'));
  const plainImage = plainImageCall?.body as { image?: unknown };
  assert.equal(plainImage.image, undefined);
  assert.equal(new Headers(plainImageCall?.headers).get('idempotency-key'), null);
  await generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'edit',
    referenceImages: [Buffer.from('pngref'), Buffer.from('second')],
  }, { request, clock: seen, manifest: FIXTURE });
  const editedImage = callsOf(request).filter((call) => call.url.endsWith('/images/generations')).at(-1)?.body as { image?: string[] };
  assert.equal(editedImage.image?.length, 2);
  assert.match(editedImage.image?.[0] ?? '', /^data:image\/png;base64,/);
  const speech = await generateAiapbotSpeech({
    model: 'lf/fixture-speech', apiKey: KEY, prompt: 'hello', voice: 'alloy',
  }, { request, manifest: FIXTURE });
  assert.equal(speech.mimeType, 'audio/mpeg');
  await generateAiapbotSpeech({
    model: 'lf/fixture-speech', apiKey: KEY, prompt: 'hello', referenceAudio: Buffer.from('sample'),
  }, { request, manifest: FIXTURE });
  const cloned = callsOf(request).filter((call) => call.url.endsWith('/audio/speech')).at(-1)?.body as { model?: string; reference_audio?: string };
  assert.equal(cloned.model, 'lf/fixture-speech');
  assert.match(cloned.reference_audio ?? '', /^data:audio\/wav;base64,/);
  await assert.rejects(
    () => generateAiapbotText({ model: 'lf/minimax-h3', apiKey: KEY, messages: [] }),
    /not an Aiapbot text model/,
  );
});

test('new video node defaults to lf/minimax-h3 only when aiapbot is ready and listed', () => {
  const ready = [provider({ id: 'aiapbot', kind: 'aiapbot', apiKey: KEY, baseUrl: AIAPBOT_BASE_URL })];
  const h3 = { id: 'lf/minimax-h3', name: 'MiniMax H3', displayName: 'MiniMax H3', providerId: 'aiapbot', providerKind: 'aiapbot' as const, modality: 'video' as const, categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO'], costTier: 'standard' as const, supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'], available: true };
  assert.equal(pickVideoNodeModel([], ready, false, undefined, 'image-to-video'), undefined);
  assert.equal(pickVideoNodeModel([h3], ready, false, undefined, 'image-to-video')?.id, 'lf/minimax-h3');
  const saved = { id: 'lf/happywan', name: 'HappyWan', displayName: 'HappyWan', providerId: 'aiapbot', providerKind: 'aiapbot' as const, modality: 'video' as const, categories: ['TEXT-TO-VIDEO'], costTier: 'standard' as const, supportedModes: ['text-to-video', 'reference-to-video'], available: true };
  assert.equal(pickVideoNodeModel([h3, saved], ready, false, 'lf/happywan', 'text-to-video')?.id, 'lf/happywan');
  assert.equal(pickVideoNodeModel([h3, saved], ready, false, 'lf/happywan', 'image-to-video')?.id, 'lf/minimax-h3');
  assert.equal(pickVideoNodeModel([h3, saved], ready, false, undefined, 'reference-to-video')?.id, 'lf/happywan');
  assert.equal(pickVideoNodeModel([h3, saved], ready, false, undefined, 'video-extend')?.id, undefined);
  assert.notEqual(pickVideoNodeModel([h3], [provider({ id: 'aiapbot', kind: 'aiapbot', enabled: true })], false, undefined, 'image-to-video')?.providerId, 'aiapbot');
});

test('recovery polls the saved task and result downloads do not send the key', async () => {
  const media = await mp4();
  let posts = 0;
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) {
      posts += 1;
      return Response.json({ id: 'saved-job' });
    }
    if (url.endsWith('/video/jobs/saved-job')) {
      return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/saved.mp4' });
    }
    if (url === 'https://cdn.example/saved.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const order = { taskId: 'saved-job', workspaceId: 'aiapbot', accountHash: aiapbotAccountHash(KEY) };
  const buffer = await recoverAiapbotVideo(order, KEY, async () => {}, { request });
  assert.ok(buffer?.length);
  assert.equal(posts, 0);
  assert.equal(callsOf(request).find((call) => call.url.includes('cdn.example'))?.headers.has('authorization'), false);
  await assert.rejects(
    () => recoverAiapbotVideo(order, 'other-key', async () => {}, { request }),
    (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 403,
  );
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
    }, new Map(), {
      request: mockFetch(async () => Response.json({ id: 'bad', status: 'succeeded', video_url: 'http://127.0.0.1/video.mp4' })),
      clock: clock(),
    }),
    /public https/,
  );
  for (const videoUrl of ['https://[::ffff:127.0.0.1]/video.mp4', 'https://localhost./video.mp4']) {
    await assert.rejects(
      () => generateAiapbotVideo({
        model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
      }, new Map(), {
        request: mockFetch(async (url) => {
          if (url.endsWith('/video/generations')) return Response.json({ id: 'mapped' });
          if (url.endsWith('/video/jobs/mapped')) return Response.json({ status: 'succeeded', video_url: videoUrl });
          throw new Error(`fetched blocked url ${url}`);
        }),
        clock: clock(),
      }),
      /public address/,
    );
  }
  const publicHost = await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
  }, new Map(), {
    request: mockFetch(async (url) => {
      if (url.endsWith('/video/generations')) return Response.json({ id: 'public' });
      if (url.endsWith('/video/jobs/public')) return Response.json({ status: 'succeeded', video_url: 'https://fc2.com/v.mp4' });
      if (url === 'https://fc2.com/v.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
      throw new Error(`unexpected ${url}`);
    }),
    clock: clock(),
  });
  assert.ok(publicHost.outputs[0]?.buffer?.length);
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
    }, new Map(), {
      request: mockFetch(async (url) => {
        if (url.endsWith('/video/generations')) return Response.json({ id: 'hop' });
        if (url.endsWith('/video/jobs/hop')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/start.mp4' });
        if (url === 'https://cdn.example/start.mp4') {
          return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret.mp4' } });
        }
        throw new Error(`followed ${url}`);
      }),
      clock: clock(),
    }),
    /public address/,
  );
});

test('seedance is a normal video task on the shared endpoint', async () => {
  const media = await mp4();
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'sd' });
    if (url.endsWith('/video/jobs/sd')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/sd.mp4' });
    if (url.startsWith('https://cdn.example/')) return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const result = await generateAiapbotVideo({
    model: 'lf/doubao-seedance-2.5', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9',
    mode: 'text-to-video', duration: 5, resolution: '720p',
  }, new Map(), { request, clock: clock() });
  assert.equal(result.predictionId, 'sd');
  const body = callsOf(request).find((call) => call.url.endsWith('/video/generations'))?.body as { model?: string; resolution?: string; duration?: number };
  assert.equal(body.model, 'lf/doubao-seedance-2.5');
  assert.equal(body.resolution, '720P');
  assert.equal(body.duration, 5);
});

test('canvas placeholder 720p snaps to HappyWan 480P and an explicit 720P stays', () => {
  const model = aiapbotModelDescriptor(happywan(), true);
  assert.equal(reconcileNodeParamsForModel('video', { resolution: '720p' }, model).resolution, '480P');
  assert.equal(reconcileNodeParamsForModel('video', { resolution: '720P', durationSec: 5 }, model).resolution, undefined);
});

test('image poll timeout retries the accepted task without a second POST', async () => {
  let posts = 0;
  const tasks = new Map<string, Promise<string>>();
  const request = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      posts += 1;
      return Response.json({ id: 'img-keep', status: 'processing' });
    }
    if (url.endsWith('/images/jobs/img-keep')) return Response.json({ id: 'img-keep', status: 'processing' });
    throw new Error(`unexpected ${url}`);
  });
  const run = (seen: ReturnType<typeof clock>) => generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', idempotencyKey: 'same-image',
  }, { request, clock: seen, manifest: FIXTURE, tasks });
  await assert.rejects(run(clock()), /still billing/);
  assert.equal(posts, 1);
  await assert.rejects(run(clock()), /still billing/);
  assert.equal(posts, 1);
});

test('listed video descriptor keeps a catalog 4K tier', async () => {
  const media = await mp4();
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'sd4' });
    if (url.endsWith('/video/jobs/sd4')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/sd4.mp4' });
    if (url.startsWith('https://cdn.example/')) return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  await generateAiapbotVideo({
    model: 'lf/doubao-seedance-2.0', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9',
    mode: 'text-to-video', duration: 5, resolution: '4k',
  }, new Map(), {
    request,
    clock: clock(),
    descriptor: {
      id: 'lf/doubao-seedance-2.0', name: 'seedance', displayName: 'seedance', providerId: 'aiapbot',
      providerKind: 'aiapbot', modality: 'video', categories: ['TEXT-TO-VIDEO'], costTier: 'standard',
      supportedModes: ['text-to-video'], available: true,
      capabilities: { resolutions: ['480P', '720P', '1080P', '4K'], defaultResolution: '720P', durations: [4, 5, 6], defaultDuration: 5 },
    },
  });
  const body = callsOf(request).find((call) => call.url.endsWith('/video/generations'))?.body as { resolution?: string };
  assert.equal(body.resolution, '4K');
});

test('image poll 5xx retries the accepted task without a second POST', async () => {
  let posts = 0;
  const tasks = new Map<string, Promise<string>>();
  const request = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      posts += 1;
      return Response.json({ id: 'img-5xx', status: 'processing' });
    }
    if (url.endsWith('/images/jobs/img-5xx')) return new Response('unavailable', { status: 503 });
    throw new Error(`unexpected ${url}`);
  });
  const run = () => generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', idempotencyKey: 'same-5xx',
  }, { request, clock: clock(), manifest: FIXTURE, tasks });
  await assert.rejects(run(), /still billing/);
  assert.equal(posts, 1);
  await assert.rejects(run(), /still billing/);
  assert.equal(posts, 1);
});

test('accepted image task survives cancel, portal 402, and result download failure', async () => {
  const image = (idempotencyKey: string, tasks: Map<string, Promise<string>>, request: ReturnType<typeof mockFetch>, signal?: AbortSignal) =>
    generateAiapbotImage({
      model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', idempotencyKey, signal,
    }, { request, clock: clock(), manifest: FIXTURE, tasks });

  const controller = new AbortController();
  let abortPosts = 0;
  const abortTasks = new Map<string, Promise<string>>();
  const abortFetch = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      abortPosts += 1;
      return Response.json({ id: 'img-abort', status: 'processing' });
    }
    controller.abort();
    return Response.json({ id: 'img-abort', status: 'processing' });
  });
  await assert.rejects(image('cancel', abortTasks, abortFetch, controller.signal), /still billing/);
  assert.equal(abortPosts, 1);
  await assert.rejects(image('cancel', abortTasks, abortFetch), /still billing/);
  assert.equal(abortPosts, 1);

  let portalPosts = 0;
  const portalTasks = new Map<string, Promise<string>>();
  const portalFetch = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      portalPosts += 1;
      return Response.json({ id: 'img-402', status: 'processing' });
    }
    return Response.json({ error: { message: 'payment' } }, { status: 402 });
  });
  await assert.rejects(image('portal', portalTasks, portalFetch), (error: Error) => error instanceof AiapbotPortalError);
  assert.equal(portalPosts, 1);
  await assert.rejects(image('portal', portalTasks, portalFetch), (error: Error) => error instanceof AiapbotPortalError);
  assert.equal(portalPosts, 1);

  let downloadPosts = 0;
  const downloadTasks = new Map<string, Promise<string>>();
  const downloadFetch = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      downloadPosts += 1;
      return Response.json({ id: 'img-dl', status: 'succeeded', data: [{ url: 'https://cdn.example/missing.png' }] });
    }
    if (url === 'https://cdn.example/missing.png') return new Response('no', { status: 500 });
    return Response.json({ id: 'img-dl', status: 'processing' });
  });
  await assert.rejects(image('download', downloadTasks, downloadFetch), /HTTP 500/);
  assert.equal(downloadPosts, 1);
  await assert.rejects(image('download', downloadTasks, downloadFetch), /still billing/);
  assert.equal(downloadPosts, 1);
});

function imageRunner(request: AiapbotFetch) {
  const tasks = new Map<string, Promise<string>>();
  return () => generateAiapbotImage({
    model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'draw', idempotencyKey: 'same-image',
  }, { request, clock: clock(), tasks });
}

test('workflow retries share an image task only within the original project, canvas and node', async t => {
  const service = await tempService(t);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const store = new ProjectStore(path.join(path.dirname(service.configPath), 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const node: CanvasNode = {
    id: 'frame', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Frame', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL },
  };
  const first = await store.createProject({ name: 'First' });
  const other = await store.createProject({ name: 'Other' });
  for (const { project, canvas } of [first, other]) {
    await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  }
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', mockFetch((url, init) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      calls.push('submit');
      return Response.json(calls.length === 1 ? { id: 'original', status: 'rendering' } : completedImage);
    }
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/original`);
    assert.equal(init?.method, 'GET');
    calls.push('resume');
    return Response.json({ status: 'succeeded', data: [{ b64_json: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' }] });
  }));
  const second = await store.createCanvas(first.project.id, { nodes: [node] });
  const run = () => executor.runNode(first.project.id, first.canvas.id, node.id);
  await assert.rejects(run(), /still billing/);
  await executor.runNode(first.project.id, second.id, node.id);
  await executor.runNode(other.project.id, other.canvas.id, node.id);
  assert.deepEqual(calls, ['submit', 'submit', 'submit']);
  const saved = (await run()).node.data.outputAssets;
  assert.ok(saved);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].mimeType, 'image/gif');
  assert.match(saved[0].relativePath, /\.gif$/);
  await run();
  assert.deepEqual(calls, ['submit', 'submit', 'submit', 'resume', 'submit']);
});

test('image retry distinguishes reordered references of the same length across execution IDs', async () => {
  const tasks = new Map<string, Promise<string>>();
  const request = mockFetch((url, init, calls) => {
    if (init?.method === 'POST') return Response.json({ id: `ref-${calls.length}`, status: 'rendering' });
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/ref-${calls.length - 2}`);
    return Response.json(completedImage);
  });
  const run = (idempotencyKey: string, refs: string[]) => generateAiapbotImage({
    model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'edit', mode: 'image-to-image',
    resumeScope: 'project:canvas:node', idempotencyKey, referenceImages: refs.map(ref => Buffer.from(ref)),
  }, { tasks, request, clock: clock() });
  await assert.rejects(run('a', ['one', 'two']), /still billing/);
  await assert.rejects(run('b', ['two', 'one']), /still billing/);
  assert.equal((await run('c', ['one', 'two'])).predictionId, 'ref-1');
  assert.equal((await run('d', ['two', 'one'])).predictionId, 'ref-2');
  assert.deepEqual(request.calls.map(call => call.method), ['POST', 'POST', 'GET', 'GET']);
});

test('image result redirects only authenticate the gateway origin and preserve binary downloads', async () => {
  const resultUrl = `${AIAPBOT_BASE_URL}/images/result`;
  const redirect = new URL(resultUrl);
  redirect.port = '8443';
  const request = mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'direct', data: [{ url: resultUrl }] });
    const headers = new Headers(init?.headers);
    if (url === resultUrl) {
      assert.equal(headers.get('authorization'), `Bearer ${KEY}`);
      return new Response(null, { status: 302, headers: { location: redirect.href } });
    }
    assert.equal(url, redirect.href);
    assert.equal(headers.has('authorization'), false);
    return new Response(Buffer.from(pixelPng, 'base64'), { headers: { 'content-type': 'application/octet-stream' } });
  });
  const result = await imageRunner(request)();
  assert.equal(result.outputs[0]?.mimeType, 'image/png');
  assert.equal(result.outputs[0]?.buffer.toString('base64'), pixelPng);
});

test('image polling keeps the task and portal error when a 402 body is not JSON', async () => {
  const request = mockFetch((url, init, calls) => {
    if (init?.method === 'POST') return Response.json({ id: 'accepted' });
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/accepted`);
    return calls.length === 2 ? new Response('payment required', { status: 402 }) : Response.json(completedImage);
  });
  const run = imageRunner(request);
  await assert.rejects(run(), AiapbotPortalError);
  assert.equal((await run()).predictionId, 'accepted');
  assert.deepEqual(request.calls.map(call => call.method), ['POST', 'GET', 'GET']);
});

for (const type of ['text/html', undefined, 'application/octet-stream', 'binary/octet-stream', 'image/png']) {
  test(`image download rejects an HTTP 200 error page (${type ?? 'no MIME'}) and resumes the task`, async () => {
    const request = mockFetch((url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'page', data: [{ url: 'https://cdn.example/result' }] });
      if (url === 'https://cdn.example/result') {
        const headers = type ? { 'content-type': type } : undefined;
        return new Response(Buffer.from('<html>unavailable</html>'), { headers });
      }
      assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/page`);
      return Response.json(completedImage);
    });
    const run = imageRunner(request);
    await assert.rejects(run(), /instead of an image/);
    const recovered = await run();
    assert.equal(recovered.predictionId, 'page');
    assert.deepEqual(recovered.outputs[0].buffer, VALID_PNG_BUFFER);
    assert.deepEqual(request.calls.map(call => call.method), ['POST', 'GET', 'GET']);
  });
}

for (const [scenario, badResult] of [
  ['a direct URL returning JSON', { url: 'https://cdn.example/error' }],
  ['a Base64 error body', { data: [{ b64_json: Buffer.from('{"error":"busy"}').toString('base64') }] }],
  ['a truncated PNG with valid dimensions', { data: [{ b64_json: VALID_PNG_BUFFER.subarray(0, 33).toString('base64') }] }],
  ['a mixed batch with a damaged JPEG', { data: [...completedImage.data, { b64_json: makeValidJpeg().subarray(0, -2).toString('base64') }] }],
  ['a batch missing one result', { data: [...completedImage.data, null] }],
] as const) {
  test(`image polling keeps the original task after ${scenario}`, async () => {
    let polls = 0;
    const request = mockFetch((url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'original', status: 'queued' });
      if (url === 'https://cdn.example/error') return new Response(Buffer.from('{"error":"busy"}'));
      assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/original`);
      return Response.json(++polls === 1 ? { status: 'succeeded', ...badResult } : completedImage);
    });
    const run = imageRunner(request);
    await assert.rejects(run(), /Aiapbot.*image/);
    const recovered = await run();
    assert.equal(recovered.predictionId, 'original');
    assert.deepEqual(recovered.outputs[0].buffer, VALID_PNG_BUFFER);
    assert.equal(polls, 2);
    assert.equal(request.calls.filter(call => call.method === 'POST').length, 1);
  });
}

test('image results use the actual format for unlabelled, binary, mislabelled and inline images', async () => {
  const jpeg = makeValidJpeg();
  const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
  const request = mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ data: [
      { url: 'https://cdn.example/jpeg' }, { url: 'https://cdn.example/webp' },
      { url: 'https://cdn.example/png' }, { b64_json: jpeg.toString('base64') },
    ] });
    if (url.endsWith('/jpeg')) return new Response(new Uint8Array(jpeg));
    if (url.endsWith('/webp')) return new Response(webp, { headers: { 'content-type': 'binary/octet-stream' } });
    return new Response(new Uint8Array(VALID_PNG_BUFFER), { headers: { 'content-type': 'image/jpeg' } });
  });
  const { outputs } = await imageRunner(request)();
  assert.deepEqual(outputs.map(item => item.mimeType), ['image/jpeg', 'image/webp', 'image/png', 'image/jpeg']);
  assert.deepEqual(outputs.map(item => item.buffer), [jpeg, webp, VALID_PNG_BUFFER, jpeg]);
});

test('image retry keeps the task when cancelled as a successful download finishes', async () => {
  const caller = new AbortController();
  const tasks = new Map<string, Promise<string>>();
  const request = mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'cancel', url: 'https://cdn.example/ready' });
    if (url.endsWith('/ready')) {
      caller.abort();
      return new Response(new Uint8Array(VALID_PNG_BUFFER));
    }
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/cancel`);
    return Response.json(completedImage);
  });
  const run = (signal?: AbortSignal) => generateAiapbotImage({
    model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'draw', idempotencyKey: 'cancel', signal,
  }, { request, tasks, clock: clock() });
  await assert.rejects(run(caller.signal), /still billing/);
  assert.equal((await run()).predictionId, 'cancel');
  assert.deepEqual(request.calls.map(call => call.method), ['POST', 'GET', 'GET']);
});

test('a corrupt synchronous image without a task ID does not count as a successful generation', async () => {
  const request = mockFetch((_url, init, calls) => {
    assert.equal(init?.method, 'POST');
    return Response.json(calls.length === 1 ? { data: [{ b64_json: Buffer.from('not a picture').toString('base64') }] } : completedImage);
  });
  const run = imageRunner(request);
  await assert.rejects(run(), /instead of an image/);
  assert.deepEqual((await run()).outputs[0].buffer, VALID_PNG_BUFFER);
  assert.equal(request.calls.length, 2);
});

test('image download retains its deadline and accepted ID with a workflow cancellation signal', async t => {
  const deadline = new AbortController();
  const caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const tasks = new Map<string, Promise<string>>();
  const input = { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'draw', idempotencyKey: 'deadline', signal: caller.signal };
  const request = mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'slow', data: [{ url: 'https://cdn.example/slow' }] });
    if (url === 'https://cdn.example/slow') {
      deadline.abort();
      init?.signal?.throwIfAborted();
      return Response.json({});
    }
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/slow`);
    return Response.json(completedImage);
  });
  await assert.rejects(generateAiapbotImage(input, { tasks, request }), /still billing/);
  assert.equal(caller.signal.aborted, false);
  assert.equal((await generateAiapbotImage(input, { tasks, request, clock: clock() })).predictionId, 'slow');
  assert.equal(request.calls.filter(call => call.method === 'POST').length, 1);
});

for (const [scenario, submission, firstPoll] of [
  ['ID-only submission', { job_id: 'original' }, () => Response.json({}, { status: 429 })],
  ['unknown poll status', { id: 'original', status: 'queued' }, () => Response.json({ status: 'rendering' })],
  ['missing poll status', { id: 'original', status: 'queued' }, () => Response.json({})],
  ['empty HTTP 204 poll', { id: 'original', status: 'queued' }, () => new Response(null, { status: 204 })],
] as const) {
  test(`image retry resumes the original task after ${scenario}`, async () => {
    const request = mockFetch((url, init, calls) => {
      if (init?.method === 'POST') return Response.json(submission, { status: 202 });
      assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/original`);
      return calls.length === 2 ? firstPoll() : Response.json(completedImage);
    });
    const run = imageRunner(request);
    await assert.rejects(run(), /still billing/);
    const result = await run();
    assert.equal(result.predictionId, 'original');
    assert.equal(result.outputs[0]?.buffer.toString('base64'), pixelPng);
    assert.deepEqual(request.calls.map((call) => call.method), ['POST', 'GET', 'GET']);
  });
}

test('image submission without an ID requires inline output and never blocks a redraw', async () => {
  const run = imageRunner(mockFetch((_url, init, calls) => {
    assert.equal(init?.method, 'POST');
    if (calls.length === 1) return Response.json({ status: 'queued' });
    if (calls.length === 2) return Response.json({ data: completedImage.data });
    return Response.json({ id: `inline-${calls.length}`, data: completedImage.data });
  }));
  await assert.rejects(run(), /did not include image data/);
  const inline = await run();
  assert.equal(inline.predictionId, undefined);
  assert.equal(inline.outputs[0]?.buffer.toString('base64'), pixelPng);
  assert.equal((await run()).predictionId, 'inline-3');
  assert.equal((await run()).predictionId, 'inline-4');
});

test('image retry does not promise to resume without a shared task key', async () => {
  const request = mockFetch(() => Response.json({ id: 'untracked', status: 'rendering' }));
  await assert.rejects(generateAiapbotImage({
    model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'draw',
  }, { request, clock: clock(), tasks: new Map() }), /Check the task before resubmitting/);
});

test('image retry keeps the task until a non-empty result is retrieved', async () => {
  const request = mockFetch((url, init, calls) => {
    if (init?.method === 'POST') {
      return Response.json({ id: 'empty', status: 'succeeded', data: [{ url: 'https://cdn.example/empty.png' }] });
    }
    if (url === 'https://cdn.example/empty.png') return new Response(null, { status: 204 });
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/empty`);
    if (calls.length === 3) return Response.json({ status: 'succeeded', data: [{ b64_json: '???' }] });
    return Response.json(completedImage);
  });
  const run = imageRunner(request);
  await assert.rejects(run(), /empty image/);
  await assert.rejects(run(), /empty image/);
  assert.equal((await run()).predictionId, 'empty');
  assert.equal(request.calls.filter((call) => call.method === 'POST').length, 1);
});

test('image retry permits fresh submissions after terminal failures and successful retrieval', async () => {
  for (const status of ['failed', 'canceled', 'cancelled']) {
    let posts = 0;
    const run = imageRunner(mockFetch((url, init) => {
      if (init?.method === 'POST') return Response.json({ id: `image-${++posts}`, status: 'processing' });
      return Response.json(url.endsWith('/image-1') ? { status } : completedImage);
    }));
    await assert.rejects(run(), /did not complete/);
    assert.equal((await run()).predictionId, 'image-2');
    assert.equal((await run()).predictionId, 'image-3');
  }
});

test('a late image poll cannot evict a newer task for the same input', async () => {
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  let posts = 0;
  let polls = 0;
  const run = imageRunner(mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ id: `image-${++posts}`, status: 'processing' });
    if (++polls === 1) {
      started.resolve();
      return late.promise;
    }
    if (url.endsWith('/image-1')) return Response.json({ status: 'failed' });
    if (polls === 3) return Response.json({}, { status: 429 });
    return Response.json(completedImage);
  }));
  const original = run();
  await started.promise;
  await assert.rejects(run(), /did not complete/);
  await assert.rejects(run(), /still billing/);
  late.resolve(Response.json({ status: 'failed' }));
  await assert.rejects(original, /did not complete/);
  assert.equal((await run()).predictionId, 'image-2');
  assert.equal(posts, 2);
});

test('listed video descriptor sends reference video, reference audio, and its duration', async () => {
  const media = await mp4();
  const request = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'ref' });
    if (url.endsWith('/video/jobs/ref')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/ref.mp4' });
    if (url.startsWith('https://cdn.example/')) return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const descriptor = {
    id: 'lf/catalog-video', name: 'catalog', displayName: 'catalog', providerId: 'aiapbot',
    providerKind: 'aiapbot' as const, modality: 'video' as const, categories: ['VIDEO-TO-VIDEO', 'LIPSYNC'],
    costTier: 'standard' as const, supportedModes: ['video-to-video', 'lipsync'], available: true,
    capabilities: { resolutions: ['720P'], defaultResolution: '720P', durations: [4, 5, 6], defaultDuration: 5 },
  };
  await generateAiapbotVideo({
    model: 'lf/catalog-video', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9',
    mode: 'video-to-video', duration: 6, resolution: '720P', video: 'https://cdn.example/in.mp4',
  }, new Map(), { request, clock: clock(), descriptor });
  await generateAiapbotVideo({
    model: 'lf/catalog-video', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9',
    mode: 'lipsync', duration: 6, resolution: '720P',
    video: 'https://cdn.example/in.mp4', audio: 'https://cdn.example/in.mp3',
  }, new Map(), { request, clock: clock(), descriptor });
  const bodies = callsOf(request).filter((call) => call.url.endsWith('/video/generations')).map((call) => call.body as {
    duration?: number; video_url?: string; audio_url?: string;
  });
  assert.equal(bodies[0]?.duration, 6);
  assert.equal(bodies[0]?.video_url, 'https://cdn.example/in.mp4');
  assert.equal(bodies[1]?.audio_url, 'https://cdn.example/in.mp3');
  assert.equal(bodies[1]?.video_url, 'https://cdn.example/in.mp4');
});

test('aiapbot lipsync reaches the gateway instead of the atlas gate', async (t) => {
  const service = await tempService(t);
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const media = await mp4();
  let posts = 0;
  let submitted: { audio_url?: string; video_url?: string; model?: string } | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: 'lf/happywan', output_modality: 'video' }] });
    }
    if (url.endsWith('/video/generations')) {
      posts += 1;
      submitted = JSON.parse(String(init?.body)) as { audio_url?: string; video_url?: string; model?: string };
      return Response.json({ id: 'lip' });
    }
    if (url.endsWith('/video/jobs/lip')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/lip.mp4' });
    if (url === 'https://cdn.example/lip.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const result = await service.generateVideo({
    model: 'lf/happywan', prompt: PROMPT, mode: 'lipsync', aspectRatio: '16:9',
    duration: 5, resolution: '480p',
    video: 'https://cdn.example/in.mp4', audio: 'https://cdn.example/in.mp3',
  });
  assert.equal(posts, 1);
  assert.equal(submitted?.model, 'lf/happywan');
  assert.equal(submitted?.video_url, 'https://cdn.example/in.mp4');
  assert.equal(submitted?.audio_url, 'https://cdn.example/in.mp3');
  assert.equal(result.outputs.length, 1);
  if (result.outputs[0]?.file) await result.outputs[0].dispose();
});

test('batch image retries isolate slot resume scopes while keeping slot 0 compatible with single-image nodes', async (t) => {
  const service = await tempService(t);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const store = new ProjectStore(path.join(path.dirname(service.configPath), 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const node: CanvasNode = {
    id: 'batch-frame', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Batch', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL, batchCount: 2 },
  };
  const { project, canvas } = await store.createProject({ name: 'BatchTest' });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  const events: string[] = [];
  let posts = 0;
  t.mock.method(globalThis, 'fetch', mockFetch((url, init) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      posts += 1;
      events.push(`post-${posts}`);
      if (posts === 2) return Response.json({ id: 'slot-1-job', status: 'rendering' });
      return Response.json(completedImage);
    }
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/slot-1-job`);
    assert.equal(init?.method, 'GET');
    events.push('resume-slot-1');
    return Response.json(completedImage);
  }));
  await assert.rejects(() => executor.runNode(project.id, canvas.id, node.id), /still billing/);
  const result = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(result.node.data.outputAssets?.length, 2);
  assert.deepEqual(events, ['post-1', 'post-2', 'post-3', 'resume-slot-1']);

  posts = 0;
  events.length = 0;
  const singleNode: CanvasNode = { ...node, id: 'resize-frame' };
  await store.updateCanvas(project.id, canvas.id, { nodes: [singleNode], edges: [] });
  t.mock.method(globalThis, 'fetch', mockFetch((url, init) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      posts += 1;
      events.push(`post-${posts}`);
      return Response.json({ id: 'slot-0-job', status: 'rendering' });
    }
    assert.equal(url, `${AIAPBOT_BASE_URL}/images/jobs/slot-0-job`);
    events.push('resume-slot-0');
    return Response.json(completedImage);
  }));
  await assert.rejects(() => executor.runNode(project.id, canvas.id, singleNode.id), /still billing/);
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [{ ...singleNode, data: { ...singleNode.data, batchCount: 1 } }],
    edges: [],
  });
  const resized = await executor.runNode(project.id, canvas.id, singleNode.id);
  assert.equal(resized.node.data.outputAssets?.length, 1);
  assert.deepEqual(events, ['post-1', 'resume-slot-0']);
});

test('image and speech reject unreadable or invalid reference media before beforeDispatch', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-ref-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let dispatched = 0;
  const beforeDispatch = async () => { dispatched += 1; };
  const request = mockFetch(() => { throw new Error('must not call network'); });
  await assert.rejects(() => generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'edit',
    referenceImages: [path.join(dir, 'missing.png')], beforeDispatch,
  }, { request, clock: clock(), manifest: FIXTURE }));
  assert.equal(dispatched, 0);
  await assert.rejects(() => generateAiapbotSpeech({
    model: 'lf/fixture-speech', apiKey: KEY, prompt: 'hi',
    referenceAudio: path.join(dir, 'missing.wav'), beforeDispatch,
  }, { request, manifest: FIXTURE }));
  assert.equal(dispatched, 0);

  const service = await tempService(t);
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', mockFetch((url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text,audio' }] });
    }
    throw new Error(`unexpected ${url}`);
  }));
  await assert.rejects(() => service.generateAudio({
    model: AIAPBOT_DEFAULT_AUDIO_MODEL, prompt: 'hi',
    referenceAudio: Buffer.from('not-audio'), beforeDispatch,
  }));
  assert.equal(dispatched, 0);
});

test('whitespace-only aiapbot apiKey does not activate default media or text selection', () => {
  const blank = [provider({ id: 'aiapbot', kind: 'aiapbot', enabled: true, apiKey: '   ', baseUrl: AIAPBOT_BASE_URL })];
  const models = [
    {
      id: AIAPBOT_DEFAULT_IMAGE_MODEL, name: 'H3 Image', displayName: 'H3 Image', providerId: 'aiapbot',
      providerKind: 'aiapbot' as const, modality: 'image' as const, categories: ['TEXT-TO-IMAGE'],
      costTier: 'standard' as const, supportedModes: ['text-to-image'], available: true,
    },
    {
      id: 'fallback-image', name: 'Fallback Image', displayName: 'Fallback Image', providerId: 'opendesign-account',
      providerKind: 'opendesign-account' as const, modality: 'image' as const, categories: ['TEXT-TO-IMAGE'],
      costTier: 'standard' as const, supportedModes: ['text-to-image'], available: true,
    },
    {
      id: 'lf/deepseek-v4-flash', name: 'DeepSeek', displayName: 'DeepSeek', providerId: 'aiapbot',
      providerKind: 'aiapbot' as const, modality: 'text' as const, categories: ['TEXT'],
      costTier: 'standard' as const, supportedModes: [], available: true,
    },
    {
      id: 'fallback-text', name: 'Fallback', displayName: 'Fallback', providerId: 'opendesign-account',
      providerKind: 'opendesign-account' as const, modality: 'text' as const, categories: ['TEXT'],
      costTier: 'standard' as const, supportedModes: [], available: true,
    },
  ];
  const ready = [provider({ id: 'aiapbot', kind: 'aiapbot', enabled: true, apiKey: KEY, baseUrl: AIAPBOT_BASE_URL })];
  assert.equal(selectMediaModel(models, blank, true, 'image')?.id, 'fallback-image');
  assert.equal(selectMediaModel(models, ready, true, 'image')?.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(selectTextModels(models, blank, true).selectedModelId, 'fallback-text');
  assert.equal(selectTextModels(models, ready, true).selectedModelId, 'lf/deepseek-v4-flash');
});

test('encodeMedia preserves real file extension MIME headers instead of hardcoded hints', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-mime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mp3Path = path.join(dir, 'voice.mp3');
  const wavPath = path.join(dir, 'clip.wav');
  const movPath = path.join(dir, 'scene.mov');
  await writeFile(mp3Path, Buffer.from('mp3-bytes'));
  await writeFile(wavPath, Buffer.from('wav-bytes'));
  await writeFile(movPath, Buffer.from('mov-bytes'));
  const media = await mp4();
  const request = mockFetch((url) => {
    if (url.endsWith('/audio/speech')) return new Response(Buffer.from('audio'), { headers: { 'content-type': 'audio/mpeg' } });
    if (url.endsWith('/video/generations')) return Response.json({ id: 'mime-vid' });
    if (url.endsWith('/video/jobs/mime-vid')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/mime.mp4' });
    if (url === 'https://cdn.example/mime.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  await generateAiapbotSpeech({
    model: 'lf/fixture-speech', apiKey: KEY, prompt: 'hello', referenceAudio: mp3Path,
  }, { request, manifest: FIXTURE });
  const speechBody = callsOf(request).find((call) => call.url.endsWith('/audio/speech'))?.body as { reference_audio?: string };
  assert.match(speechBody.reference_audio ?? '', /^data:audio\/mpeg;base64,/);

  await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, mode: 'lipsync',
    aspectRatio: '16:9', duration: 5, resolution: '480P', video: movPath, audio: wavPath,
  }, new Map(), { request, clock: clock() });
  const videoBody = callsOf(request).find((call) => call.url.endsWith('/video/generations'))?.body as { video_url?: string; audio_url?: string };
  assert.match(videoBody.video_url ?? '', /^data:video\/quicktime;base64,/);
  assert.match(videoBody.audio_url ?? '', /^data:audio\/wav;base64,/);
});

test('image poll accepts valid payload even when GET /images/jobs/:id omits status', async () => {
  const request = mockFetch((url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'no-status-poll', status: 'queued' });
    if (url === `${AIAPBOT_BASE_URL}/images/jobs/no-status-poll`) {
      return Response.json({ id: 'no-status-poll', data: [{ url: 'https://cdn.example/out.png' }] });
    }
    if (url === 'https://cdn.example/out.png') {
      return new Response(new Uint8Array(VALID_PNG_BUFFER), { headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const result = await imageRunner(request)();
  assert.equal(result.predictionId, 'no-status-poll');
  assert.deepEqual(result.outputs[0]?.buffer, VALID_PNG_BUFFER);
  assert.deepEqual(request.calls.map((call) => call.method), ['POST', 'GET', 'GET']);
});

test('concurrent duplicate image calls share an in-flight sync response without throwing', async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  let posts = 0;
  const tasks = new Map<string, Promise<string>>();
  const request = mockFetch((_url, init) => {
    assert.equal(init?.method, 'POST');
    posts += 1;
    if (posts === 1) {
      started.resolve();
      return finish.promise;
    }
    return Response.json({ data: completedImage.data });
  });
  const run = () => generateAiapbotImage({
    model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'draw', idempotencyKey: 'sync-dup',
  }, { request, clock: clock(), tasks });
  const first = run();
  await started.promise;
  const second = run();
  finish.resolve(Response.json({ data: completedImage.data }));
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(posts, 1);
  assert.equal(r1.predictionId, undefined);
  assert.equal(r2.predictionId, undefined);
  assert.deepEqual(r1.outputs[0]?.buffer, VALID_PNG_BUFFER);
  assert.deepEqual(r2.outputs[0]?.buffer, VALID_PNG_BUFFER);
  const third = await run();
  assert.equal(posts, 2);
  assert.deepEqual(third.outputs[0]?.buffer, VALID_PNG_BUFFER);
});

test('modelsFromCatalogRows rejects compound tier keys and filters disabled production models', () => {
  const listed = modelsFromCatalogRows([
    {
      id: 'lf/demo-video',
      output_modality: 'video',
      pricing_tiers: { '720P_audio': {}, '1080P_audio': {}, foo_2k_bar: {}, pro_4k: {}, '720p': {}, '4k': {} },
    },
    { id: 'lf/happywan', output_modality: 'video', status: 'disabled' },
    { id: 'lf/minimax-h3', output_modality: 'video', availability: 'unavailable' },
  ]);
  assert.deepEqual(listed.map((item) => item.id), ['lf/demo-video']);
  assert.deepEqual(listed[0]?.capabilities?.resolutions, ['720p', '4k']);

  const prodDisabled = modelsFromCatalogRows([
    { id: 'lf/happywan', output_modality: 'video', description: 'Production disabled pending price handoff' },
  ]);
  assert.deepEqual(prodDisabled, []);
});

test('buildAiapbotVideoWire enforces active mode media combinations and accurate mode error names', () => {
  const hw = happywan(), img = 'data:image/png;base64,a', vid = 'https://cdn.example/v.mp4', aud = 'https://cdn.example/a.mp3';
  const cases: Array<[Parameters<typeof buildAiapbotVideoWire>[1], RegExp]> = [
    [{ mode: 'image-to-video', prompt: PROMPT, imageUrl: img, videoUrl: vid }, /image-to-video does not accept video input/],
    [{ mode: 'image-to-video', prompt: PROMPT, imageUrl: img, audioUrl: aud }, /image-to-video does not accept audio input/],
    [{ mode: 'video-to-video', prompt: PROMPT, videoUrl: vid, audioUrl: aud }, /video-to-video does not accept audio input/],
    [{ mode: 'video-to-video', prompt: PROMPT, videoUrl: vid, imageUrl: img }, /video-to-video does not accept image input/],
    [{ mode: 'lipsync', prompt: PROMPT, videoUrl: vid, audioUrl: aud, imageUrl: img }, /lipsync does not accept image input/],
    [{ mode: 'text-to-video', prompt: PROMPT, videoUrl: vid }, /text-to-video does not accept video input/],
    [{ mode: 'reference-to-video', prompt: PROMPT, referenceImageUrls: [img] }, /reference-to-video requires an explicit aspect ratio/],
  ];
  for (const [draft, pattern] of cases) assert.throws(() => buildAiapbotVideoWire(hw, draft), pattern);
});
