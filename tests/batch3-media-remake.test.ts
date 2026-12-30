import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import {
  FFMPEG_FORMAT_WHITELISTS,
  ffmpegSafeInputArgs,
  stillImageDemuxer,
} from '../server/media/ffmpeg-safety.ts';
import {
  convertRemakePortrait,
  detectRemakeShots,
  extractShotAssets,
  extractVideoPosterFrame,
  probeMedia,
  renderStillKenBurnsClip,
  resolveMediaBinaries,
  stitchClips,
  trimRemakeSource,
} from '../server/media/ffmpeg.ts';
import { extractActionEvidence } from '../server/remake/action-evidence.ts';
import { analyzeTimeline } from '../server/remake/episode-agent.ts';
import { readMultipartWithLimit, registerRemakeRoutes } from '../server/remake/routes.ts';
import { MAX_UPLOAD_BYTES } from '../server/remake/url-ingest.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { AdaptService } from '../server/remake/adapt.ts';
import type { RemakeService, UploadedFilePayload } from '../server/remake/service.ts';

const exec = promisify(execFile);

test('ffmpegSafeInputArgs emits strict file protocol and safe format whitelists', () => {
  for (const kind of ['video', 'image', 'audio', 'media'] as const) {
    const args = ffmpegSafeInputArgs(kind);
    assert.equal(args.length, 4);
    assert.equal(args[0], '-protocol_whitelist');
    assert.equal(args[1], 'file');
    assert.equal(args[2], '-format_whitelist');
    assert.equal(args[3], FFMPEG_FORMAT_WHITELISTS[kind]);
    const allowed = new Set(args[3].split(','));
    for (const forbidden of ['concat', 'hls', 'dash', 'http', 'https', 'pipe', 'image2', 'subfile']) {
      assert.ok(!allowed.has(forbidden), `${kind} must exclude ${forbidden}`);
    }
  }
  const overridden = ffmpegSafeInputArgs('image', 'png_pipe,jpeg_pipe');
  assert.deepEqual(overridden, ['-protocol_whitelist', 'file', '-format_whitelist', 'png_pipe,jpeg_pipe']);
});

