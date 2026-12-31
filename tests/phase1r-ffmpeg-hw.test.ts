import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isHardwareVideoEncoderArgs,
  resolveHardwareEncoderArgs,
  runFfmpegWithVideoEncoderFallback,
  videoEncoderArgs,
} from '../server/media/ffmpeg.ts';

const ALL_HW_LISTING = [
  ' V....D libx264              libx264 H.264 / AVC',
  ' V....D libopenh264          OpenH264 H.264',
  ' V....D h264_videotoolbox    VideoToolbox H.264 Encoder',
  ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder',
  ' V....D h264_mf              H264 via MediaFoundation',
  ' V....D h264_vaapi           H.264/AVC (VAAPI)',
].join('\n');

const SW_ONLY_LISTING = [
  ' V....D libx264              libx264 H.264 / AVC',
  ' V....D libopenh264          OpenH264 H.264',
  ' V....D my_h264_nvenc_fake   Not a real NVENC encoder',
].join('\n');

test('resolveHardwareEncoderArgs defaults to software and honors opt-in modes', () => {
  for (const opts of [
    { platform: 'darwin' as const },
    { platform: 'darwin' as const, hwaccel: '0' },
    { platform: 'darwin' as const, hwaccel: 'off' },
    { platform: 'win32' as const, hwaccel: 'false' },
    { platform: 'linux' as const, hwaccel: 'invalid' },
    { platform: 'darwin' as const, env: { OPENTV_FFMPEG_HWACCEL: '0' } },
    { platform: 'darwin' as const, env: { OPENTV_FFMPEG_HWACCEL: '1' }, hwaccel: '0' },
  ]) {
    assert.equal(resolveHardwareEncoderArgs(ALL_HW_LISTING, opts), null, JSON.stringify(opts));
  }

  for (const hwaccel of ['1', 'auto', 'AUTO']) {
    assert.deepEqual(
      resolveHardwareEncoderArgs(ALL_HW_LISTING, { platform: 'darwin', hwaccel }),
      ['-c:v', 'h264_videotoolbox', '-b:v', '5000000'],
    );
  }
  assert.deepEqual(
    resolveHardwareEncoderArgs(ALL_HW_LISTING, {
      platform: 'darwin',
      env: { OPENTV_FFMPEG_HWACCEL: 'auto' },
      bitrateKbps: 2500,
    }),
    ['-c:v', 'h264_videotoolbox', '-b:v', '2500000'],
  );
  assert.deepEqual(
    resolveHardwareEncoderArgs(ALL_HW_LISTING, {
      platform: 'darwin',
      env: { OPENTV_FFMPEG_HWACCEL: '0' },
      hwaccel: '1',
      bitrateKbps: 100,
    }),
    ['-c:v', 'h264_videotoolbox', '-b:v', '500000'],
  );
  assert.deepEqual(
    resolveHardwareEncoderArgs(ALL_HW_LISTING, { platform: 'darwin', hwaccel: '1', bitrateKbps: 99_999 }),
    ['-c:v', 'h264_videotoolbox', '-b:v', '50000000'],
  );
});

test('resolveHardwareEncoderArgs follows OS priority chains and returns null without GPU encoders', () => {
  assert.deepEqual(
    resolveHardwareEncoderArgs(ALL_HW_LISTING, { platform: 'win32', hwaccel: '1' }),
    ['-c:v', 'h264_nvenc', '-b:v', '5000000'],
  );
  assert.deepEqual(
    resolveHardwareEncoderArgs(' V....D h264_mf  MediaFoundation', { platform: 'win32', hwaccel: 'auto' }),
    ['-c:v', 'h264_mf', '-b:v', '5000000'],
  );
  assert.deepEqual(
    resolveHardwareEncoderArgs(ALL_HW_LISTING, { platform: 'linux', hwaccel: '1' }),
    ['-c:v', 'h264_nvenc', '-b:v', '5000000'],
  );
  assert.deepEqual(
    resolveHardwareEncoderArgs(' V....D h264_vaapi  VAAPI', { platform: 'linux', hwaccel: 'auto' }),
    ['-c:v', 'h264_vaapi', '-b:v', '5000000'],
  );
  assert.equal(resolveHardwareEncoderArgs(SW_ONLY_LISTING, { platform: 'darwin', hwaccel: '1' }), null);
  assert.equal(resolveHardwareEncoderArgs(SW_ONLY_LISTING, { platform: 'win32', hwaccel: '1' }), null);
  assert.equal(resolveHardwareEncoderArgs(SW_ONLY_LISTING, { platform: 'linux', hwaccel: '1' }), null);
  assert.equal(resolveHardwareEncoderArgs(ALL_HW_LISTING, { platform: 'freebsd', hwaccel: '1' }), null);
});

