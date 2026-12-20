import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { generateAiapbotVideo } from '../server/providers/aiapbot.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import type { CanvasNode } from '../shared/types.ts';

const KEY = 'test-aiapbot-workflow-key';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

let cachedMp4: Buffer | undefined;
async function validMp4(): Promise<Buffer> {
  if (cachedMp4) return cachedMp4;
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg, 'FFmpeg is required for Aiapbot workflow video tests.');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-wf-mp4-'));
  const file = path.join(dir, 'sample.mp4');
  try {
    execFileSync(ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
    ], { stdio: 'ignore' });
    const { readFile } = await import('node:fs/promises');
    cachedMp4 = await readFile(file);
    return cachedMp4;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setupWorkflow(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-wf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(path.join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const store = new ProjectStore(path.join(dir, 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const { project, canvas } = await store.createProject({ name: 'AiapbotWorkflow' });
  return { dir, store, executor, project, canvas };
}

test('WorkflowExecutor runs Aiapbot image-to-video and first-last-frame without frame reference conflicts', async (t) => {
  const media = await validMp4();
  const { store, executor, project, canvas } = await setupWorkflow(t);
  const firstRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'first.png', mimeType: 'image/png', source: 'uploaded' });
  const lastRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'last.png', mimeType: 'image/png', source: 'uploaded' });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/happywan', output_modality: 'video' },
        { id: 'lf/minimax-h3', output_modality: 'video' },
      ] });
    }
    if (url === `${AIAPBOT_BASE_URL}/video/generations`) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: `wf-${bodies.length}` });
    }
    if (url.startsWith(`${AIAPBOT_BASE_URL}/video/jobs/`)) {
      return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/wf.mp4' });
    }
    if (url === 'https://cdn.example/wf.mp4') {
      return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    }
    throw new Error(`unexpected ${url}`);
  });

  const frameA: CanvasNode = {
    id: 'img-a', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'First', status: 'completed', outputAssets: [firstRef] },
  };
  const frameB: CanvasNode = {
    id: 'img-b', type: 'image', position: { x: 0, y: 100 },
    data: { nodeType: 'image', label: 'Last', status: 'completed', outputAssets: [lastRef] },
  };

  for (const [model, mode, edges] of [
    ['lf/happywan', 'image-to-video', [{ id: 'e1', source: 'img-a', target: 'vid' }]],
    ['lf/minimax-h3', 'image-to-video', [{ id: 'e1', source: 'img-a', target: 'vid' }]],
    ['lf/happywan', 'first-last-frame', [
      { id: 'e1', source: 'img-a', target: 'vid', targetHandle: 'first_frame' },
      { id: 'e2', source: 'img-b', target: 'vid', targetHandle: 'last_frame' },
    ]],
    ['lf/minimax-h3', 'first-last-frame', [
      { id: 'e1', source: 'img-a', target: 'vid', targetHandle: 'first_frame' },
      { id: 'e2', source: 'img-b', target: 'vid', targetHandle: 'last_frame' },
    ]],
  ] as const) {
    const vid: CanvasNode = {
      id: 'vid', type: 'video', position: { x: 300, y: 0 },
      data: { nodeType: 'video', label: 'Video', status: 'idle', prompt: 'pan', providerId: 'aiapbot', model, mode, durationSec: 5, resolution: model === 'lf/minimax-h3' ? '768P' : '480P' },
    };
    await store.updateCanvas(project.id, canvas.id, { nodes: [frameA, frameB, vid], edges: [...edges] });
    const result = await executor.runNode(project.id, canvas.id, 'vid');
    assert.equal(result.node.data.outputAssets?.length, 1);
    const body = bodies.at(-1)!;
    assert.equal(body.model, model);
    assert.equal(body.reference_images, undefined);
    assert.ok(typeof body.image_url === 'string');
    if (mode === 'first-last-frame') assert.ok(typeof body.last_frame === 'string');
  }
});

test('WorkflowExecutor runs HappyWan video-to-video with a style reference image while direct i2v still rejects distinct extras', async (t) => {
  const media = await validMp4();
  const { dir, store, executor, project, canvas } = await setupWorkflow(t);
  const videoRef = await store.saveAssetBuffer(project.id, { buffer: media, filename: 'src.mp4', mimeType: 'video/mp4', source: 'uploaded' });
  const styleRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'style.png', mimeType: 'image/png', source: 'uploaded' });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: 'lf/happywan', output_modality: 'video' }] });
    if (url === `${AIAPBOT_BASE_URL}/video/generations`) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 'v2v-1' });
    }
    if (url === `${AIAPBOT_BASE_URL}/video/jobs/v2v-1`) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/v2v.mp4' });
    if (url === 'https://cdn.example/v2v.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const srcVid: CanvasNode = {
    id: 'src-vid', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Src', status: 'completed', outputAssets: [videoRef] },
  };
  const styleImg: CanvasNode = {
    id: 'style-img', type: 'image', position: { x: 0, y: 120 },
    data: { nodeType: 'image', label: 'Style', status: 'completed', outputAssets: [styleRef] },
  };
  const v2v: CanvasNode = {
    id: 'v2v', type: 'video', position: { x: 300, y: 0 },
    data: { nodeType: 'video', label: 'Edit', status: 'idle', prompt: 'restyle', providerId: 'aiapbot', model: 'lf/happywan', mode: 'video-to-video', aspectRatio: '16:9', durationSec: 5, resolution: '480P' },
  };
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [srcVid, styleImg, v2v],
    edges: [
      { id: 'ev', source: 'src-vid', target: 'v2v' },
      { id: 'es', source: 'style-img', target: 'v2v', sourceHandle: 'out_image' },
    ],
  });
  const result = await executor.runNode(project.id, canvas.id, 'v2v');
  assert.equal(result.node.data.outputAssets?.length, 1);
  assert.ok(typeof bodies[0]?.video_url === 'string');
  assert.ok(Array.isArray(bodies[0]?.reference_images) && bodies[0].reference_images.length === 1);

  const first = path.join(dir, 'first.png');
  const extra = path.join(dir, 'extra.png');
  await writeFile(first, TINY_PNG);
  await writeFile(extra, TINY_PNG);
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'image-to-video',
      image: first, referenceImages: [extra], duration: 5, resolution: '480P',
    }, new Map(), { request: () => { throw new Error('must not post'); } }),
    /does not accept reference images/,
  );
});
