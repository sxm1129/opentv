import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { promisify } from 'node:util';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES,
  AIAPBOT_VIDEO_ENHANCE_POLL_BUDGET_MS,
  modelsFromCatalogRows,
} from '../shared/aiapbot-models.ts';
import type { CanvasDocument, ProjectMetadata } from '../shared/types.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { aiapbotAccountHash, generateAiapbotVideo } from '../server/providers/aiapbot.ts';
import { resolveUpstreamAiapbotVideoOrder } from '../server/workflows/video-orders.ts';

const execFileAsync = promisify(execFile);
const KEY = 'sk-test-upscale-key';
const OTHER_KEY = 'sk-other-account-key';
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ENHANCE_STD = modelsFromCatalogRows([{
  id: 'lf/volcengine-enhance-video-standard',
  output_modality: 'video',
  input_modality: 'video',
  model_role: 'video_enhance',
  supported_resolutions: ['720P', '1080P', '2K', '4K', '6K', '8K'],
}])[0]!;

const ENHANCE_PRO = modelsFromCatalogRows([{
  id: 'lf/volcengine-enhance-video-professional',
  output_modality: 'video',
  input_modality: 'video',
  model_role: 'video_enhance',
  supported_resolutions: ['720P', '1080P', '2K', '4K'],
}])[0]!;

let cachedMp4: Promise<Buffer> | undefined;
async function tinyMp4(): Promise<Buffer> {
  if (!cachedMp4) {
    cachedMp4 = (async () => {
      const { ffmpeg } = await resolveMediaBinaries();
      assert.ok(ffmpeg, 'ffmpeg must be available for video upscale test');
      const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-fixture-'));
      try {
        const out = path.join(dir, 'sample.mp4');
        await execFileAsync(ffmpeg, [
          '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.5:r=24',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out,
        ], { timeout: 30_000 });
        const { readFile } = await import('node:fs/promises');
        return await readFile(out);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })();
  }
  return cachedMp4;
}

const instantClock = () => ({ now: () => 0, wait: async () => {} });

test('Scheme A prime: local MP4 with spaces/CJK uploads via OSS V4 presigned POST before /video/generations', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale 测试-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mp4Bytes = await tinyMp4();
  const localPath = path.join(dir, '片段 one.mp4');
  await writeFile(localPath, mp4Bytes);

  const steps: string[] = [];
  let presignUrl = '';
  let ossFieldKeys: string[] = [];
  let ossHadAuth = false;
  let genBody: Record<string, unknown> | undefined;
  let genIdempotencyKey = '';
  let beforeDispatchCount = 0;

  const result = await generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: 'ignored',
      video: localPath,
      resolution: '1080P',
      idempotencyKey: 'job-upscale-1:v1',
      beforeDispatch: async () => {
        beforeDispatchCount += 1;
        steps.push('beforeDispatch');
      },
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url, init) => {
        const href = String(url);
        if (href.startsWith(`${AIAPBOT_BASE_URL}/video/assets/presigned?`)) {
          steps.push('presign');
          presignUrl = href;
          return Response.json({
            method: 'POST',
            upload_url: 'https://leap-gateway.oss-cn-beijing.aliyuncs.com',
            fields: {
              key: 'temp-multimodal/org-1/clip.mp4',
              policy: 'base64-policy',
              'x-oss-signature-version': 'OSS4-HMAC-SHA256',
              success_action_status: '201',
              'Content-Type': 'video/mp4',
            },
            download_url: 'https://leap-gateway.oss-cn-beijing.aliyuncs.com/temp-multimodal/org-1/clip.mp4?Signature=abc',
            max_bytes: AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES,
          });
        }
        if (href === 'https://leap-gateway.oss-cn-beijing.aliyuncs.com/' || href === 'https://leap-gateway.oss-cn-beijing.aliyuncs.com') {
          steps.push('oss-upload');
          const headers = new Headers(init?.headers);
          ossHadAuth = headers.has('authorization');
          assert.equal(init?.redirect, 'manual');
          assert.ok(init?.body instanceof FormData, 'OSS upload must be FormData');
          ossFieldKeys = [...init.body.keys()];
          return new Response('', { status: 201 });
        }
        if (href === `${AIAPBOT_BASE_URL}/video/generations`) {
          steps.push('generate');
          const headers = new Headers(init?.headers);
          genIdempotencyKey = headers.get('idempotency-key') ?? '';
          genBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ request_id: 'enh-req-1', status: 'queued' });
        }
        if (href === `${AIAPBOT_BASE_URL}/video/jobs/enh-req-1`) {
          steps.push('poll');
          return Response.json({ status: 'succeeded', result_url: 'https://cdn.example/out-1080p.mp4' });
        }
        if (href === 'https://cdn.example/out-1080p.mp4') {
          steps.push('download');
          return new Response(new Uint8Array(mp4Bytes), { headers: { 'content-type': 'video/mp4' } });
        }
        throw new Error(`unexpected ${href}`);
      },
    },
  );

  assert.equal(beforeDispatchCount, 1);
  assert.deepEqual(steps, ['beforeDispatch', 'presign', 'oss-upload', 'generate', 'poll', 'download']);
  assert.doesNotMatch(presignUrl, /\/v1\/v1\//);
  assert.match(presignUrl, /file_type=video%2Fmp4/);
  assert.match(presignUrl, new RegExp(`file_size=${mp4Bytes.byteLength}`));
  assert.equal(ossHadAuth, false, 'OSS V4 POST must never forward Authorization');
  assert.equal(ossFieldKeys.at(-1), 'file', 'OSS V4 POST requires file as the final form field');
  assert.deepEqual(ossFieldKeys.slice(0, 5), ['key', 'policy', 'x-oss-signature-version', 'success_action_status', 'Content-Type']);
  assert.match(genIdempotencyKey, UUID_V4_RE);
  assert.deepEqual(genBody, {
    model: 'lf/volcengine-enhance-video-standard',
    video_url: 'https://leap-gateway.oss-cn-beijing.aliyuncs.com/temp-multimodal/org-1/clip.mp4?Signature=abc',
    resolution: '1080p',
    fps: 24,
  });
  assert.equal(result.predictionId, 'enh-req-1');
  assert.equal(result.outputs.length, 1);
});

