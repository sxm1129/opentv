import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export class InvalidStitchOutputNameError extends Error {
  readonly code = 'invalid_output_name' as const;

  constructor(message = 'Invalid outputName') {
    super(message);
    this.name = 'InvalidStitchOutputNameError';
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export function resolveStitchOutputName(rawOutputName: unknown): string {
  if (rawOutputName === undefined || rawOutputName === null) {
    return `final-${Date.now()}-${randomUUID()}.mp4`;
  }
  if (typeof rawOutputName !== 'string') {
    throw new InvalidStitchOutputNameError();
  }
  if (CONTROL_CHAR_RE.test(rawOutputName)) {
    throw new InvalidStitchOutputNameError();
  }
  const trimmed = rawOutputName.trim();
  if (!trimmed) {
    return `final-${Date.now()}-${randomUUID()}.mp4`;
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed.toLowerCase() === '.mp4' ||
    path.basename(trimmed) !== trimmed ||
    path.posix.basename(trimmed) !== trimmed ||
    path.win32.basename(trimmed) !== trimmed
  ) {
    throw new InvalidStitchOutputNameError();
  }
  const outName = trimmed.toLowerCase().endsWith('.mp4') ? trimmed : `${trimmed}.mp4`;
  const stem = outName.slice(0, -4);
  if (
    !stem ||
    !stem.trim() ||
    stem === '.' ||
    stem === '..' ||
    path.basename(outName) !== outName
  ) {
    throw new InvalidStitchOutputNameError();
  }
  return outName;
}

async function lstatIfPresent(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

async function assertNoSymlink(target: string): Promise<Stats | null> {
  const info = await lstatIfPresent(target);
  if (info?.isSymbolicLink()) {
    throw new InvalidStitchOutputNameError('Symbolic links are not permitted in stitch output path');
  }
  return info;
}

export async function resolveStitchOutputPaths(projectRootDir: string, rawOutputName: unknown) {
  const outName = resolveStitchOutputName(rawOutputName);
  const assetsDir = path.resolve(projectRootDir, 'assets');
  const videosDir = path.resolve(assetsDir, 'videos');
  const relativePath = `assets/videos/${outName}`;
  const absOutputPath = path.resolve(videosDir, outName);
  const sidecarPath = absOutputPath.replace(/\.mp4$/i, '.srt');
  const inVideoDir =
    absOutputPath.startsWith(videosDir + path.sep) &&
    path.dirname(absOutputPath) === videosDir &&
    sidecarPath.startsWith(videosDir + path.sep) &&
    path.dirname(sidecarPath) === videosDir;
  if (!inVideoDir) {
    throw new InvalidStitchOutputNameError();
  }
  await assertNoSymlink(assetsDir);
  const videosInfo = await assertNoSymlink(videosDir);
  if (videosInfo) {
    const [realProjectRoot, realVideosDir] = await Promise.all([
      realpath(projectRootDir),
      realpath(videosDir),
    ]);
    if (!realVideosDir.startsWith(realProjectRoot + path.sep)) {
      throw new InvalidStitchOutputNameError('Stitch output directory escapes project root');
    }
  }
  const outputInfo = await assertNoSymlink(absOutputPath);
  const sidecarInfo = await assertNoSymlink(sidecarPath);
  return {
    outName,
    relativePath,
    absOutputPath,
    sidecarPath,
    inVideoDir,
    newVideo: outputInfo === null,
    newSidecar: sidecarInfo === null,
  };
}
