import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import { createServer } from '../server/index.ts';
import { ApiError, pollJob } from '../web/src/api/job-poll.ts';
import type { CanvasNode, WorkflowJob } from '../shared/types.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { AiapbotPortalError, AiapbotRequestError, generateAiapbotImage, generateAiapbotSpeech, generateAiapbotVideo, listAiapbotModels } from '../server/providers/aiapbot.ts';
import { fetchAtlasCloudModels, generateAtlasAudio, generateAtlasImage, generateAtlasText, generateAtlasVideo } from '../server/providers/atlascloud.ts';
import { generateArkVideo, generateCompatibleImage, generateCompatibleSpeech, generateCompatibleText } from '../server/providers/compatible.ts';
import { ProviderRequestError, VideoPendingError, redactProviderDetail } from '../server/providers/errors.ts';
import { generateFalMedia } from '../server/providers/fal.ts';
import { generateWaveSpeedMedia } from '../server/providers/wavespeed.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';

const SECRET_KEY = 'sk-byok-secret-test-value-999';
const FAST_CLOCK = { now: () => 0, wait: async () => {} };

test('redactProviderDetail strips secrets, query tokens, and local paths without mangling prose', () => {
  const cleaned = redactProviderDetail(
    `bad ${SECRET_KEY} Bearer other-token Authorization: Key fal-token /Users/alice/secret.png C:\\Users\\bob\\file.png https://cdn.example/v.mp4?token=QUERY_SECRET`,
    SECRET_KEY,
    'secret prompt text',
  );
  assert.ok(!cleaned.includes(SECRET_KEY));
  assert.ok(!cleaned.includes('other-token'));
  assert.ok(!cleaned.includes('fal-token'));
  assert.ok(!cleaned.includes('QUERY_SECRET'));
  assert.ok(!cleaned.includes('/Users/alice'));
  assert.ok(!cleaned.includes('C:\\Users\\bob'));
  assert.equal(redactProviderDetail('API key invalid', SECRET_KEY), 'API key invalid');
  assert.equal(redactProviderDetail('monkey test failed', SECRET_KEY), 'monkey test failed');
  assert.equal(redactProviderDetail('Incorrect API key provided: sk-other-999', SECRET_KEY), 'Incorrect API key provided: ***');
  assert.equal(redactProviderDetail('Invalid API key: sk-other-999', SECRET_KEY), 'Invalid API key: ***');
  assert.equal(redactProviderDetail('prompt was secret prompt text', SECRET_KEY, 'secret prompt text'), 'prompt was ***');
});