test('Scheme C: source_job_id chains zero-upload and falls back to Scheme A prime on 404/409 with distinct Idempotency-Key', async () => {
  const mp4Bytes = await tinyMp4();
  const seenKeys: string[] = [];
  const seenBodies: Array<Record<string, unknown>> = [];
  let presignCalls = 0;

  // 1. Direct Scheme C success (zero upload)
  const direct = await generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: '',
      sourceJobId: 'vid-upstream-1',
      sourceAccountHash: aiapbotAccountHash(KEY),
      video: mp4Bytes,
      resolution: '2K',
      idempotencyKey: 'chain-1',
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url, init) => {
        const href = String(url);
        if (href.includes('/presigned')) { presignCalls += 1; throw new Error('must not presign'); }
        if (href.endsWith('/video/generations')) {
          seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({ job_id: 'enh-chain-1', status: 'queued' });
        }
        if (href.endsWith('/video/jobs/enh-chain-1')) {
          return Response.json({ status: 'succeeded', result_url: 'https://cdn.example/chain.mp4' });
        }
        if (href === 'https://cdn.example/chain.mp4') {
          return new Response(new Uint8Array(mp4Bytes), { headers: { 'content-type': 'video/mp4' } });
        }
        throw new Error(`unexpected ${href}`);
      },
    },
  );
  assert.equal(presignCalls, 0);
  assert.equal(direct.predictionId, 'enh-chain-1');
  assert.deepEqual(seenBodies[0], {
    model: 'lf/volcengine-enhance-video-standard',
    source_job_id: 'vid-upstream-1',
    resolution: '2k',
    fps: 30,
    scene: 'aigc',
  });

  // 2. 409 TASK_STATE_CONFLICT falls back cleanly to Scheme A' with a distinct Idempotency-Key.
  let genAttempt = 0;
  await assert.rejects(() => generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: '',
      sourceJobId: 'vid-upstream-pending',
      sourceAccountHash: aiapbotAccountHash(KEY),
      video: mp4Bytes,
      idempotencyKey: 'chain-fallback-1',
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url, init) => {
        const href = String(url);
        if (href.endsWith('/video/generations')) {
          genAttempt += 1;
          seenKeys.push(new Headers(init?.headers).get('idempotency-key') ?? '');
          if (genAttempt === 1) {
            return Response.json({ error: { code: 'TASK_STATE_CONFLICT', message: 'not transferred' } }, { status: 409 });
          }
          return Response.json({ id: 'enh-fallback-1', status: 'queued' });
        }
        if (href.includes('/video/assets/presigned')) {
          return Response.json({
            method: 'POST',
            upload_url: 'https://oss.example/upload',
            fields: { key: 'temp/fb.mp4' },
            download_url: 'https://oss.example/temp/fb.mp4',
          });
        }
        if (href === 'https://oss.example/upload') return new Response('', { status: 201 });
        if (href.endsWith('/video/jobs/enh-fallback-1')) {
          return Response.json({ status: 'failed', message: 'stop-fallback' });
        }
        throw new Error(`unexpected ${href}`);
      },
    },
  ), /stop-fallback/);
  assert.equal(genAttempt, 2);
  assert.notEqual(seenKeys[0], seenKeys[1], 'fallback must rotate Idempotency-Key');

  // 2b. 404 TASK_NOT_FOUND also falls back cleanly to Scheme A'.
  let notFoundAttempt = 0;
  await assert.rejects(() => generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: '',
      sourceJobId: 'vid-upstream-404',
      sourceAccountHash: aiapbotAccountHash(KEY),
      video: mp4Bytes,
      idempotencyKey: 'chain-fallback-404',
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url) => {
        const href = String(url);
        if (href.endsWith('/video/generations')) {
          notFoundAttempt += 1;
          if (notFoundAttempt === 1) {
            return Response.json({ error: { code: 'TASK_NOT_FOUND', message: 'not found' } }, { status: 404 });
          }
          return Response.json({ id: 'enh-404-ok', status: 'queued' });
        }
        if (href.includes('/video/assets/presigned')) {
          return Response.json({
            method: 'POST',
            upload_url: 'https://oss.example/upload',
            fields: { key: 'temp/fb404.mp4' },
            download_url: 'https://oss.example/temp/fb404.mp4',
          });
        }
        if (href === 'https://oss.example/upload') return new Response('', { status: 201 });
        if (href.endsWith('/video/jobs/enh-404-ok')) {
          return Response.json({ status: 'failed', message: 'stop-404-fallback' });
        }
        throw new Error(`unexpected ${href}`);
      },
    },
  ), /stop-404-fallback/);
  assert.equal(notFoundAttempt, 2);

  // 3. 409 IDEMPOTENCY_KEY_CONFLICT and codeless HTTP 409 MUST NOT fall back to presigned upload.
  for (const conflictBody of [
    { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'conflict' } },
    { message: 'Idempotency key already in progress' },
  ]) {
    await assert.rejects(
      () => generateAiapbotVideo(
        {
          apiKey: KEY,
          model: 'lf/volcengine-enhance-video-standard',
          mode: 'upscale',
          prompt: '',
          sourceJobId: 'vid-upstream-conflict',
          video: mp4Bytes,
          idempotencyKey: 'conflict-1',
        },
        new Map(),
        {
          descriptor: ENHANCE_STD,
          clock: instantClock(),
          request: async (url) => {
            if (String(url).includes('/presigned')) throw new Error('must not fallback on 409 conflict');
            return Response.json(conflictBody, { status: 409 });
          },
        },
      ),
      /HTTP 409/,
    );
  }

  // 4. Switched API key (mismatched sourceAccountHash) skips Scheme C immediately.
  let switchedGenBody: Record<string, unknown> | undefined;
  await assert.rejects(() => generateAiapbotVideo(
    {
      apiKey: OTHER_KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: '',
      sourceJobId: 'vid-upstream-other-acct',
      sourceAccountHash: aiapbotAccountHash(KEY),
      video: mp4Bytes,
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url, init) => {
        const href = String(url);
        if (href.includes('/video/assets/presigned')) {
          return Response.json({
            method: 'POST',
            upload_url: 'https://oss.example/upload',
            fields: { key: 'temp/sw.mp4' },
            download_url: 'https://oss.example/temp/sw.mp4',
          });
        }
        if (href === 'https://oss.example/upload') return new Response('', { status: 201 });
        if (href.endsWith('/video/generations')) {
          switchedGenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ id: 'enh-sw-1', status: 'queued' });
        }
        if (href.endsWith('/video/jobs/enh-sw-1')) return Response.json({ status: 'failed', message: 'stop-sw' });
        throw new Error(`unexpected ${href}`);
      },
    },
  ), /stop-sw/);
  assert.equal(switchedGenBody?.source_job_id, undefined);
  assert.equal(switchedGenBody?.video_url, 'https://oss.example/temp/sw.mp4');
});