test('media helpers accept valid inputs, reject disguised playlists/concat, and honor AbortSignal', async (t) => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('ffmpeg/ffprobe unavailable');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch3-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validMp4 = path.join(dir, 'valid.mp4');
  const validPng = path.join(dir, 'valid.png');
  const pctPng = path.join(dir, 'frame%02d.png');
  const validWav = path.join(dir, 'valid.wav');
  const fakeHls = path.join(dir, 'fake-hls.mp4');
  const fakeConcat = path.join(dir, 'fake-concat.mp4');
  const fakeConcatImg = path.join(dir, 'fake-concat.png');

  await exec(ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=8:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', validMp4,
  ]);
  await exec(ffmpeg, [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.1', '-frames:v', '1', validPng,
  ]);
  await copyFile(validPng, pctPng);
  await exec(ffmpeg, [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', validWav,
  ]);
  await writeFile(fakeHls, '#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1/seg.ts\n');
  await writeFile(fakeConcat, 'ffconcat version 1.0\nfile /etc/passwd\n');
  await writeFile(fakeConcatImg, 'ffconcat version 1.0\nfile /etc/passwd\n');

  assert.equal(await stillImageDemuxer(validPng), 'png_pipe');
  assert.equal(await stillImageDemuxer(fakeConcatImg), undefined);

  // Valid media succeeds across remake and stitch paths (including generated concat.txt).
  const detected = await detectRemakeShots(validMp4);
  assert.ok(detected.shots.length >= 1);

  const shotOutDir = path.join(dir, 'shots');
  const extracted = await extractShotAssets(validMp4, detected.shots, shotOutDir, detected.hasAudio);
  assert.equal(extracted.shots.length, detected.shots.length);
  assert.ok((await stat(extracted.shots[0].framePath)).size > 0);
  assert.ok((await stat(extracted.shots[0].clipPath)).size > 0);

  const portraitOut = path.join(dir, 'portrait.png');
  await convertRemakePortrait(validPng, portraitOut);
  assert.ok((await stat(portraitOut)).size > 0);

  const trimmedOut = path.join(dir, 'trimmed.mp4');
  await trimRemakeSource(validMp4, trimmedOut, 0, 1);
  assert.ok((await stat(trimmedOut)).size > 0);

  const kenBurnsOut = path.join(dir, 'kenburns.mp4');
  await renderStillKenBurnsClip(validPng, 1, kenBurnsOut, { width: 96, height: 64, fps: 12 });
  assert.ok((await stat(kenBurnsOut)).size > 0);

  const posterOut = path.join(dir, 'poster.jpg');
  assert.equal(await extractVideoPosterFrame(pctPng, posterOut), true);
  assert.ok((await stat(posterOut)).size > 0);

  const stitchedOut = path.join(dir, 'stitched.mp4');
  const stitched = await stitchClips({
    clips: [{ path: validMp4 }, { path: validPng, durationSec: 1 }],
    audioTracks: [{ path: validWav, role: 'sfx', startSec: 0 }],
    outputPath: stitchedOut,
    width: 96,
    height: 64,
    fps: 12,
  });
  assert.ok(stitched.sizeBytes > 0);
  assert.equal(stitched.hasAudio, true);

  const evDir = path.join(dir, 'evidence');
  await mkdir(evDir, { recursive: true });
  const ev = await extractActionEvidence(ffmpeg, validMp4, evDir, false, 0, 2);
  assert.ok(ev.frames.length > 0);

  // Disguised playlist and ffconcat inputs must be rejected by every media helper.
  for (const bad of [fakeHls, fakeConcat]) {
    await assert.rejects(() => probeMedia(bad));
    await assert.rejects(() => detectRemakeShots(bad));
    await assert.rejects(() => extractShotAssets(bad, [{ index: 0, startSec: 0, endSec: 1 }], path.join(dir, 'bad-shots'), false));
    await assert.rejects(() => trimRemakeSource(bad, path.join(dir, 'bad-trim.mp4'), 0, 1));
    await assert.rejects(() => extractActionEvidence(ffmpeg, bad, path.join(dir, 'bad-ev'), false, 0, 1));
  }
  await assert.rejects(() => convertRemakePortrait(fakeConcatImg, path.join(dir, 'bad-portrait.png')));

  // Pre-aborted AbortSignal must reject immediately before launching work.
  const aborted = AbortSignal.abort(new Error('cancelled by test'));
  await assert.rejects(() => detectRemakeShots(validMp4, { signal: aborted }), /cancelled by test/);
  await assert.rejects(() => extractShotAssets(validMp4, detected.shots, shotOutDir, true, aborted), /cancelled by test/);
  await assert.rejects(() => convertRemakePortrait(validPng, portraitOut, aborted), /cancelled by test/);
  await assert.rejects(() => trimRemakeSource(validMp4, trimmedOut, 0, 1, aborted), /cancelled by test/);
  await assert.rejects(() => renderStillKenBurnsClip(validPng, 1, kenBurnsOut, { signal: aborted }), /cancelled by test/);
  await assert.rejects(() => extractVideoPosterFrame(validMp4, posterOut, aborted), /cancelled by test/);
  await assert.rejects(() => extractActionEvidence(ffmpeg, validMp4, evDir, false, 0, 2, aborted), /cancelled by test/);
  await assert.rejects(
    () => analyzeTimeline({
      file: validMp4, scratch: dir, ffmpeg, offset: 0, duration: 2, hasAudio: false,
      system: 'sys', sheet: '', cols: 1, times: [0], cues: [],
    }, async () => { throw new Error('must not call generate'); }, ['visual'], false, aborted),
    /cancelled by test/,
  );
});