test('Aiapbot emits ProviderRequestError codes and retains taskId on poll 402 and billing-open errors', async () => {
  for (const [status, code] of [[401, 'byok_auth_failed'], [402, 'byok_insufficient_balance'], [403, 'byok_forbidden']] as const) {
    await assert.rejects(
      () => generateAiapbotVideo(
        { model: 'lf/happywan', apiKey: SECRET_KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P' },
        new Map(),
        { clock: FAST_CLOCK, request: async () => new Response(JSON.stringify({ message: `denied ${SECRET_KEY}` }), { status }) },
      ),
      (err: unknown) => {
        assert.ok(err instanceof ProviderRequestError);
        assert.equal(err.status, status);
        assert.equal(err.code, code);
        assert.equal(err.providerId, 'aiapbot');
        assert.equal(err.providerKind, 'aiapbot');
        assert.equal(err.taskId, undefined);
        assert.ok(!err.safeDetail.includes(SECRET_KEY));
        if (status === 402) assert.ok(err instanceof AiapbotPortalError);
        return true;
      },
    );
  }

  // Video poll 402 keeps taskId and AiapbotPortalError identity with provider_billing_open.
  let vidCalls = 0;
  await assert.rejects(
    () => generateAiapbotVideo(
      { model: 'lf/happywan', apiKey: SECRET_KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P' },
      new Map(),
      {
        clock: FAST_CLOCK,
        request: async () => (++vidCalls === 1 ? Response.json({ id: 'vid-402' }) : new Response('top up', { status: 402 })),
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof AiapbotPortalError);
      assert.ok(err instanceof ProviderRequestError);
      assert.equal(err.status, 402);
      assert.equal(err.code, 'provider_billing_open');
      assert.equal(err.taskId, 'vid-402');
      assert.equal(classifyTrackingError(err), 'billing_open');
      return true;
    },
  );

  // Image poll 402 keeps taskId and AiapbotPortalError identity with provider_billing_open.
  let imgCalls = 0;
  await assert.rejects(
    () => generateAiapbotImage(
      { model: 'lf/minimax-h3-image-pro', apiKey: SECRET_KEY, prompt: 'cat' },
      {
        clock: FAST_CLOCK,
        request: async () => (++imgCalls === 1 ? Response.json({ id: 'img-402', status: 'processing' }) : new Response('top up', { status: 402 })),
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof AiapbotPortalError);
      assert.equal(err.code, 'provider_billing_open');
      assert.equal(err.taskId, 'img-402');
      assert.equal(operationFailure(err)?.status, 402);
      assert.equal(operationFailure(err)?.taskId, 'img-402');
      return true;
    },
  );

  // Poll abort emits VideoPendingError(taskId, true) and maps to 409 video_pending / billing_open tracking.
  const ac = new AbortController();
  let abortCalls = 0;
  await assert.rejects(
    () => generateAiapbotVideo(
      { model: 'lf/happywan', apiKey: SECRET_KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P', signal: ac.signal },
      new Map(),
      {
        clock: FAST_CLOCK,
        request: async (input) => {
          if (String(input).startsWith(AIAPBOT_BASE_URL) && ++abortCalls === 1) {
            return Response.json({ id: 'vid-open' });
          }
          ac.abort();
          throw new DOMException('aborted', 'AbortError');
        },
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof VideoPendingError);
      assert.equal(err.timedOut, true);
      assert.equal(err.taskId, 'vid-open');
      assert.equal(classifyTrackingError(err), 'billing_open');
      assert.deepEqual(operationFailure(err), {
        status: 409, code: 'video_pending', taskId: 'vid-open', timedOut: true,
      });
      return true;
    },
  );

  // Post-acceptance video /result and download 402/403 keep taskId and billing_open semantics.
  let vidResCalls = 0;
  await assert.rejects(
    () => generateAiapbotVideo(
      { model: 'lf/happywan', apiKey: SECRET_KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P' },
      new Map(),
      {
        clock: FAST_CLOCK,
        request: async (input) => {
          if (String(input).endsWith('/result')) return new Response('top up', { status: 402 });
          return ++vidResCalls === 1 ? Response.json({ id: 'vid-res-402' }) : Response.json({ status: 'succeeded' });
        },
      },
    ),
    (err: unknown) => err instanceof AiapbotPortalError && err.code === 'provider_billing_open' && err.taskId === 'vid-res-402' && classifyTrackingError(err) === 'billing_open',
  );

  // Post-acceptance image download 402 keeps taskId and provider_billing_open.
  let imgDlCalls = 0;
  await assert.rejects(
    () => generateAiapbotImage(
      { model: 'lf/minimax-h3-image-pro', apiKey: SECRET_KEY, prompt: 'cat' },
      {
        clock: FAST_CLOCK,
        request: async (input) => {
          if (String(input).startsWith('https://93.184.216.34/')) return new Response('top up', { status: 402 });
          return ++imgDlCalls === 1
            ? Response.json({ id: 'img-dl-402', status: 'processing' })
            : Response.json({ status: 'succeeded', data: [{ url: 'https://93.184.216.34/out.png' }] });
        },
      },
    ),
    (err: unknown) => err instanceof AiapbotPortalError && err.code === 'provider_billing_open' && err.taskId === 'img-dl-402',
  );

  // Speech 401/402/403 and catalog 402 emit typed pre-acceptance BYOK errors; 502 stays unmapped.
  await assert.rejects(
    () => generateAiapbotSpeech({ model: 'lf/voxcpm2', apiKey: SECRET_KEY, prompt: 'hi' }, { request: async () => new Response('denied', { status: 401 }) }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_auth_failed' && err.taskId === undefined,
  );
  await assert.rejects(
    () => listAiapbotModels({ apiKey: SECRET_KEY, request: async () => new Response('top up', { status: 402 }) }),
    (err: unknown) => err instanceof AiapbotPortalError && err.code === 'byok_insufficient_balance' && err.taskId === undefined,
  );
  assert.equal(operationFailure(new AiapbotRequestError(502, 'upstream')), undefined);
});

test('AtlasCloud, Compatible, Ark, Fal, and WaveSpeed classify BYOK 401/402/403 and poll 402 cleanly', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(`bad ${SECRET_KEY}`, { status: 401 }));

  await assert.rejects(
    () => fetchAtlasCloudModels({ baseUrl: 'https://atlas.example.invalid', apiKey: SECRET_KEY, forceRefresh: true, preview: true }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_auth_failed' && err.providerId === 'atlascloud',
  );

  fetchMock.mock.mockImplementation(async () => new Response(`low balance ${SECRET_KEY}`, { status: 402 }));
  await assert.rejects(
    () => generateAtlasText({ baseUrl: 'https://atlas.example.invalid', apiKey: SECRET_KEY, model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_insufficient_balance' && !err.safeDetail.includes(SECRET_KEY),
  );

  await assert.rejects(
    () => generateAtlasVideo({ baseUrl: 'https://atlas.example.invalid', apiKey: SECRET_KEY, model: 'vid', prompt: 'pan' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_insufficient_balance' && !err.safeDetail.includes(SECRET_KEY),
  );
  await assert.rejects(
    () => generateAtlasAudio({ baseUrl: 'https://atlas.example.invalid', apiKey: SECRET_KEY, model: 'sfx', prompt: 'rain' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_insufficient_balance' && !err.safeDetail.includes(SECRET_KEY),
  );

  fetchMock.mock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/v1/models')) return Response.json({ data: [] });
    if (url.includes('/api/v1/model/generateImage')) return Response.json({ data: { id: 'atlas-pred-1', status: 'processing' } });
    return new Response('payment needed', { status: 402 });
  });
  await assert.rejects(
    () => generateAtlasImage({ baseUrl: 'https://atlas.example.invalid', apiKey: SECRET_KEY, model: 'flux', prompt: 'cat', pollIntervalMs: 1 }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === 'atlas-pred-1',
  );

  fetchMock.mock.mockImplementation(async () => new Response(`forbidden ${SECRET_KEY} /Users/alice/x.png`, { status: 403 }));
  await assert.rejects(
    () => generateCompatibleText({ baseUrl: 'https://compat.example.invalid/v1', apiKey: SECRET_KEY, model: 'm', messages: [] }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_forbidden' && err.providerKind === 'openai-compatible' && !err.safeDetail.includes(SECRET_KEY),
  );
  await assert.rejects(
    () => generateCompatibleImage({ baseUrl: 'https://compat.example.invalid/v1', apiKey: SECRET_KEY, model: 'img', prompt: 'cat', providerId: 'my-relay' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_forbidden' && err.providerId === 'my-relay' && !err.safeDetail.includes(SECRET_KEY) && !err.safeDetail.includes('/Users/alice'),
  );
  await assert.rejects(
    () => generateCompatibleSpeech({
      baseUrl: 'https://compat.example.invalid/v1', apiKey: SECRET_KEY, input: 'hi',
      model: { id: 'tts', name: 'tts', displayName: 'tts', providerId: 'custom', providerKind: 'openai-compatible', modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard', available: true },
    }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_forbidden' && err.providerId === 'custom' && !err.safeDetail.includes(SECRET_KEY),
  );

  // Ark video submit 401 and poll 402 (explicit skip when FFmpeg is missing).
  const { ffmpeg } = await resolveMediaBinaries();
  await t.test('Ark video submit 401 and poll 402', { skip: !ffmpeg ? 'ffmpeg unavailable' : false }, async () => {
    fetchMock.mock.mockImplementation(async () => new Response(JSON.stringify({ error: { message: `bad ${SECRET_KEY}` } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    await assert.rejects(
      () => generateArkVideo({ baseUrl: 'https://ark.example.invalid/api/v3', apiKey: SECRET_KEY, model: 'doubao-seedance', prompt: 'pan', duration: 5, resolution: '720p', aspectRatio: '16:9' }, new Map()),
      (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_auth_failed' && err.providerId === 'volcengine-ark' && !err.safeDetail.includes(SECRET_KEY),
    );
    let arkCalls = 0;
    fetchMock.mock.mockImplementation(async () => (++arkCalls === 1
      ? Response.json({ id: 'ark-job-1' })
      : new Response(JSON.stringify({ error: { message: 'unpaid' } }), { status: 402, headers: { 'content-type': 'application/json' } })));
    await assert.rejects(
      () => generateArkVideo({ baseUrl: 'https://ark.example.invalid/api/v3', apiKey: SECRET_KEY, model: 'doubao-seedance', prompt: 'pan', duration: 5, resolution: '720p', aspectRatio: '16:9' }, new Map()),
      (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === 'ark-job-1',
    );
  });

  // Fal submit 401, status poll 402, result fetch 402, and poll 402 without request_id.
  fetchMock.mock.mockImplementation(async () => new Response(`denied ${SECRET_KEY}`, { status: 401 }));
  await assert.rejects(
    () => generateFalMedia({ apiKey: SECRET_KEY, model: 'fal:flux', modality: 'image', prompt: 'cat', baseUrl: 'https://fal.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'byok_auth_failed' && err.providerId === 'fal' && !err.safeDetail.includes(SECRET_KEY),
  );
  fetchMock.mock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/s')) return new Response('top up', { status: 402 });
    return Response.json({ request_id: 'fal-req-1', status_url: 'https://fal.example.invalid/s', response_url: 'https://fal.example.invalid/r' });
  });
  await assert.rejects(
    () => generateFalMedia({ apiKey: SECRET_KEY, model: 'fal:flux', modality: 'image', prompt: 'cat', baseUrl: 'https://fal.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === 'fal-req-1',
  );
  fetchMock.mock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/s')) return Response.json({ status: 'COMPLETED' });
    if (url.endsWith('/r')) return new Response('top up', { status: 402 });
    return Response.json({ request_id: 'fal-req-2', status_url: 'https://fal.example.invalid/s', response_url: 'https://fal.example.invalid/r' });
  });
  await assert.rejects(
    () => generateFalMedia({ apiKey: SECRET_KEY, model: 'fal:flux', modality: 'image', prompt: 'cat', baseUrl: 'https://fal.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === 'fal-req-2',
  );
  fetchMock.mock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/s')) return new Response('top up', { status: 402 });
    return Response.json({ status_url: 'https://fal.example.invalid/s', response_url: 'https://fal.example.invalid/r' });
  });
  await assert.rejects(
    () => generateFalMedia({ apiKey: SECRET_KEY, model: 'fal:flux', modality: 'image', prompt: 'cat', baseUrl: 'https://fal.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === undefined,
  );

  // WaveSpeed HTTP 200 string envelope code '402', non-BYOK code 400, and poll 402.
  fetchMock.mock.mockImplementation(async () => Response.json({ code: '402', message: `insufficient ${SECRET_KEY}` }));
  await assert.rejects(
    () => generateWaveSpeedMedia({ apiKey: SECRET_KEY, model: 'wavespeed:img', modality: 'image', prompt: 'cat', baseUrl: 'https://ws.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.status === 402 && err.code === 'byok_insufficient_balance' && err.providerId === 'wavespeed' && !err.safeDetail.includes(SECRET_KEY),
  );
  fetchMock.mock.mockImplementation(async () => Response.json({ code: 400, message: 'bad param' }));
  await assert.rejects(
    () => generateWaveSpeedMedia({ apiKey: SECRET_KEY, model: 'wavespeed:img', modality: 'image', prompt: 'cat', baseUrl: 'https://ws.example.invalid' }),
    (err: unknown) => err instanceof Error && !(err instanceof ProviderRequestError),
  );
  let wsCalls = 0;
  fetchMock.mock.mockImplementation(async () => (++wsCalls === 1
    ? Response.json({ code: 200, data: { id: 'ws-job-1', status: 'processing' } })
    : new Response('unpaid', { status: 402 })));
  await assert.rejects(
    () => generateWaveSpeedMedia({ apiKey: SECRET_KEY, model: 'wavespeed:img', modality: 'image', prompt: 'cat', baseUrl: 'https://ws.example.invalid' }),
    (err: unknown) => err instanceof ProviderRequestError && err.code === 'provider_billing_open' && err.taskId === 'ws-job-1',
  );

  // Non-401/402/403 stays a plain Error.
  fetchMock.mock.mockImplementation(async () => new Response('not found', { status: 404 }));
  await assert.rejects(
    () => generateCompatibleImage({ baseUrl: 'https://compat.example.invalid/v1', apiKey: SECRET_KEY, model: 'img', prompt: 'cat' }),
    (err: unknown) => err instanceof Error && !(err instanceof ProviderRequestError),
  );

  // operationFailure preserves BYOK contract without setting OpenDesign authExpired or billing.
  const projected = operationFailure(new ProviderRequestError({
    status: 401, code: 'byok_auth_failed', providerId: 'atlascloud', providerKind: 'atlascloud', message: 'Invalid key',
  }));
  assert.deepEqual(projected, { status: 401, code: 'byok_auth_failed', providerId: 'atlascloud', providerKind: 'atlascloud' });
  assert.equal(projected?.authExpired, undefined);
  assert.equal(projected?.billing, undefined);
  assert.equal(classifyTrackingError(new VideoPendingError('t-1', true)), 'billing_open');
  // Reconciled 403 / BYOK / billing-open tracking categories.
  assert.equal(classifyTrackingError({ status: 403 }), 'tier_limit_exceeded');
  assert.equal(classifyTrackingError('HTTP 403: Bad Gateway'), 'auth');
  assert.equal(classifyTrackingError({ status: 401, code: 'byok_auth_failed' }), 'byok_auth_failed');
  assert.equal(classifyTrackingError({ status: 402, code: 'byok_insufficient_balance' }), 'byok_insufficient_balance');
  assert.equal(classifyTrackingError({ status: 403, code: 'byok_forbidden' }), 'byok_forbidden');
  assert.equal(classifyTrackingError({ status: 403, code: 'byok_forbidden', message: 'input_policy' }), 'input_policy_rejected');
  assert.equal(classifyTrackingError({ status: 402, code: 'provider_billing_open' }), 'billing_open');
  assert.equal(classifyTrackingError({ status: 409, code: 'provider_billing_open' }), 'billing_open');
});

test('WorkflowExecutor releases pending receipt only on pre-accept BYOK rejection and persists errorCode', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-byok-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'ByokExec' });
  const imgPre: CanvasNode = {
    id: 'img-pre', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Pre', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  const imgPost: CanvasNode = {
    id: 'img-post', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Post', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  const vidOrder: CanvasNode = {
    id: 'vid-order', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Vid', status: 'idle', prompt: 'pan', providerId: 'aiapbot', model: 'lf/happywan' },
  };
  const img400: CanvasNode = {
    id: 'img-400', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: '400', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  const img429: CanvasNode = {
    id: 'img-429', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: '429', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  const img400Task: CanvasNode = {
    id: 'img-400-task', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: '400T', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  const imgBatch: CanvasNode = {
    id: 'img-batch', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Batch', status: 'idle', prompt: 'draw', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro', batchCount: 2 },
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [imgPre, imgPost, vidOrder, img400, img429, img400Task, imgBatch], edges: [] });

  let mode: 'pre' | 'post' | '400' | '429' | '400-task' | 'batch' = 'pre';
  let batchCalls = 0;
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082', 'hex');
  const gateway: ProviderGatewayLike = {
    generateText: async () => { throw new Error('unused'); },
    generateImage: async (input) => {
      await input.beforeDispatch?.();
      if (mode === 'batch') {
        if (++batchCalls === 1) return { outputs: [{ buffer: pngBytes, mimeType: 'image/png' }], model: 'lf/minimax-h3-image-pro', providerId: 'aiapbot' };
        throw new ProviderRequestError({ status: 402, code: 'byok_insufficient_balance', providerId: 'aiapbot', providerKind: 'aiapbot', message: 'low balance' });
      }
      if (mode === '400') throw new AiapbotRequestError(400, 'bad param');
      if (mode === '429') throw new AiapbotRequestError(429, 'rate limited');
      if (mode === '400-task') throw new AiapbotRequestError(400, 'bad poll', { taskId: 'img-task-400' });
      if (mode === 'pre') {
        throw new ProviderRequestError({ status: 401, code: 'byok_auth_failed', providerId: 'aiapbot', providerKind: 'aiapbot', message: 'auth failed' });
      }
      throw new ProviderRequestError({ status: 402, code: 'provider_billing_open', providerId: 'aiapbot', providerKind: 'aiapbot', taskId: 'img-open-1', message: 'still open' });
    },
    generateVideo: async (input) => {
      await input.beforeDispatch?.();
      await input.onReceipt?.({
        taskId: 'vid-order-1', taskUrl: `${AIAPBOT_BASE_URL}/videos/vid-order-1`, status: 'pending', modelId: 'lf/happywan', providerId: 'aiapbot', accountHash: 'test-account',
      });
      throw new ProviderRequestError({ status: 401, code: 'byok_auth_failed', providerId: 'aiapbot', providerKind: 'aiapbot', message: 'auth failed' });
    },
    generateAudio: async () => { throw new Error('unused'); },
  };
  const executor = new WorkflowExecutor(store, gateway);

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-pre', { guarded: true }), ProviderRequestError);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-pre').pendingJob(), undefined);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'img-pre')?.data.errorCode, 'byok_auth_failed');

  mode = '400';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-400', { guarded: true }), AiapbotRequestError);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-400').pendingJob(), undefined);

  mode = '429';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-429', { guarded: true }), AiapbotRequestError);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-429').pendingJob(), undefined);

  mode = '400-task';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-400-task', { guarded: true }), AiapbotRequestError);
  assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-400-task').pendingJob());

  mode = 'batch';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-batch', { guarded: true }), ProviderRequestError);
  assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-batch').pendingJob());

  mode = 'post';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-post', { guarded: true }), ProviderRequestError);
  assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-post').pendingJob());
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'img-post')?.data.errorCode, 'provider_billing_open');

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'vid-order', { guarded: true }), ProviderRequestError);
  assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, 'vid-order').pendingJob());
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'vid-order')?.data.errorCode, 'byok_auth_failed');
});

test('partial-failure runWorkflow preserves first listed errorCode over HttpJobs and pollJob without dropping canvas', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-wf-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(dir, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'WfErr' });
  const vidNode: CanvasNode = {
    id: 'v-pending', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Shot 1', status: 'idle', prompt: 'pan', providerId: 'aiapbot', model: 'lf/happywan', mode: 'text-to-video' },
  };
  const imgNode: CanvasNode = {
    id: 'i-open', type: 'image', position: { x: 0, y: 120 },
    data: { nodeType: 'image', label: 'Shot 2', status: 'idle', prompt: 'frame', providerId: 'aiapbot', model: 'lf/minimax-h3-image-pro' },
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [vidNode, imgNode], edges: [] });

  const gateway: ProviderGatewayLike = {
    generateText: async () => { throw new Error('unused'); },
    generateImage: async () => {
      throw new ProviderRequestError({ status: 402, code: 'provider_billing_open', providerId: 'aiapbot', providerKind: 'aiapbot', taskId: 'img-open-2', message: 'Aiapbot image task img-open-2 is still billing.' });
    },
    generateVideo: async () => { throw new VideoPendingError('vid-1', 'needs_reconciliation'); },
    generateAudio: async () => { throw new Error('unused'); },
  };
  const executor = new WorkflowExecutor(store, gateway);
  const partial = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError: false, concurrency: 1 });
  assert.equal(partial.job.status, 'error');
  assert.equal(partial.job.errorCode, 'provider_billing_open');
  assert.match(partial.job.error ?? '', /Shot 2/);

  const handle = await createServer({ projectsDir: path.join(dir, 'projects'), configPath: path.join(dir, 'config.json') });
  t.after(() => handle.close());
  const localEnv = { incoming: { socket: { remoteAddress: '127.0.0.1', localPort: 80 } } };
  const apiRequest = async <T>(url: string, init: RequestInit): Promise<T> => {
    const res = await handle.app.request(`http://127.0.0.1/api${url}`, {
      ...init,
      headers: { 'content-type': 'application/json', host: '127.0.0.1', origin: 'http://127.0.0.1', ...(init.headers as Record<string, string> | undefined) },
    }, localEnv);
    const body = await res.json();
    if (!res.ok) throw new ApiError((body as { error?: string }).error || 'failed', res.status, body);
    return body as T;
  };

  let wfThrow = false;
  t.mock.method(handle.executor, 'runWorkflow', async (_pid: string, _cid: string, opts: { jobId?: string }) => {
    if (wfThrow) {
      throw new ProviderRequestError({ status: 402, code: 'provider_billing_open', providerId: 'aiapbot', providerKind: 'aiapbot', taskId: 'img-open-3', message: 'Aiapbot image task img-open-3 is still billing.' });
    }
    const job = handle.executor.settledJob(opts.jobId!)!;
    const returned: WorkflowJob = { ...job, status: 'error', progress: 50, error: partial.job.error, errorCode: 'provider_billing_open', message: partial.job.error };
    return { canvas: partial.canvas, job: returned };
  });

  const polled = await pollJob<{ canvas: typeof partial.canvas; job: WorkflowJob }>(
    apiRequest,
    `/projects/${encodeURIComponent(project.id)}/canvases/${encodeURIComponent(canvas.id)}/run`,
    { method: 'POST', body: JSON.stringify({ all: true, stopOnError: false, expectedRevision: partial.canvas.revision }) },
  );
  assert.equal(polled.job.status, 'error');
  assert.equal(polled.job.errorCode, 'provider_billing_open');
  assert.equal(polled.job.progress, 50);
  assert.equal(polled.canvas.id, canvas.id);

  wfThrow = true;
  await assert.rejects(
    () => pollJob(
      apiRequest,
      `/projects/${encodeURIComponent(project.id)}/canvases/${encodeURIComponent(canvas.id)}/run`,
      { method: 'POST', body: JSON.stringify({ all: true, stopOnError: true, expectedRevision: partial.canvas.revision }) },
    ),
    (err: unknown) => err instanceof ApiError && err.status === 402 && (err.body as { code?: string })?.code === 'provider_billing_open',
  );
});