test('Scheme B prime 413 fallback, presigned safety, pro params, flashvsr recognition, and upstream order resolver', async () => {
  // 1. Inline data URL falls back to Scheme A' when gateway returns 413 PAYLOAD_TOO_LARGE.
  let step = 0;
  let finalBody: Record<string, unknown> | undefined;
  await assert.rejects(() => generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-standard',
      mode: 'upscale',
      prompt: '',
      video: 'data:video/mp4;base64,AAAA',
    },
    new Map(),
    {
      descriptor: ENHANCE_STD,
      clock: instantClock(),
      request: async (url, init) => {
        const href = String(url);
        if (href.endsWith('/video/generations')) {
          step += 1;
          if (step === 1) {
            return Response.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'too large' } }, { status: 413 });
          }
          finalBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ id: 'enh-413-ok', status: 'queued' });
        }
        if (href.includes('/video/assets/presigned')) {
          return Response.json({
            method: 'POST',
            upload_url: 'https://oss.example/upload',
            fields: { key: 'temp/413.mp4' },
            download_url: 'https://oss.example/temp/413.mp4',
          });
        }
        if (href === 'https://oss.example/upload') return new Response('', { status: 201 });
        if (href.endsWith('/video/jobs/enh-413-ok')) return Response.json({ status: 'failed', message: 'stop-413' });
        throw new Error(`unexpected ${href}`);
      },
    },
  ), /stop-413/);
  assert.equal(step, 2);
  assert.equal(finalBody?.video_url, 'https://oss.example/temp/413.mp4');

  // 2. Rejects insecure http:// presigned upload_url.
  await assert.rejects(
    () => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: Buffer.from('mp4') },
      new Map(),
      {
        descriptor: ENHANCE_STD,
        clock: instantClock(),
        request: async () => Response.json({
          method: 'POST',
          upload_url: 'http://oss.example/insecure',
          fields: { key: 'temp/x.mp4' },
          download_url: 'https://oss.example/temp/x.mp4',
        }),
      },
    ),
    /unsafe|https/i,
  );

  // 3. Rejects Pro params on standard model, accepts on professional model, recognizes lf/flashvsr + 20min budget.
  await assert.rejects(
    () => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: 'https://cdn.example/a.mp4', extraParams: { skin_smoothing: 50 } },
      new Map(),
      { descriptor: ENHANCE_STD, request: async () => { throw new Error('must not dispatch'); } },
    ),
    /PARAM_INVALID/,
  );
  let proBody: Record<string, unknown> | undefined;
  await assert.rejects(() => generateAiapbotVideo(
    {
      apiKey: KEY,
      model: 'lf/volcengine-enhance-video-professional',
      mode: 'upscale',
      prompt: '',
      video: 'https://cdn.example/a.mp4',
      resolution: '4K',
      extraParams: { skin_smoothing: 40, color_style: 'natural', fps: 60 },
    },
    new Map(),
    {
      descriptor: ENHANCE_PRO,
      clock: instantClock(),
      request: async (url, init) => {
        if (String(url).endsWith('/video/generations')) {
          proBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ id: 'enh-pro-1', status: 'queued' });
        }
        return Response.json({ status: 'failed', message: 'stop-pro' });
      },
    },
  ), /stop-pro/);
  assert.deepEqual(proBody, {
    model: 'lf/volcengine-enhance-video-professional',
    video_url: 'https://cdn.example/a.mp4',
    resolution: '4k',
    fps: 60,
    color_style: 'natural',
    skin_smoothing: 40,
  });

  const flashvsr = modelsFromCatalogRows([{ id: 'lf/flashvsr', output_modality: 'video', input_modality: 'video' }])[0];
  assert.deepEqual(flashvsr?.supportedModes, ['upscale']);
  assert.equal(AIAPBOT_VIDEO_ENHANCE_POLL_BUDGET_MS, 20 * 60_000);

  // 4. resolveUpstreamAiapbotVideoOrder binds strictly to active matching take and ignores replaced/foreign orders.
  const project: Pick<ProjectMetadata, 'videoOrders'> = {
    videoOrders: [
      {
        id: 'ord-1',
        taskId: 'vid-maas-123',
        workspaceId: 'aiapbot',
        accountHash: aiapbotAccountHash(KEY),
        canvasId: 'c1',
        nodeId: 'up-v',
        status: 'saved',
        take: { id: 'take-ord-1', createdAt: '', prompt: '' },
      },
      {
        id: 'ord-2',
        taskId: 'vid-od-999',
        workspaceId: 'ws-od',
        accountHash: 'other',
        canvasId: 'c1',
        nodeId: 'up-od',
        status: 'saved',
        take: { id: 'take-ord-2', createdAt: '', prompt: '' },
      },
    ],
  };
  const canvas: Pick<CanvasDocument, 'id' | 'nodes'> = {
    id: 'c1',
    nodes: [
      {
        id: 'up-v',
        type: 'video',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'video',
          label: 'Upstream',
          status: 'completed',
          activeTakeIndex: 0,
          takeHistory: [{
            id: 'take-ord-1',
            createdAt: '',
            prompt: '',
            outputAssets: [{ id: 'a1', name: 'out.mp4', relativePath: 'assets/out.mp4', kind: 'video', mimeType: 'video/mp4', createdAt: '' }],
          }],
        },
      },
      {
        id: 'up-od',
        type: 'video',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'video',
          label: 'OD',
          status: 'completed',
          activeTakeIndex: 0,
          takeHistory: [{
            id: 'take-ord-2',
            createdAt: '',
            prompt: '',
            outputAssets: [{ id: 'a2', name: 'od.mp4', relativePath: 'assets/od.mp4', kind: 'video', mimeType: 'video/mp4', createdAt: '' }],
          }],
        },
      },
    ],
  };
  assert.deepEqual(
    resolveUpstreamAiapbotVideoOrder(project, canvas, 'down-v', 'up-v', 'assets/out.mp4'),
    { sourceJobId: 'vid-maas-123', sourceAccountHash: aiapbotAccountHash(KEY) },
  );
  assert.equal(resolveUpstreamAiapbotVideoOrder(project, canvas, 'down-v', 'up-v', 'assets/replaced.mp4'), undefined);
  assert.equal(resolveUpstreamAiapbotVideoOrder(project, canvas, 'down-v', 'up-od', 'assets/od.mp4'), undefined);
  assert.equal(resolveUpstreamAiapbotVideoOrder(project, canvas, 'up-v', 'up-v', 'assets/out.mp4'), undefined);

  // Empty accountHash fails closed in both resolveUpstreamAiapbotVideoOrder and prepareAiapbotVideoUpscale.
  const emptyHashProject: Pick<ProjectMetadata, 'videoOrders'> = {
    videoOrders: [{ ...project.videoOrders![0]!, accountHash: '' }],
  };
  assert.equal(resolveUpstreamAiapbotVideoOrder(emptyHashProject, canvas, 'down-v', 'up-v', 'assets/out.mp4'), undefined);
});