test('videoEncoderArgs keeps software default and switches to OS hardware encoder only when opted in', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-hw-encoder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeFakeFfmpeg = async (name: string, listing: string) => {
    const file = path.join(dir, name);
    const script = [
      '#!/usr/bin/env bash',
      'cat <<\'EOF\'',
      listing,
      'EOF',
    ].join('\n') + '\n';
    await writeFile(file, script, 'utf8');
    await chmod(file, 0o755);
    return file;
  };

  const allHw = await writeFakeFfmpeg('ffmpeg-all.sh', ALL_HW_LISTING);
  const openOnly = await writeFakeFfmpeg('ffmpeg-open.sh', ' V....D libopenh264  OpenH264');
  const expectedBitrate = String(Math.round(1280 * 720 * 24 * 0.15));

  assert.deepEqual(await videoEncoderArgs(allHw, 1280, 720, 24), ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20']);
  assert.deepEqual(
    await videoEncoderArgs(allHw, 1280, 720, 24, { platform: 'darwin', hwaccel: '1' }),
    ['-c:v', 'h264_videotoolbox', '-b:v', expectedBitrate],
  );
  assert.deepEqual(
    await videoEncoderArgs(allHw, 1280, 720, 24, {
      platform: 'win32',
      env: { OPENTV_FFMPEG_HWACCEL: 'auto' },
      bitrateKbps: 3000,
    }),
    ['-c:v', 'h264_nvenc', '-b:v', '3000000'],
  );
  assert.deepEqual(
    await videoEncoderArgs(openOnly, 1280, 720, 24, { platform: 'linux', hwaccel: 'auto' }),
    ['-c:v', 'libopenh264', '-b:v', expectedBitrate],
  );
});

test('runFfmpegWithVideoEncoderFallback retries once on hardware failure and never retries software or abort', async () => {
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'h264_videotoolbox', '-b:v', '5000000']), true);
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'h264_nvenc', '-b:v', '5000000']), true);
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'h264_mf', '-b:v', '5000000']), true);
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'h264_vaapi', '-b:v', '5000000']), true);
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'libx264', '-preset', 'fast', '-crf', '20']), false);
  assert.equal(isHardwareVideoEncoderArgs(['-c:v', 'libopenh264', '-b:v', '5000000']), false);
  assert.equal(isHardwareVideoEncoderArgs([]), false);

  const hwArgs = ['-c:v', 'h264_nvenc', '-b:v', '4000000'];
  const swArgs = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20'];

  // 1. Hardware failure -> exactly 1 software fallback retry.
  const calls: string[][] = [];
  const res = await runFfmpegWithVideoEncoderFallback(
    '/fake/ffmpeg',
    (enc) => ['-y', ...enc, 'out.mp4'],
    hwArgs,
    { width: 640, height: 360, fps: 24 },
    async (_bin, args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('No NVENC capable devices found');
      return 'ok-sw';
    },
    async () => swArgs,
  );
  assert.deepEqual(res, { stdout: 'ok-sw', encoderArgs: swArgs, usedSoftwareFallback: true });
  assert.deepEqual(calls, [
    ['-y', ...hwArgs, 'out.mp4'],
    ['-y', ...swArgs, 'out.mp4'],
  ]);

  // 2. Hardware success -> no fallback call.
  let hwOnlyCalls = 0;
  const hwOk = await runFfmpegWithVideoEncoderFallback(
    '/fake/ffmpeg',
    (enc) => ['-y', ...enc, 'out.mp4'],
    hwArgs,
    { width: 640, height: 360, fps: 24 },
    async () => {
      hwOnlyCalls++;
      return 'ok-hw';
    },
    async () => {
      throw new Error('should not query software fallback');
    },
  );
  assert.deepEqual(hwOk, { stdout: 'ok-hw', encoderArgs: hwArgs, usedSoftwareFallback: false });
  assert.equal(hwOnlyCalls, 1);

  // 3. Software failure -> no retry.
  let swCalls = 0;
  await assert.rejects(
    runFfmpegWithVideoEncoderFallback(
      '/fake/ffmpeg',
      (enc) => ['-y', ...enc, 'out.mp4'],
      swArgs,
      { width: 640, height: 360, fps: 24 },
      async () => {
        swCalls++;
        throw new Error('bad input');
      },
      async () => swArgs,
    ),
    /bad input/,
  );
  assert.equal(swCalls, 1);

  // 4. Aborted before start -> runner never called.
  const preAborted = new AbortController();
  preAborted.abort(new Error('cancelled before start'));
  let preCalls = 0;
  await assert.rejects(
    runFfmpegWithVideoEncoderFallback(
      '/fake/ffmpeg',
      (enc) => enc,
      hwArgs,
      { width: 640, height: 360, fps: 24, signal: preAborted.signal },
      async () => {
        preCalls++;
        return 'never';
      },
      async () => swArgs,
    ),
    /cancelled before start/,
  );
  assert.equal(preCalls, 0);

  // 5. Aborted during hardware run -> must NOT retry with software.
  const midAbort = new AbortController();
  let midCalls = 0;
  let swQueried = false;
  await assert.rejects(
    runFfmpegWithVideoEncoderFallback(
      '/fake/ffmpeg',
      (enc) => enc,
      hwArgs,
      { width: 640, height: 360, fps: 24, signal: midAbort.signal },
      async () => {
        midCalls++;
        midAbort.abort(new Error('aborted mid-encode'));
        throw new Error('killed');
      },
      async () => {
        swQueried = true;
        return swArgs;
      },
    ),
    /aborted mid-encode/,
  );
  assert.equal(midCalls, 1);
  assert.equal(swQueried, false);
});
