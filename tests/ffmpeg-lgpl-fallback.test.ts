import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);

async function runExtractInChild(
  ffmpegPath: string,
  ffprobePath: string,
  samplePath: string,
  outDir: string,
): Promise<{ fullAudioPath: string | null; shots: Array<{ framePath: string; clipPath: string; audioPath: string | null }> }> {
  const code = [
    `import { extractShotAssets } from ${JSON.stringify(new URL('../server/media/ffmpeg.ts', import.meta.url).href)};`,
    `const res = await extractShotAssets(${JSON.stringify(samplePath)}, [{ index: 0, startSec: 0, endSec: 1.2 }], ${JSON.stringify(outDir)}, true);`,
    'console.log(JSON.stringify(res));',
  ].join('\n');
  const { stdout } = await exec('env', [
    `FFMPEG_PATH=${ffmpegPath}`,
    `FFPROBE_PATH=${ffprobePath}`,
    process.execPath,
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    code,
  ]);
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
}

async function createSampleVideo(ffmpeg: string, dir: string): Promise<string> {
  const sample = path.join(dir, 'sample.mp4');
  await exec(ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=navy:s=96x64:r=12:d=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
    '-c:v', 'libopenh264', '-b:v', '500k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', sample,
  ]).catch(async () => {
    await exec(ffmpeg, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=navy:s=96x64:r=12:d=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', sample,
    ]);
  });
  return sample;
}

async function audioCodec(ffprobe: string, file: string): Promise<string> {
  const { stdout } = await exec(ffprobe, [
    '-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file,
  ]);
  return stdout.trim();
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeWrapper(
  dir: string,
  realFfmpeg: string,
  logFile: string,
  mode: 'strip-mp3' | 'fail-mp3',
): Promise<string> {
  const wrapper = path.join(dir, `ffmpeg-${mode}.sh`);
  const encodersBody =
    mode === 'strip-mp3'
      ? `${shellQuote(realFfmpeg)} "$@" | grep -v libmp3lame; exit $?`
      : `echo " A....D libmp3lame          synthetic failing mp3 encoder"; exec ${shellQuote(realFfmpeg)} "$@"`;
  const script = [
    '#!/usr/bin/env bash',
    'set -eo pipefail',
    'for arg in "$@"; do',
    `  if [ "$arg" = "-encoders" ]; then printf 'probe\\n' >> ${shellQuote(logFile)}; ${encodersBody}; fi`,
    `  if [ "$arg" = "libmp3lame" ]; then printf 'mp3\\n' >> ${shellQuote(logFile)}; echo "libmp3lame unavailable" >&2; exit 1; fi`,
    'done',
    `exec ${shellQuote(realFfmpeg)} "$@"`,
  ].join('\n') + '\n';
  await writeFile(wrapper, script, 'utf8');
  await chmod(wrapper, 0o755);
  return wrapper;
}

test('extractShotAssets skips libmp3lame and extracts AAC .m4a when encoder listing lacks libmp3lame', { skip: process.platform === 'win32' }, async (t) => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('ffmpeg/ffprobe unavailable');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-ffmpeg-lgpl-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = await createSampleVideo(ffmpeg, dir);
  const logFile = path.join(dir, 'calls.log');
  const wrapper = await writeWrapper(dir, ffmpeg, logFile, 'strip-mp3');

  const outDir = path.join(dir, 'out');
  const result = await runExtractInChild(wrapper, ffprobe, sample, outDir);
  const fullAudio = result.fullAudioPath;
  const shotAudio = result.shots[0].audioPath;
  assert.ok(fullAudio && fullAudio.endsWith('full-audio.m4a'), `expected .m4a fullAudioPath, got ${fullAudio}`);
  assert.equal(result.shots.length, 1);
  assert.ok(shotAudio && shotAudio.endsWith('orig-audio-01.m4a'), `expected .m4a shot audioPath, got ${shotAudio}`);
  assert.ok((await stat(fullAudio)).size > 0);
  assert.ok((await stat(shotAudio)).size > 0);
  assert.equal(await audioCodec(ffprobe, fullAudio), 'aac');
  assert.equal(await audioCodec(ffprobe, shotAudio), 'aac');

  const log = await readFile(logFile, 'utf8');
  assert.equal(log.match(/^mp3$/gm)?.length ?? 0, 0, 'must not invoke libmp3lame when encoder probe omits it');
  assert.equal(log.match(/^probe$/gm)?.length ?? 0, 1, 'must cache -encoders probe per ffmpeg path');
});

test('extractShotAssets falls back to AAC .m4a if advertised libmp3lame fails at runtime', { skip: process.platform === 'win32' }, async (t) => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('ffmpeg/ffprobe unavailable');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-ffmpeg-lgpl-fail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = await createSampleVideo(ffmpeg, dir);
  const logFile = path.join(dir, 'calls.log');
  const wrapper = await writeWrapper(dir, ffmpeg, logFile, 'fail-mp3');

  const outDir = path.join(dir, 'out');
  const result = await runExtractInChild(wrapper, ffprobe, sample, outDir);
  const fullAudio = result.fullAudioPath;
  const shotAudio = result.shots[0].audioPath;
  assert.ok(fullAudio && fullAudio.endsWith('full-audio.m4a'));
  assert.ok(shotAudio && shotAudio.endsWith('orig-audio-01.m4a'));
  assert.equal(await audioCodec(ffprobe, fullAudio), 'aac');
  assert.equal(await audioCodec(ffprobe, shotAudio), 'aac');
  assert.ok((await readFile(logFile, 'utf8')).includes('mp3'));
});

test('extractShotAssets extracts valid AAC .m4a slices with bundled desktop/.media/ffmpeg', { skip: process.platform === 'win32' }, async (t) => {
  const desktopFfmpeg = path.resolve('desktop/.media/ffmpeg');
  const desktopFfprobe = path.resolve('desktop/.media/ffprobe');
  if (!existsSync(desktopFfmpeg) || !existsSync(desktopFfprobe)) {
    return t.skip('desktop/.media/ffmpeg not built locally');
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-desktop-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sample = await createSampleVideo(desktopFfmpeg, dir);
  const outDir = path.join(dir, 'out');
  const result = await runExtractInChild(desktopFfmpeg, desktopFfprobe, sample, outDir);
  const fullAudio = result.fullAudioPath;
  const shotAudio = result.shots[0].audioPath;
  assert.ok(fullAudio && fullAudio.endsWith('full-audio.m4a'));
  assert.ok(shotAudio && shotAudio.endsWith('orig-audio-01.m4a'));
  assert.ok((await stat(result.shots[0].framePath)).size > 0);
  assert.ok((await stat(result.shots[0].clipPath)).size > 0);
  assert.equal(await audioCodec(desktopFfprobe, fullAudio), 'aac');
  assert.equal(await audioCodec(desktopFfprobe, shotAudio), 'aac');
});