test('R1 guards: NO_PROXY SSRF, deferred Scheme C local validation, param-rotated Idempotency-Key, resolution_limit, and readId scope', async () => {
  const { readId } = await import('../server/providers/aiapbot-http.ts');
  const { buildAiapbotVideoWire } = await import('../shared/aiapbot-models.ts');

  // 1. readId ignores request_id by default so sync image responses cannot be misclassified as async jobs.
  assert.equal(readId({ request_id: 'trace-123' }), '');
  assert.equal(readId({ request_id: 'trace-123' }, { allowRequestId: true }), 'trace-123');

  // 2. resolution_limit rejects invalid types/ranges and never leaks alongside resolution.
  assert.throws(
    () => buildAiapbotVideoWire(
      { id: 'lf/volcengine-enhance-video-standard', modality: 'video', displayName: 'x', supportedModes: ['upscale'], pollBudgetMs: 1000, aliases: [] },
      { mode: 'upscale', prompt: '', videoUrl: 'https://cdn.example/a.mp4', resolution: '1080p', extraParams: { resolution_limit: '1080' } },
    ),
    /PARAM_INVALID/,
  );
  const limitWire = buildAiapbotVideoWire(
    { id: 'lf/volcengine-enhance-video-standard', modality: 'video', displayName: 'x', supportedModes: ['upscale'], pollBudgetMs: 1000, aliases: [] },
    { mode: 'upscale', prompt: '', videoUrl: 'https://cdn.example/a.mp4', resolution: '1080p', extraParams: { resolution_limit: 720 } },
  );
  assert.equal(limitWire.resolution, undefined);
  assert.equal(limitWire.resolution_limit, 720);

  // 3. NO_PROXY matching presigned OSS host still enforces DNS SSRF checks.
  await assert.rejects(
    () => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: Buffer.from('mp4') },
      new Map(),
      {
        descriptor: ENHANCE_STD,
        clock: instantClock(),
        env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8080', NO_PROXY: '*.aliyuncs.com' },
        resolve: async () => [{ address: '169.254.169.254', family: 4 }],
        request: async (url) => {
          if (String(url).includes('/video/assets/presigned')) {
            return Response.json({
              method: 'POST',
              upload_url: 'https://bucket.aliyuncs.com/up',
              fields: { key: 'temp/ssrf.mp4' },
              download_url: 'https://bucket.aliyuncs.com/temp/ssrf.mp4',
            });
          }
          throw new Error('must never POST to metadata IP');
        },
      },
    ),
    /unsafe|private|blocked|169\.254/i,
  );

  // 4. Scheme C runs even when local fallback copy is missing/unsupported (defers prepareVideoMedia).
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-defer-'));
  try {
    const badLocal = path.join(dir, 'gone.txt');
    await assert.rejects(() => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', sourceJobId: 'vid-ok', sourceAccountHash: aiapbotAccountHash(KEY), video: badLocal },
      new Map(),
      {
        descriptor: ENHANCE_STD,
        clock: instantClock(),
        request: async (url) => {
          if (String(url).endsWith('/video/generations')) return Response.json({ id: 'enh-defer', status: 'queued' });
          return Response.json({ status: 'failed', message: 'stop-defer' });
        },
      },
    ), /stop-defer/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 5. Same idempotencyKey with changed resolution emits a distinct Idempotency-Key header.
  const keysByRes: string[] = [];
  for (const res of ['1080p', '4k']) {
    await assert.rejects(() => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: 'https://cdn.example/a.mp4', resolution: res, idempotencyKey: 'same-key' },
      new Map(),
      {
        descriptor: ENHANCE_STD,
        clock: instantClock(),
        request: async (url, init) => {
          if (String(url).endsWith('/video/generations')) {
            keysByRes.push(new Headers(init?.headers).get('idempotency-key') ?? '');
            return Response.json({ id: `enh-${res}`, status: 'queued' });
          }
          return Response.json({ status: 'failed', message: `stop-${res}` });
        },
      },
    ), new RegExp(`stop-${res}`));
  }
  assert.notEqual(keysByRes[0], keysByRes[1]);
});

