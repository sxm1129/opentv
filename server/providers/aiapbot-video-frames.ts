import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand as execFileAsync } from '../child-processes.ts';
import { resolveMediaBinaries } from '../media/ffmpeg.ts';
import { probeImageBufferDimensions, probeImageFileDimensions } from '../media/image-dimensions.ts';

/** H3 image-to-video accepted a 720x1280 first frame and rejected a 3072x5472 frame with HTTP 502. */
export const AIAPBOT_VIDEO_FRAME_MAX_SIDE = 1280;

function dataUrlBytes(input: string): Buffer | undefined {
  const comma = input.indexOf(',');
  if (comma < 0 || !/^data:/i.test(input.trim())) return undefined;
  try {
    return Buffer.from(input.slice(comma + 1).trim(), 'base64');
  } catch {
    // fail-open: an unreadable data URL is left for the later media encoder to reject.
    return undefined;
  }
}

async function sourceBytes(input: string | Buffer): Promise<{ bytes?: Buffer; filePath?: string }> {
  if (Buffer.isBuffer(input)) return { bytes: input };
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return {};
  if (/^data:/i.test(trimmed)) return { bytes: dataUrlBytes(trimmed) };
  return { filePath: trimmed };
}

export async function fitAiapbotVideoFrame(
  input: string | Buffer,
): Promise<{ media: string | Buffer; mimeType?: string }> {
  const source = await sourceBytes(input);
  const dimensions = source.bytes
    ? probeImageBufferDimensions(source.bytes)
    : source.filePath
      ? await probeImageFileDimensions(source.filePath)
      : undefined;
  if (!dimensions || Math.max(dimensions.width, dimensions.height) <= AIAPBOT_VIDEO_FRAME_MAX_SIDE) {
    return { media: input };
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) return { media: input };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-frame-'));
  const inputPath = path.join(dir, 'in.jpg');
  const outputPath = path.join(dir, 'out.jpg');
  try {
    if (source.bytes) await writeFile(inputPath, source.bytes);
    await execFileAsync(ffmpeg, [
      '-v', 'error', '-nostdin', '-y', '-threads', '1', '-filter_threads', '1',
      '-protocol_whitelist', 'file',
      '-i', source.filePath ?? inputPath,
      '-frames:v', '1',
      '-vf', `scale='min(${AIAPBOT_VIDEO_FRAME_MAX_SIDE},iw)':'min(${AIAPBOT_VIDEO_FRAME_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
      '-q:v', '3', '-update', '1', outputPath,
    ], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
    return { media: await readFile(outputPath), mimeType: 'image/jpeg' };
  } catch {
    // fail-open: keep the original frame if local downscale cannot run.
    return { media: input };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
