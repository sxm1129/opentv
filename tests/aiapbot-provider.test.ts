import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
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
import { MissingProviderCredentialsError, ModelUnavailableError, ProviderService } from '../server/providers/store.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_H3_PRICE_LABEL,
  AIAPBOT_PRODUCTION_MODELS,
  aiapbotModelDescriptor,
  aliasAiapbotModelId,
  buildAiapbotVideoWire,
  defaultAiapbotVideoModelId,
  hasReadyAiapbotProvider,
  type AiapbotManifestModel,
} from '../shared/aiapbot-models.ts';
import { reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { pickVideoNodeModel } from '../web/src/store/video-node-model.ts';
import type { ProviderConfig } from '../shared/types.ts';

const KEY = 'super-secret-key';
const PROMPT = 'do not log this prompt';
const PRICE = `¥0.385/${String.fromCharCode(0x79d2)} \u00b7 ${String.fromCharCode(0x4ee5)} Portal ${String.fromCharCode(0x4e3a, 0x51c6)}`;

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
  assert.deepEqual(AIAPBOT_PRODUCTION_MODELS.map((model) => model.id), ['lf/happywan', 'lf/minimax-h3']);
  assert.deepEqual(AIAPBOT_PRODUCTION_MODELS.map((model) => model.modality), ['video', 'video']);
  assert.equal(AIAPBOT_H3_PRICE_LABEL, PRICE);
  assert.equal(AIAPBOT_H3_PRICE_LABEL.includes('$'), false);
  assert.match(happywan().priceLabel ?? '', /Portal/);
  assert.equal(happywan().durationMin, 3);
  assert.equal(happywan().durationMax, 15);
  assert.equal(happywan().pollBudgetMs, 240_000);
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
      mode: 'image-to-video', prompt: 'x', duration: 5, resolution: '768P', imageUrl: 'data:image/png;base64,aa', referenceImageCount: 1,
    }),
    /reference images/,
  );
  assert.throws(
    () => buildAiapbotVideoWire(model, { mode: 'reference-to-video', prompt: 'x', duration: 5, resolution: '768P', referenceImageCount: 2 }),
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
  assert.deepEqual(mapped.content?.map((item) => item.role), ['first_frame']);

  const hd = buildAiapbotVideoWire(model, {
    mode: 'first-last-frame', prompt: 'x', duration: 4, resolution: '1080P',
    imageUrl: 'data:image/png;base64,aa', lastImageUrl: 'data:image/png;base64,bb',
  });
  assert.equal(hd.resolution, '2K');
  assert.equal(hd.ratio, 'adaptive');
  assert.deepEqual(hd.content?.map((item) => item.role), ['first_frame', 'last_frame']);

  const text = buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '9:16', resolution: '720p' });
  assert.equal(text.ratio, '9:16');
  assert.equal(text.resolution, '720P');
  const draft = buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', resolution: '480p', duration: 5 });
  assert.equal(draft.resolution, '480P');
  assert.throws(
    () => buildAiapbotVideoWire(happywan(), { mode: 'text-to-video', prompt: 'x', aspectRatio: '16:9', duration: 100 }),
    /duration/,
  );
  assert.equal(text.content, undefined);
  assert.equal(text.aigc_watermark, false);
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
  const body = submit?.body as { ratio?: string; resolution?: string; aigc_watermark?: boolean; content?: Array<{ role: string }> };
  assert.equal(body.ratio, 'adaptive');
  assert.equal(body.resolution, '768P');
  assert.equal(body.aigc_watermark, false);
  assert.deepEqual(body.content?.map((item) => item.role), ['first_frame']);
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
    /still billing/,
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
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes(PROMPT), false);
      assert.equal(error.message.includes('/Users/hs'), false);
      return true;
    },
  );

  const slow = mockFetch(async (url) => {
    if (url.endsWith('/video/generations')) return Response.json({ id: 'job-slow' });
    return Response.json({ id: 'job-slow', status: 'PENDING' });
  });
  const slowClock = clock();
  slowClock.wait = async () => { slowClock.time = 240_001; };
  const timed: Array<{ waitTimedOut?: boolean | 'needs_reconciliation'; status?: string }> = [];
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: PROMPT, aspectRatio: '16:9', mode: 'text-to-video',
      onReceipt: async (receipt) => { timed.push(receipt); },
    }, new Map(), { request: slow, clock: slowClock }),
    /still billing/,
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
      return Response.json({ id: 'img-1', status: 'succeeded', data: [{ b64_json: Buffer.from('png').toString('base64') }] });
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
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw',
  }, { request, clock: seen, manifest: FIXTURE });
  assert.equal(image.predictionId, 'img-1');
  assert.ok(image.outputs[0]?.buffer.length);
  const speech = await generateAiapbotSpeech({
    model: 'lf/fixture-speech', apiKey: KEY, prompt: 'hello', voice: 'alloy',
  }, { request, manifest: FIXTURE });
  assert.equal(speech.mimeType, 'audio/mpeg');
  await assert.rejects(
    () => generateAiapbotText({ model: 'lf/fixture-text', apiKey: KEY, messages: [] }),
    /not an Aiapbot text model/,
  );
});

test('new video node defaults to lf/minimax-h3 only when aiapbot is ready', () => {
  const ready = [provider({ id: 'aiapbot', kind: 'aiapbot', apiKey: KEY, baseUrl: AIAPBOT_BASE_URL })];
  const picked = pickVideoNodeModel([], ready, false, undefined, 'image-to-video');
  assert.equal(picked?.id, 'lf/minimax-h3');
  assert.equal(picked?.providerId, 'aiapbot');
  const saved = {
    id: 'lf/happywan', name: 'HappyWan', displayName: 'HappyWan', providerId: 'aiapbot', providerKind: 'aiapbot' as const,
    modality: 'video' as const, categories: ['TEXT-TO-VIDEO'], costTier: 'standard' as const,
    supportedModes: ['text-to-video'], available: true,
  };
  assert.equal(pickVideoNodeModel([saved], ready, false, 'lf/happywan', 'text-to-video')?.id, 'lf/happywan');
  assert.equal(pickVideoNodeModel([saved], ready, false, 'lf/happywan', 'image-to-video')?.id, 'lf/minimax-h3');
  assert.equal(pickVideoNodeModel([], ready, false, undefined, 'video-extend')?.id, undefined);
  assert.notEqual(pickVideoNodeModel([], [provider({ id: 'aiapbot', kind: 'aiapbot', enabled: true })], false, undefined, 'image-to-video')?.providerId, 'aiapbot');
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
    /still billing/,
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
      /public https/,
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
  assert.ok(publicHost.outputs[0]?.buffer.length);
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
    /public https/,
  );
});

test('canvas placeholder 720p snaps to HappyWan 480P and an explicit 720P stays', () => {
  const model = aiapbotModelDescriptor(happywan(), true);
  assert.equal(reconcileNodeParamsForModel('video', { resolution: '720p' }, model).resolution, '480P');
  assert.equal(reconcileNodeParamsForModel('video', { resolution: '720P', durationSec: 5 }, model).resolution, undefined);
});