test('Unsupported format rejected locally with MEDIA_FORMAT_UNSUPPORTED', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-badfmt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const badPath = path.join(dir, 'notes.txt');
  await writeFile(badPath, 'not a video');
  await assert.rejects(
    () => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: badPath },
      new Map(),
      { descriptor: ENHANCE_STD, request: async () => { throw new Error('must not dispatch'); } },
    ),
    /MEDIA_FORMAT_UNSUPPORTED/,
  );
});

test('R2 guards: WorkflowExecutor Scheme C missing local clip bypass and proxyOptions fallback when env omits NODE_USE_ENV_PROXY', async (t) => {
  const { configureCompatibleProxy } = await import('../server/providers/compatible-proxy.ts');
  const { ProjectStore } = await import('../server/projects/store.ts');
  const { WorkflowExecutor } = await import('../server/workflows/executor.ts');

  // 1. Inactive env ({}) falls back to proxyOptions snapshot (skips direct private DNS rejection because proxy handles egress).
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8080', NO_PROXY: '' });
  try {
    let uploaded = false;
    await assert.rejects(() => generateAiapbotVideo(
      { apiKey: KEY, model: 'lf/volcengine-enhance-video-standard', mode: 'upscale', prompt: '', video: Buffer.from('mp4') },
      new Map(),
      {
        descriptor: ENHANCE_STD,
        clock: instantClock(),
        env: {},
        resolve: async () => { throw new Error('proxyOptions must bypass direct DNS check'); },
        request: async (url) => {
          const href = String(url);
          if (href.includes('/video/assets/presigned')) {
            return Response.json({ method: 'POST', upload_url: 'https://oss.example/upload', fields: { key: 'temp/px.mp4' }, download_url: 'https://oss.example/temp/px.mp4' });
          }
          if (href === 'https://oss.example/upload') { uploaded = true; return new Response('', { status: 201 }); }
          if (href.endsWith('/video/generations')) return Response.json({ id: 'enh-px', status: 'queued' });
          return Response.json({ status: 'failed', message: 'stop-px' });
        },
      },
    ), /stop-px/);
    assert.equal(uploaded, true);
  } finally {
    configureCompatibleProxy({});
  }

  // 2. WorkflowExecutor allows deleted local clip when upstream saved Aiapbot order matches Scheme C.
  const tmpProjects = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-exec-'));
  t.after(() => rm(tmpProjects, { recursive: true, force: true }));
  const store = new ProjectStore(tmpProjects);
  const created = await store.createProject({ name: 'Scheme C Missing File', kind: 'video', aspectRatio: '16:9' });
  const project = created.project;
  const canvas = created.canvas;
  await store.addProjectCost(project.id, 0, {
    id: 'ord-up',
    taskId: 'vid-maas-saved',
    workspaceId: 'aiapbot',
    accountHash: aiapbotAccountHash(KEY),
    canvasId: canvas.id,
    nodeId: 'up-v',
    status: 'saved',
    take: { id: 'take-ord-up', createdAt: '', prompt: 'up' },
  });
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'up-v',
        type: 'video',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'video',
          label: 'Upstream',
          status: 'completed',
          activeTakeIndex: 0,
          outputAssets: [{ id: 'a1', name: 'deleted.mp4', relativePath: 'assets/deleted.mp4', kind: 'video', mimeType: 'video/mp4', createdAt: '' }],
          takeHistory: [{
            id: 'take-ord-up',
            createdAt: '',
            prompt: 'up',
            outputAssets: [{ id: 'a1', name: 'deleted.mp4', relativePath: 'assets/deleted.mp4', kind: 'video', mimeType: 'video/mp4', createdAt: '' }],
          }],
        },
      },
      {
        id: 'down-v',
        type: 'video',
        position: { x: 240, y: 0 },
        data: { nodeType: 'video', label: 'Upscale', status: 'idle', mode: 'upscale', model: 'lf/volcengine-enhance-video-standard', providerId: 'aiapbot' },
      },
    ],
    edges: [{ id: 'e1', source: 'up-v', target: 'down-v' }],
  });
  let seenSourceJobId: string | undefined;
  const mp4Bytes = await tinyMp4();
  const executor = new WorkflowExecutor(store, {
    async generateText() { return { text: '', model: 't' }; },
    async generateImage() { return { outputs: [], model: 'i' }; },
    async generateAudio() { return { outputs: [], model: 'a' }; },
    async generateVideo(input) {
      seenSourceJobId = input.sourceJobId;
      return { outputs: [{ buffer: mp4Bytes, mimeType: 'video/mp4' }], model: 'lf/volcengine-enhance-video-standard', providerId: 'aiapbot' };
    },
  });
  await executor.runNode(project.id, canvas.id, 'down-v');
  assert.equal(seenSourceJobId, 'vid-maas-saved');
});

