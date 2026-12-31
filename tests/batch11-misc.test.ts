import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { crc32, deflateRawSync } from 'node:zlib';
import JSZip from 'jszip';
import {
  alignSequentialAudioTracks,
  probeMedia,
  resolveMediaBinaries,
  stitchClips,
} from '../server/media/ffmpeg.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { PROJECT_SCHEMA_VERSION } from '../server/projects/schema.ts';

const execFileAsync = promisify(execFile);

function buildSpoofedUncompressedSizeZip(entries: Array<{ name: string; data: Buffer; claimedSize?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const checksum = crc32(entry.data) >>> 0;
    const claimed = entry.claimedSize ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(claimed, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(claimed, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('alignSequentialAudioTracks applies clamped clip speed to trimmed and probed clips', async (t) => {
  const aligned = await alignSequentialAudioTracks(
    [
      { path: '/tmp/c1.mp4', trimStartSec: 0, trimEndSec: 4, speed: 2 },
      { path: '/tmp/c2.mp4', trimStartSec: 1, trimEndSec: 3, speed: 0.5 },
      { path: '/tmp/c3.mp4', durationSec: 3, speed: 2 },
      { path: '/tmp/c4.mp4', trimStartSec: 0, trimEndSec: 4, speed: Number.NaN },
      { path: '/tmp/c5.mp4', trimStartSec: 0, trimEndSec: 4, speed: 99 },
      { path: '/tmp/c6.mp4', trimStartSec: 0, trimEndSec: 1, speed: 0.01 },
    ],
    [
      { path: '/tmp/s0.wav', role: 'sfx', clipIndex: 0 },
      { path: '/tmp/s1.wav', role: 'sfx', clipIndex: 1 },
      { path: '/tmp/s2.wav', role: 'sfx', clipIndex: 2 },
      { path: '/tmp/s3.wav', role: 'sfx', clipIndex: 3 },
      { path: '/tmp/s4.wav', role: 'sfx', clipIndex: 4 },
      { path: '/tmp/s5.wav', role: 'sfx', clipIndex: 5 },
    ],
  );
  // c1: 4 / 2 = 2s; c2: 2 / 0.5 = 4s; c3: explicit durationSec=3 -> 3s;
  // c4: NaN speed -> 1 -> 4s; c5: speed clamped to 2 -> 2s; c6: speed clamped to 0.5 -> 2s.
  assert.deepEqual(aligned.map((a) => a.startSec), [0, 2, 6, 9, 13, 15]);

  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    t.skip('ffmpeg unavailable');
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b11-align-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clip = path.join(dir, 'two-sec.mp4');
  await execFileAsync(ffmpeg, [
    '-y', '-nostdin',
    '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=24:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip,
  ]);
  const probedAligned = await alignSequentialAudioTracks(
    [{ path: clip, speed: 2 }, { path: clip, speed: 1 }],
    [
      { path: '/tmp/p0.wav', role: 'sfx', clipIndex: 0 },
      { path: '/tmp/p1.wav', role: 'sfx', clipIndex: 1 },
    ],
  );
  assert.equal(probedAligned[0].startSec, 0);
  assert.ok(Math.abs((probedAligned[1].startSec ?? 0) - 1) < 0.15, `expected ~1s, got ${probedAligned[1].startSec}`);
});

test('stitchClips sanitizes invalid numeric audio params and trims original audio longer than video', async (t) => {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    t.skip('ffmpeg unavailable');
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b11-stitch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const longAudioClip = path.join(dir, 'long-audio.mp4');
  const normalClip = path.join(dir, 'normal.mp4');
  const extraWav = path.join(dir, 'extra.wav');
  const outLong = path.join(dir, 'out-long.mp4');
  const outSanitized = path.join(dir, 'out-sanitized.mp4');

  // Video stream 0.8s, audio stream 2.4s (no -shortest).
  await execFileAsync(ffmpeg, [
    '-y', '-nostdin',
    '-f', 'lavfi', '-t', '0.8', '-i', 'color=c=blue:s=64x64:r=24',
    '-f', 'lavfi', '-t', '2.4', '-i', 'sine=frequency=440:sample_rate=44100',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', longAudioClip,
  ]);
  await execFileAsync(ffmpeg, [
    '-y', '-nostdin',
    '-f', 'lavfi', '-t', '0.8', '-i', 'color=c=red:s=64x64:r=24',
    '-f', 'lavfi', '-t', '0.8', '-i', 'sine=frequency=660:sample_rate=44100',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', normalClip,
  ]);
  await execFileAsync(ffmpeg, [
    '-y', '-nostdin',
    '-f', 'lavfi', '-t', '1.0', '-i', 'sine=frequency=330:sample_rate=44100',
    extraWav,
  ]);

  const longResult = await stitchClips({
    clips: [{ path: longAudioClip }, { path: normalClip }],
    outputPath: outLong,
    width: 64,
    height: 64,
    fps: 24,
    smoothClipAudio: true,
  });
  assert.ok(longResult.durationSec <= 1.9, `expected trimmed duration ~1.6s, got ${longResult.durationSec}`);

  const sanitizedResult = await stitchClips({
    clips: [
      {
        path: normalClip,
        volume: Number.NaN,
        speed: Number.NaN,
        trimStartSec: Number.NaN,
        trimEndSec: Number.POSITIVE_INFINITY,
        transitionDurationSec: Number.NaN,
      },
      {
        path: normalClip,
        volume: '1;evil' as unknown as number,
        speed: Number.POSITIVE_INFINITY,
        durationSec: Number.POSITIVE_INFINITY,
      },
    ],
    audioTracks: [
      {
        path: extraWav,
        role: 'voiceover',
        volume: Number.POSITIVE_INFINITY,
        startSec: Number.POSITIVE_INFINITY,
        trimStartSec: Number.POSITIVE_INFINITY,
        durationSec: Number.NaN,
      },
      {
        path: extraWav,
        role: 'bgm',
        volume: '0.5;evil' as unknown as number,
        startSec: -5,
        trimStartSec: -2,
        durationSec: Number.POSITIVE_INFINITY,
      },
    ],
    outputPath: outSanitized,
    width: 64,
    height: 64,
    fps: 24,
  });
  const probed = await probeMedia(sanitizedResult.outputPath);
  assert.equal(probed.hasVideo, true);
  assert.equal(probed.hasAudio, true);
});

test('exportProjectZip rejects traversal and symlinked canvas paths in project metadata', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-b11-archive-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(root, 'projects'));

  const victim = await store.createProject({ name: 'Victim' });
  const source = await store.createProject({ name: 'Source' });

  // Case 1: project.json canvases[].file escapes into sibling project.
  const victimRel = path.relative(source.project.rootDir, path.join(victim.project.rootDir, victim.project.canvases[0].file)).replaceAll(path.sep, '/');
  assert.ok(victimRel.startsWith('../'));
  const sourceMetaPath = path.join(source.project.rootDir, 'project.json');
  const origMeta = JSON.parse(await readFile(sourceMetaPath, 'utf8'));
  await writeFile(
    sourceMetaPath,
    JSON.stringify({
      ...origMeta,
      canvases: [{ ...origMeta.canvases[0], file: victimRel }],
    }, null, 2),
  );
  await assert.rejects(() => exportProjectZip(store, source.project.id), /Invalid canvas path in project/);

  // Case 2: safe relative path in project.json resolves through a symlink outside rootDir.
  const symlinkName = 'canvases/escape.canvas.json';
  await symlink(path.join(victim.project.rootDir, victim.project.canvases[0].file), path.join(source.project.rootDir, symlinkName));
  await writeFile(
    sourceMetaPath,
    JSON.stringify({
      ...origMeta,
      canvases: [{ ...origMeta.canvases[0], file: symlinkName }],
    }, null, 2),
  );
  await assert.rejects(() => exportProjectZip(store, source.project.id), /Invalid canvas path in project/);
});

test('importProjectZip enforces metadata byte budget against forged uncompressedSize headers', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-b11-archive-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(root, 'projects'));

  const padCanvas = (id: string, padLen: number) =>
    Buffer.from(
      JSON.stringify({
        schemaVersion: PROJECT_SCHEMA_VERSION,
        id,
        projectId: 'proj-00000001',
        name: id,
        nodes: [],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }) + ' '.repeat(padLen),
      'utf8',
    );

  const metaJson = Buffer.from(
    JSON.stringify({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: 'proj-00000001',
      name: 'Budget Bomb',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      activeCanvasId: 'c1',
      canvases: [
        { id: 'c1', name: 'c1', file: 'canvases/c1.canvas.json', order: 0, nodeCount: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'c2', name: 'c2', file: 'canvases/c2.canvas.json', order: 1, nodeCount: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'c3', name: 'c3', file: 'canvases/c3.canvas.json', order: 2, nodeCount: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }),
    'utf8',
  );

  const forgedMetaZip = buildSpoofedUncompressedSizeZip([
    { name: 'project.json', data: metaJson, claimedSize: 0 },
    { name: 'canvases/c1.canvas.json', data: padCanvas('c1', 24 * 1024 * 1024), claimedSize: 0 },
  ]);
  await assert.rejects(
    () => importProjectZip(store, forgedMetaZip),
    /too many bytes in the stream|Archive exceeds extraction limits|Archive metadata exceeds maximum allowed size/,
  );

  const c1 = padCanvas('c1', 24 * 1024 * 1024);
  const c2 = padCanvas('c2', 24 * 1024 * 1024);
  const c3 = padCanvas('c3', 24 * 1024 * 1024);
  const overBudgetZip = buildSpoofedUncompressedSizeZip([
    { name: 'project.json', data: metaJson, claimedSize: metaJson.length },
    { name: 'canvases/c1.canvas.json', data: c1, claimedSize: c1.length },
    { name: 'canvases/c2.canvas.json', data: c2, claimedSize: c2.length },
    { name: 'canvases/c3.canvas.json', data: c3, claimedSize: c3.length },
  ]);
  await assert.rejects(
    () => importProjectZip(store, overBudgetZip),
    /Archive exceeds extraction limits|Archive metadata exceeds maximum allowed size/,
  );

  // Sanity check: a normal small archive still imports cleanly.
  const normal = new JSZip();
  normal.file('project.json', JSON.stringify({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: 'proj-00000002',
    name: 'Valid Small',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    activeCanvasId: 'c1',
    canvases: [
      { id: 'c1', name: 'c1', file: 'canvases/c1.canvas.json', order: 0, nodeCount: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
    ],
  }));
  normal.file('canvases/c1.canvas.json', padCanvas('c1', 0));
  const normalBuf = await normal.generateAsync({ type: 'nodebuffer' });
  const imported = await importProjectZip(store, normalBuf);
  assert.equal(imported.project.name, 'Valid Small');
});

test('StoryboardView binds Escape effect with explicit deps and uses localized fallback error text', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'web', 'src', 'components', 'storyboard', 'StoryboardView.tsx'),
    'utf8',
  );
  assert.match(source, /const navigateSelection = useCallback\(/);
  assert.match(source, /const closeDetail = useCallback\(/);
  assert.match(source, /window\.removeEventListener\('keydown', onKeyDown\);\s*\}, \[hasSelectedItem, closeDetail\]\);/);
  assert.doesNotMatch(source, /'Upload failed'/);
  assert.doesNotMatch(source, /'Delete failed'/);
  assert.match(source, /hubCopy\.operationFailed/);
});
