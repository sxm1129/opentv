import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand as execFileAsync } from '../child-processes.ts';

export class TranscodedVideoTooLargeError extends Error {
  constructor(message = 'Transcoded MP4 exceeds allowed size limit.') {
    super(message);
    this.name = 'TranscodedVideoTooLargeError';
  }
}

export interface VideoTranscodeDeps {
  resolveMediaBinaries: () => Promise<{ ffmpeg?: string; ffprobe?: string }>;
  probeMedia: (filePath: string, signal?: AbortSignal) => Promise<{ width: number; height: number }>;
  videoEncoderArgs: (ffmpeg: string, width: number, height: number, fps: number) => Promise<string[]>;
}

export async function validateMp4File(filePath: string, ffmpeg: string, signal: AbortSignal): Promise<void> {
  try {
    await execFileAsync(ffmpeg, [
      '-v', 'error', '-xerror', '-abort_on', 'empty_output', '-f', 'mov', '-i', filePath, '-map', '0:v:0', '-f', 'null', '-',
    ], { signal, timeout: 60_000 });
  } catch (cause) {
    signal.throwIfAborted();
    throw new Error('Downloaded an invalid video. FFmpeg could not decode the MP4.', { cause });
  }
}

export async function validateMp4Buffer(buffer: Buffer, ffmpeg: string, signal: AbortSignal): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-probe-'));
  try {
    const file = path.join(dir, 'output.mp4');
    await writeFile(file, buffer);
    await validateMp4File(file, ffmpeg, signal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function transcodeVideoFileWithDeps(
  deps: VideoTranscodeDeps,
  inPath: string,
  signal?: AbortSignal,
  opts: { maxOutputBytes?: number } = {},
): Promise<{ file: string; sizeBytes: number; dispose: () => Promise<void> } | null> {
  let tmpDir: string | undefined;
  let kept = false;
  try {
    const { ffmpeg } = await deps.resolveMediaBinaries();
    if (!ffmpeg) throw new Error('FFmpeg unavailable');
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-transcode-'));
    const outPath = path.join(tmpDir, 'output.mp4');
    // fail-open: optional metadata hint falls back to 1280x720 when ffprobe is unavailable.
    const source = await deps.probeMedia(inPath, signal).catch(() => null);
    signal?.throwIfAborted();
    const width = Math.max(1280, source?.width || 0);
    const height = source?.width && source.height ? Math.ceil(width * source.height / source.width) : 720;
    const encoder = await deps.videoEncoderArgs(ffmpeg, width, height, 24);
    await execFileAsync(
      ffmpeg,
      [
        '-y', '-abort_on', 'empty_output', '-i', inPath,
        '-vf',
        "scale='if(lt(iw,1280),1280,trunc(iw/2)*2)':'if(lt(iw,1280),trunc(ih*1280/iw/2)*2,trunc(ih/2)*2)':flags=lanczos,setsar=1,fps=24,format=yuv420p",
        ...encoder,
        '-movflags', '+faststart', '-an', outPath,
      ],
      { signal, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const info = await stat(outPath);
    if (!info.size) throw new Error('Empty MP4');
    if (opts.maxOutputBytes !== undefined && info.size > opts.maxOutputBytes) {
      throw new TranscodedVideoTooLargeError();
    }
    const dir = tmpDir;
    kept = true;
    return {
      file: outPath,
      sizeBytes: info.size,
      dispose: () => rm(dir, { recursive: true, force: true }).catch(() => undefined),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TranscodedVideoTooLargeError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    console.warn(`MP4 conversion failed (code ${code}). Keeping the original upload.`);
    return null;
  } finally {
    if (tmpDir && !kept) {
      // fail-open: best-effort cleanup of failed transcode scratch directory.
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function transcodeVideoBufferWithDeps(
  deps: VideoTranscodeDeps,
  inputBuffer: Buffer,
  inputExt = '.webm',
  signal?: AbortSignal,
): Promise<Buffer | null> {
  let tmpDir: string | undefined;
  let transcoded: { file: string; dispose: () => Promise<void> } | null = null;
  try {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-transcode-in-'));
    const safeExt = inputExt.startsWith('.') ? inputExt : `.${inputExt}`;
    const inPath = path.join(tmpDir, `input${safeExt}`);
    await writeFile(inPath, inputBuffer);
    transcoded = await transcodeVideoFileWithDeps(deps, inPath, signal);
    if (!transcoded) return null;
    const output = await readFile(transcoded.file);
    return output.length ? output : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    if (transcoded) await transcoded.dispose();
    if (tmpDir) {
      // fail-open: best-effort cleanup of input scratch directory.
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