test('videoFromSuccess falls back to authenticated /result only on confirmed TUN Fake-IP (IPv4/IPv6)', async (t) => {
  const { videoFromSuccess } = await import('../server/providers/aiapbot.ts');
  const { AiapbotPortalError, AiapbotResultHostError } = await import('../server/providers/aiapbot-http.ts');
  const { configureCompatibleProxy } = await import('../server/providers/compatible-proxy.ts');
  const mp4Bytes = await tinyMp4();
  const fakeIpDomainUrl = 'https://2134193360-amk.vod.cn-north-1.volcvideo.com/temp-volc.mp4';
  const literalFakeIpUrl = 'https://198.18.0.177/temp-volc.mp4';
  const signal = new AbortController().signal;
  let lookupResult: Array<{ address: string; family: number }> = [{ address: '198.18.0.177', family: 4 }];
  const lookupMock = mock.method(dns, 'lookup', async () => lookupResult);
  t.after(() => lookupMock.mock.restore());

  // 1. Public HTTPS domain hitting IPv4 or IPv6 Fake-IP (or dual-stack public IPv4 + Fake-IPv6) falls back cleanly to /result.
  for (const addrs of [
    [{ address: '198.18.0.177', family: 4 }],
    [{ address: '123.125.18.69', family: 4 }, { address: 'fdfe:dcba:9876::7', family: 6 }],
  ]) {
    lookupResult = addrs;
    let hitFakeIp = false;
    let hitResult = false;
    const okBuf = await videoFromSuccess(
      async (url, init) => {
        const href = String(url);
        if (href === fakeIpDomainUrl) { hitFakeIp = true; throw new Error('must not contact Fake-IP'); }
        if (href === `${AIAPBOT_BASE_URL}/video/jobs/vid-fb-1/result`) {
          hitResult = true;
          assert.equal(init?.redirect, 'manual');
          assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${KEY}`);
          return new Response(new Uint8Array(mp4Bytes), { status: 200, headers: { 'content-type': 'video/mp4' } });
        }
        throw new Error(`unexpected ${href}`);
      },
      AIAPBOT_BASE_URL,
      'vid-fb-1',
      { result_url: fakeIpDomainUrl },
      KEY,
      signal,
    );
    assert.equal(hitFakeIp, false);
    assert.equal(hitResult, true);
    assert.deepEqual(okBuf, mp4Bytes);
  }
  lookupResult = [{ address: '198.18.0.177', family: 4 }];

  // 2. Literal IP, mixed Fake-IP + private IP, and proxyOptions mode MUST fail closed without hitting /result.
  await assert.rejects(
    () => videoFromSuccess(async (url) => { throw new Error(`must not fetch ${String(url)}`); }, AIAPBOT_BASE_URL, 'vid-fb-lit', { result_url: literalFakeIpUrl }, KEY, signal),
    (err: unknown) => err instanceof AiapbotResultHostError && !err.dnsBlocked,
  );
  lookupResult = [{ address: '127.0.0.1', family: 4 }, { address: '198.18.0.177', family: 4 }];
  await assert.rejects(
    () => videoFromSuccess(async (url) => { throw new Error(`must not fetch ${String(url)}`); }, AIAPBOT_BASE_URL, 'vid-fb-mix', { result_url: fakeIpDomainUrl }, KEY, signal),
    (err: unknown) => err instanceof AiapbotResultHostError && !err.dnsBlocked,
  );
  lookupResult = [{ address: '198.18.0.177', family: 4 }];
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8080', NO_PROXY: '' });
  try {
    await assert.rejects(
      () => videoFromSuccess(
        async (url) => {
          if (String(url).endsWith('/result')) throw new Error('must not fallback under proxyOptions');
          return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret.mp4' } });
        },
        AIAPBOT_BASE_URL, 'vid-fb-proxy', { result_url: fakeIpDomainUrl }, KEY, signal,
      ),
      (err: unknown) => err instanceof AiapbotResultHostError && !err.dnsBlocked,
    );
    // Explicit NODE_USE_ENV_PROXY=0 opts out of proxyOptions symmetrically in both safeDownload and isFakeIpDomain.
    await assert.rejects(
      () => videoFromSuccess(
        async (url) => {
          if (String(url) === fakeIpDomainUrl) throw new Error('NODE_USE_ENV_PROXY=0 must not bypass DNS via proxyOptions');
          return new Response('', { status: 404 });
        },
        AIAPBOT_BASE_URL, 'vid-fb-optout', { result_url: fakeIpDomainUrl }, KEY, signal, undefined, { NODE_USE_ENV_PROXY: '0' },
      ),
      (err: unknown) => err instanceof AiapbotResultHostError && err.dnsBlocked,
    );
  } finally {
    configureCompatibleProxy({});
  }

  // 3. When /result returns 404/500, cancel unread body and preserve original AiapbotResultHostError.
  let cancelled404 = false;
  const err404Res = new Response(new ReadableStream({
    start(ctrl) { ctrl.enqueue(new TextEncoder().encode('not ready')); },
    cancel() { cancelled404 = true; },
  }), { status: 404 });
  await assert.rejects(
    () => videoFromSuccess(async () => err404Res, AIAPBOT_BASE_URL, 'vid-fb-404', { result_url: fakeIpDomainUrl }, KEY, signal),
    (err: unknown) => err instanceof AiapbotResultHostError && err.dnsBlocked,
  );
  assert.equal(cancelled404, true);

  // 4. When /result returns 402, surface AiapbotPortalError.
  await assert.rejects(
    () => videoFromSuccess(async () => new Response('top up', { status: 402 }), AIAPBOT_BASE_URL, 'vid-fb-402', { result_url: fakeIpDomainUrl }, KEY, signal),
    (err: unknown) => err instanceof AiapbotPortalError,
  );

  // 5. When /result redirects back to an unsafe host, fail closed without looping.
  let resultCalls = 0;
  await assert.rejects(
    () => videoFromSuccess(async () => { resultCalls += 1; return new Response('', { status: 302, headers: { location: fakeIpDomainUrl } }); }, AIAPBOT_BASE_URL, 'vid-fb-loop', { result_url: fakeIpDomainUrl }, KEY, signal),
    (err: unknown) => err instanceof AiapbotResultHostError,
  );
  assert.equal(resultCalls, 1);

  // 6. Non-host errors (e.g. direct HTTP 403) do NOT trigger /result fallback.
  lookupResult = [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => videoFromSuccess(
      async (url) => {
        if (String(url).endsWith('/result')) throw new Error('must not fallback on HTTP 403');
        return new Response('forbidden', { status: 403 });
      },
      AIAPBOT_BASE_URL, 'vid-fb-403', { result_url: 'https://cdn.example/forbidden.mp4' }, KEY, signal,
    ),
    /HTTP 403/,
  );
});