test('remake multipart upload rejects oversized Content-Length and cancels overflowing chunked streams', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch3-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let capturedFile: UploadedFilePayload | undefined;
  let capturedFields: Record<string, unknown> | undefined;
  const app = new Hono();
  registerRemakeRoutes(app, {
    hosted: true,
    store: new ProjectStore(path.join(dir, 'projects')),
    providers: {} as ProviderService,
    remakeService: { capabilities: async () => ({}) } as unknown as RemakeService,
    adaptService: {
      analyzeReference: async (args: Record<string, unknown>) => {
        capturedFields = args;
        capturedFile = args.videoFile as UploadedFilePayload | undefined;
        return { reused: false, analysis: { id: 'ok-1' } };
      },
    } as unknown as AdaptService,
  });

  // 1. Oversized Content-Length rejected immediately with 413 without reading the stream.
  let readsOnHeaderReject = 0;
  const unreadBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      readsOnHeaderReject++;
      controller.enqueue(new Uint8Array(64));
    },
  }, { highWaterMark: 0 });
  const headerRejectRes = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=hdr',
      'content-length': String(MAX_UPLOAD_BYTES + 2 * 1024 * 1024),
    },
    body: unreadBody,
    duplex: 'half',
  } as RequestInit);
  assert.equal(headerRejectRes.status, 413);
  assert.equal(readsOnHeaderReject, 0);

  // 2. Chunked stream exceeding MAX_UPLOAD_BYTES + 1 MiB cancels mid-stream via full route.
  const oneMiB = new Uint8Array(1024 * 1024);
  let preamblePulls = 0;
  let preambleCancelled = false;
  const maxPreambleChunks = 700;
  const hugePreambleStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (preamblePulls >= maxPreambleChunks) {
        controller.close();
        return;
      }
      preamblePulls++;
      controller.enqueue(oneMiB);
    },
    cancel() {
      preambleCancelled = true;
    },
  });
  const chunkedRouteRes = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=neverfound' },
    body: hugePreambleStream,
    duplex: 'half',
  } as RequestInit);
  assert.equal(chunkedRouteRes.status, 413);
  assert.equal(preambleCancelled, true);
  assert.ok(preamblePulls < maxPreambleChunks, `expected early cancel, pulled ${preamblePulls}`);

  // 3. Direct unit check with small limit verifies mid-file overflow cancels immediately.
  let filePulls = 0;
  let fileCancelled = false;
  const boundary = 'smalllimit';
  const fileChunk = new Uint8Array(512).fill(0x41);
  const fileOverflowStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="big.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
      ));
    },
    pull(controller) {
      if (filePulls >= 20) {
        controller.enqueue(Buffer.from(`\r\n--${boundary}--\r\n`));
        controller.close();
        return;
      }
      filePulls++;
      controller.enqueue(fileChunk);
    },
    cancel() {
      fileCancelled = true;
    },
  });
  const smallReq = new Request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: fileOverflowStream,
    duplex: 'half',
  } as RequestInit);
  await assert.rejects(
    () => readMultipartWithLimit(smallReq, true, 1024, 256),
    (err: { status?: number; code?: string }) => err.status === 413 && err.code === 'MEDIA_TOO_LARGE',
  );
  assert.equal(fileCancelled, true);
  assert.ok(filePulls < 10, `expected mid-file cancel, pulled ${filePulls}`);

  // 4. Valid multipart with UTF-8 fields, filename*=UTF-8''..., and binary \r\n payload.
  const binaryPayload = Buffer.from([0x00, 0x0d, 0x0a, 0x2d, 0x2d, 0x66, 0x61, 0x6b, 0x65, 0x0d, 0x0a, 0xff, 0xfe]);
  const validBoundary = 'validpart';
  const validBody = Buffer.concat([
    Buffer.from(`--${validBoundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n雨夜短剧\r\n`),
    Buffer.from(
      `--${validBoundary}\r\nContent-Disposition: form-data; name="video"; filename="fallback.mp4"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%E8%A7%86%E9%A2%91.mp4\r\nContent-Type: video/mp4\r\n\r\n`,
    ),
    binaryPayload,
    Buffer.from(`\r\n--${validBoundary}--\r\n`),
  ]);
  const validRes = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${validBoundary}` },
    body: validBody,
  });
  assert.equal(validRes.status, 201);
  assert.equal(capturedFields?.title, '雨夜短剧');
  assert.equal(capturedFile?.filename, '测试视频.mp4');
  assert.deepEqual(capturedFile?.buffer, binaryPayload);

  // Quoted filename with spaces preserved.
  const quotedBody = Buffer.concat([
    Buffer.from(`--${validBoundary}\r\nContent-Disposition: form-data; name="video"; filename="my clip.mp4"\r\n\r\n`),
    Buffer.from('abc'),
    Buffer.from(`\r\n--${validBoundary}--\r\n`),
  ]);
  const quotedParsed = await readMultipartWithLimit(new Request('http://127.0.0.1/x', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${validBoundary}` },
    body: quotedBody,
  }), true);
  assert.equal(quotedParsed.videoFile?.filename, 'my clip.mp4');
  assert.deepEqual(quotedParsed.videoFile?.buffer, Buffer.from('abc'));

  // 5. Malformed multipart cases return 400 INVALID_INPUT; unexpected duplicate field returns 400 INVALID_UPLOAD.
  for (const [ct, body] of [
    ['multipart/form-data', '{}'],
    ['multipart/form-data; boundary=foo', '{}'],
    [`multipart/form-data; boundary=${validBoundary}`, `--${validBoundary}\r\nContent-Disposition: form-data; name="video"; filename="a.mp4"\r\n\r\ntruncated`],
  ] as const) {
    const res = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
      method: 'POST',
      headers: { 'content-type': ct },
      body,
    });
    assert.equal(res.status, 400, ct);
    assert.equal(((await res.json()) as { code?: string }).code, 'INVALID_INPUT');
  }

  const dupBody = Buffer.from(
    `--${validBoundary}\r\nContent-Disposition: form-data; name="video"; filename="1.mp4"\r\n\r\na\r\n` +
    `--${validBoundary}\r\nContent-Disposition: form-data; name="file"; filename="2.mp4"\r\n\r\nb\r\n` +
    `--${validBoundary}--\r\n`,
  );
  const dupRes = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${validBoundary}` },
    body: dupBody,
  });
  assert.equal(dupRes.status, 400);
  assert.equal(((await dupRes.json()) as { code?: string }).code, 'INVALID_UPLOAD');
});
