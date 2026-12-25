import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateAiapbotVideo } from '../server/providers/aiapbot.ts';
import { AIAPBOT_VIDEO_FRAME_MAX_SIDE, fitAiapbotVideoFrame } from '../server/providers/aiapbot-video-frames.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { probeImageBufferDimensions } from '../server/media/image-dimensions.ts';

test('Aiapbot video frames larger than 1280px are downscaled before submit', async (t) => {
  const ffmpeg = (await resolveMediaBinaries()).ffmpeg;
  assert.ok(ffmpeg, 'ffmpeg is required to build the oversized first-frame fixture');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-frame-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oversized = path.join(dir, 'first.jpg');
  execFileSync(ffmpeg, [
    '-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=1600x2800',
    '-frames:v', '1', oversized,
  ]);
  const fitted = await fitAiapbotVideoFrame(oversized);
  assert.ok(Buffer.isBuffer(fitted.media));
  assert.equal(fitted.mimeType, 'image/jpeg');
  const dimensions = probeImageBufferDimensions(fitted.media);
  assert.ok(dimensions);
  assert.ok(Math.max(dimensions.width, dimensions.height) <= AIAPBOT_VIDEO_FRAME_MAX_SIDE);
  const unchanged = await fitAiapbotVideoFrame(fitted.media);
  assert.equal(unchanged.media, fitted.media);
});

test('H3 image-to-video submits a downscaled first frame for oversized stills', async (t) => {
  const ffmpeg = (await resolveMediaBinaries()).ffmpeg;
  assert.ok(ffmpeg, 'ffmpeg is required to build the oversized first-frame fixture');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-frame-submit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oversized = path.join(dir, 'first.jpg');
  execFileSync(ffmpeg, [
    '-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=1600x2800',
    '-frames:v', '1', oversized,
  ]);
  let submitted: { image_url?: string } | undefined;
  await assert.rejects(() => generateAiapbotVideo({
    model: 'lf/minimax-h3', apiKey: 'test-aiapbot-frame-key', prompt: 'dolly in',
    mode: 'image-to-video', duration: 5, image: oversized,
  }, new Map(), {
    request: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/video/generations')) {
        submitted = JSON.parse(String(init?.body ?? '{}')) as { image_url?: string };
        return Response.json({ id: 'job-frame' });
      }
      if (url.endsWith('/video/jobs/job-frame')) return Response.json({ status: 'failed', error: 'stop after submit' });
      throw new Error(`unexpected ${url}`);
    },
    clock: { now: () => 0, wait: async () => undefined },
  }));
  const payload = submitted?.image_url ?? '';
  assert.match(payload, /^data:image\/jpeg;base64,/);
  const bytes = Buffer.from(payload.slice(payload.indexOf(',') + 1), 'base64');
  const dimensions = probeImageBufferDimensions(bytes);
  assert.ok(dimensions);
  assert.ok(Math.max(dimensions.width, dimensions.height) <= AIAPBOT_VIDEO_FRAME_MAX_SIDE);
});
