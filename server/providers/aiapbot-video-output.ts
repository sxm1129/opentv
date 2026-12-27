import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaOutput } from '../cloud-contracts.ts';
import { resolveMediaBinaries, validateMp4File } from '../media/ffmpeg.ts';
import {
  AiapbotResultHostError,
  aiapbotHeaders,
  aiapbotPortalError,
  cancelResponseBody,
  downloadResultToFile,
  httpError,
  readBoundedJson,
  readBoundedText,
  readVideoUrl,
  type AiapbotFetch,
} from './aiapbot-http.ts';
import { SAFE_DOWNLOAD_LIMITS, writeStreamToFileWithLimit } from './safe-download.ts';

async function validateVideoFile(filePath: string, signal: AbortSignal): Promise<void> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Aiapbot videos.');
  await validateMp4File(filePath, ffmpeg, signal);
}

/**
 * Stream a completed Aiapbot video result straight to a temp file and validate it
 * via FFmpeg without aggregating the entire MP4 in V8 heap memory.
 */
export async function videoOutputFromSuccess(
  request: AiapbotFetch | undefined,
  baseUrl: string,
  id: string,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<MediaOutput> {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-aiapbot-video-'));
  const file = path.join(dir, 'output.mp4');
  const dispose = () => rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  const finalize = async (sizeBytes: number): Promise<MediaOutput> => {
    await validateVideoFile(file, signal);
    return { file, mimeType: 'video/mp4', sizeBytes, dispose };
  };
  try {
    const direct = readVideoUrl(body);
    let directError: AiapbotResultHostError | undefined;
    if (direct) {
      try {
        const downloaded = await downloadResultToFile(request, direct, file, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
        return await finalize(downloaded.sizeBytes);
      } catch (error) {
        if (!(error instanceof AiapbotResultHostError) || !error.dnsBlocked) throw error;
        directError = error;
      }
    }
    const resultUrl = `${baseUrl}/video/jobs/${encodeURIComponent(id)}/result`;
    const response = await (request ?? fetch)(resultUrl, { method: 'GET', headers: aiapbotHeaders(apiKey), redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await cancelResponseBody(response);
      if (!location) throw new Error('Aiapbot result URL must be a public https address.');
      let nextUrl: string;
      try { nextUrl = new URL(location, resultUrl).href; } catch { throw new Error('Aiapbot result URL must be a public https address.'); }
      const downloaded = await downloadResultToFile(request, nextUrl, file, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
      return await finalize(downloaded.sizeBytes);
    }
    if (response.status === 402) { await cancelResponseBody(response); throw aiapbotPortalError(id); }
    if (!response.ok) {
      if (directError) { await cancelResponseBody(response); throw directError; }
      throw httpError(response.status, await readBoundedText(response, signal), apiKey, prompt, id);
    }
    if ((response.headers.get('content-type') ?? '').includes('json')) {
      const url = readVideoUrl(await readBoundedJson(response, apiKey, signal, prompt));
      if (!url) throw directError ?? new Error('Aiapbot result did not include a video URL.');
      const downloaded = await downloadResultToFile(request, url, file, apiKey, signal, prompt, SAFE_DOWNLOAD_LIMITS.video, id, env);
      return await finalize(downloaded.sizeBytes);
    }
    const declared = response.headers.get('content-length')?.trim();
    if (declared && /^\d+$/.test(declared) && Number(declared) > SAFE_DOWNLOAD_LIMITS.video) {
      await cancelResponseBody(response);
      throw new Error(`Download exceeded the ${SAFE_DOWNLOAD_LIMITS.video} byte limit.`);
    }
    const sizeBytes = await writeStreamToFileWithLimit(
      response.body,
      file,
      SAFE_DOWNLOAD_LIMITS.video,
      SAFE_DOWNLOAD_LIMITS.idleMs,
      signal,
    );
    return await finalize(sizeBytes);
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function videoFromSuccess(
  request: AiapbotFetch | undefined,
  baseUrl: string,
  id: string,
  body: unknown,
  apiKey: string,
  signal: AbortSignal,
  prompt?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Buffer> {
  const output = await videoOutputFromSuccess(request, baseUrl, id, body, apiKey, signal, prompt, env);
  if (output.buffer) return output.buffer;
  try {
    return await readFile(output.file);
  } finally {
    await output.dispose();
  }
}
