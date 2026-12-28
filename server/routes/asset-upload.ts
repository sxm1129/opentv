import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Hono } from 'hono';
import type { AssetCategory, AssetKind, AssetRole } from '../../shared/types.ts';
import type { CloudUploadLimiter } from '../cloud-contracts.ts';
import { emitEvent } from '../events.ts';
import { ffmpegMedia, TranscodedVideoTooLargeError } from '../media/ffmpeg.ts';
import { ArchiveTooLarge } from '../projects/archive-errors.ts';
import { EmptyUploadError, MissingUploadFileError, receiveUploadStream, UploadTooLargeError, type UploadFileMeta } from '../projects/archive-upload.ts';
import { inferAssetKindFromFilename, type ProjectStore } from '../projects/store.ts';
import { decodeBoundedBase64 } from '../providers/safe-download.ts';
import { mediaType } from '../request-guard.ts';
import type { HttpJobs } from '../workflows/http-jobs.ts';

export const MAX_ASSET_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_ASSET_UPLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_JSON_UPLOAD_BYTES = 25 * 1024 * 1024;

const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv|avi)$/i;

export function isVideoUploadMeta(info: UploadFileMeta): boolean {
  const mime = (info.mimeType ?? '').toLowerCase();
  return mime.startsWith('video/') || VIDEO_EXT_RE.test(info.filename);
}

export function maxAssetUploadBytesFor(info: UploadFileMeta): { limit: number; isVideo: boolean } {
  const isVideo = isVideoUploadMeta(info);
  return {
    limit: isVideo ? MAX_VIDEO_ASSET_UPLOAD_BYTES : MAX_ASSET_UPLOAD_BYTES,
    isVideo,
  };
}

async function hasVideoContainerMagic(filePath: string): Promise<boolean> {
  const handle = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead < 12) return false;
    // MP4 / MOV / M4V (ftyp / moov / wide / mdat / free)
    const box = header.toString('latin1', 4, 8);
    if (box === 'ftyp' || box === 'moov' || box === 'wide' || box === 'mdat' || box === 'free') return true;
    // WebM / MKV EBML header
    if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return true;
    // AVI RIFF....AVI
    if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'AVI ') return true;
    return false;
  } finally {
    await handle.close();
  }
}

async function readBoundedJsonBody(request: Request, maxBytes: number, incoming?: Readable): Promise<string> {
  const declaredRaw = request.headers.get('content-length')?.trim();
  const declared = declaredRaw && /^\d+$/.test(declaredRaw) ? Number(declaredRaw) : undefined;
  if (declared !== undefined && declared > maxBytes) {
    throw new UploadTooLargeError(maxBytes, false, `Uploaded file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB JSON limit`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const consume = async (chunk: Uint8Array) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new UploadTooLargeError(maxBytes, false, `Uploaded file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB JSON limit`);
    }
    chunks.push(Buffer.from(chunk));
  };
  if (incoming?.iterator) {
    for await (const raw of incoming.iterator({ destroyOnReturn: false })) {
      await consume(typeof raw === 'string' ? Buffer.from(raw) : raw);
    }
  } else if (request.body) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) await consume(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export interface AssetUploadRouteDeps {
  store: ProjectStore;
  jobs: HttpJobs;
  uploadLimiter?: CloudUploadLimiter;
  getUploadScopeKey?: (request: Request, projectId: string) => string;
}

export function registerAssetUploadRoutes(api: Hono, deps: AssetUploadRouteDeps): void {
  const { store, jobs, uploadLimiter, getUploadScopeKey } = deps;

  api.post('/projects/:id/assets', async (c) => {
    const projectId = c.req.param('id');
    const incoming = (c.env as { incoming?: Readable } | undefined)?.incoming;
    const reqMediaType = mediaType(c.req.raw);
    const scopeKey = getUploadScopeKey?.(c.req.raw, projectId) ?? projectId;

    let releaseLimit: (() => void) | undefined;
    if (uploadLimiter) {
      try {
        releaseLimit = await uploadLimiter.acquire(scopeKey, MAX_VIDEO_ASSET_UPLOAD_BYTES, c.req.raw.signal);
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: number }).status : undefined;
        if (status === 429) {
          return c.json({ error: error instanceof Error ? error.message : 'Too many concurrent uploads', code: 'upload_capacity_reached' }, 429, { 'Retry-After': '2' });
        }
        throw error;
      }
    }

    const cleanups: Array<() => Promise<void>> = [];
    let transferredToJob = false;
    const disposeAll = async () => {
      while (cleanups.length) {
        const fn = cleanups.pop()!;
        // fail-open: run every cleanup even if one temp directory removal fails.
        await fn().catch(() => undefined);
      }
      if (releaseLimit) {
        const done = releaseLimit;
        releaseLimit = undefined;
        done();
      }
    };

    try {
      let filePath = '';
      let sizeBytes = 0;
      let filename = `upload-${Date.now()}.bin`;
      let kind: AssetKind | undefined;
      let category: AssetCategory | undefined;
      let role: AssetRole | undefined;
      let mimeType: string | undefined;
      let canvasId: string | undefined;
      let nodeId: string | undefined;
      let transcodeRequested = false;
      let transcodeFailed = false;

      if (reqMediaType === 'application/json') {
        const rawText = await readBoundedJsonBody(c.req.raw, MAX_JSON_UPLOAD_BYTES, incoming);
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return c.json({ error: 'Invalid JSON upload body' }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return c.json({ error: 'Invalid JSON upload body' }, 400);
        }
        if (typeof body.filename === 'string' && body.filename) filename = body.filename;
        else if (typeof body.name === 'string' && body.name) filename = body.name;
        const b64Raw = typeof body.dataBase64 === 'string' ? body.dataBase64
          : typeof body.contentBase64 === 'string' ? body.contentBase64
            : typeof body.base64 === 'string' ? body.base64 : '';
        if (!b64Raw) return c.json({ error: 'Missing dataBase64 in JSON upload' }, 400);
        const comma = /^data:/i.test(b64Raw) ? b64Raw.indexOf(',') : -1;
        const dataHeader = comma > 5 ? /^data:([^;,]+)(?:;[^;,]+)*;base64$/i.exec(b64Raw.slice(0, comma)) : null;
        if (/^data:/i.test(b64Raw) && !dataHeader) {
          return c.json({ error: 'Invalid data URI in JSON upload' }, 400);
        }
        const rawMime = typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : undefined;
        mimeType = dataHeader ? (rawMime ?? dataHeader[1]) : rawMime;
        const payload = dataHeader ? b64Raw.slice(comma + 1) : b64Raw;
        if (/[^A-Za-z0-9+/=\s]/.test(payload)) {
          return c.json({ error: 'Invalid base64 payload in JSON upload' }, 400);
        }
        const decoded = decodeBoundedBase64(payload, MAX_JSON_UPLOAD_BYTES);
        if (!decoded.length) return c.json({ error: 'Uploaded file cannot be empty' }, 400);
        const dir = await mkdtemp(path.join(tmpdir(), 'opentv-upload-json-'));
        filePath = path.join(dir, 'payload.bin');
        cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
        await writeFile(filePath, decoded, { mode: 0o600 });
        sizeBytes = decoded.length;
        kind = typeof body.kind === 'string' ? body.kind as AssetKind : undefined;
        category = typeof body.category === 'string' ? body.category as AssetCategory : undefined;
        role = typeof body.role === 'string' ? body.role as AssetRole : undefined;
        canvasId = typeof body.canvasId === 'string' ? body.canvasId : undefined;
        nodeId = typeof body.nodeId === 'string' ? body.nodeId : undefined;
      } else {
        const received = await receiveUploadStream(
          c.req.raw,
          {
            maxBytes: MAX_ASSET_UPLOAD_BYTES,
            maxEnvelopeBytes: MAX_VIDEO_ASSET_UPLOAD_BYTES,
            maxFileBytes: maxAssetUploadBytesFor,
            tempPrefix: 'opentv-asset-upload-',
            defaultFilename: filename,
            allowedFields: ['category', 'role', 'kind', 'canvasId', 'nodeId', 'transcodeToMp4'],
          },
          incoming,
        );
        cleanups.push(received.dispose);
        filePath = received.file;
        sizeBytes = received.sizeBytes;
        filename = received.filename;
        mimeType = received.mimeType;
        if (received.fields.category) category = received.fields.category as AssetCategory;
        if (received.fields.role) role = received.fields.role as AssetRole;
        if (received.fields.kind) kind = received.fields.kind as AssetKind;
        if (received.fields.canvasId) canvasId = received.fields.canvasId;
        if (received.fields.nodeId) nodeId = received.fields.nodeId;
        transcodeRequested = received.fields.transcodeToMp4 === '1' || received.fields.transcodeToMp4 === 'true';
      }

      if (sizeBytes <= 0) {
        return c.json({ error: 'Uploaded file cannot be empty' }, 400);
      }
      if (sizeBytes > MAX_ASSET_UPLOAD_BYTES && !(await hasVideoContainerMagic(filePath))) {
        return c.json({ error: 'Uploaded file exceeds 50 MB limit' }, 413);
      }

      transferredToJob = true;
      return await jobs.run(
        c,
        {
          kind: 'asset-upload', projectId, canvasId, nodeId, message: 'Saving asset',
          requestPayload: { filename, sizeBytes, mimeType: mimeType ?? '', kind: kind ?? '', category: category ?? '', role: role ?? '', transcodeRequested },
          dispose: disposeAll,
        },
        async ({ signal }) => {
          let activeFile = filePath;
          if (transcodeRequested) {
            const extension = /\.(webm|mp4|mov)$/i.exec(filename)?.[0].toLowerCase();
            if (extension || mimeType?.startsWith('video/')) {
              const transcoded = await ffmpegMedia.transcodeVideoFileToMp4(activeFile, signal, {
                maxOutputBytes: MAX_VIDEO_ASSET_UPLOAD_BYTES,
              }).catch((err) => {
                if (err instanceof TranscodedVideoTooLargeError) {
                  throw new UploadTooLargeError(MAX_VIDEO_ASSET_UPLOAD_BYTES, true);
                }
                throw err;
              });
              if (transcoded) {
                cleanups.push(transcoded.dispose);
                activeFile = transcoded.file;
                filename = filename.replace(/\.(webm|mov)$/i, '.mp4');
                if (!filename.toLowerCase().endsWith('.mp4')) filename = `${filename}.mp4`;
                mimeType = 'video/mp4';
                kind = 'video';
              } else {
                transcodeFailed = true;
              }
            }
          }

          let asset = await store.importAssetFile(projectId, activeFile, {
            signal,
            filename,
            kind: kind ?? inferAssetKindFromFilename(filename),
            category,
            role,
            mimeType,
            canvasId,
            nodeId,
            source: 'uploaded',
          });

          const isSvg = filename.toLowerCase().endsWith('.svg') || mimeType?.toLowerCase().includes('svg');
          if ((asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'image') && !isSvg) {
            try {
              const absPath = await store.resolveAssetAbsolutePath(projectId, asset.relativePath);
              const probe = await ffmpegMedia.probeMedia(absPath, signal);
              if (probe.width > 0 || probe.height > 0 || probe.durationSec > 0) {
                asset = await store.registerExistingAsset(projectId, asset.relativePath, {
                  ...asset,
                  width: probe.width || asset.width,
                  height: probe.height || asset.height,
                  durationSec: probe.durationSec || asset.durationSec,
                });
              }
            } catch {
              // fail-open: optional media probe must never fail upload if ffprobe is unavailable.
            }
          }

          emitEvent({
            type: 'assets:updated',
            projectId,
            canvasId,
            payload: { asset },
          });

          return transcodeFailed ? { asset, transcodeFailed } : { asset };
        },
        201,
      );
    } catch (error) {
      if (error instanceof UploadTooLargeError) {
        return c.json({ error: error.message }, 413);
      }
      if (error instanceof ArchiveTooLarge) {
        return c.json({ error: error.message }, 413);
      }
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'MEDIA_TOO_LARGE') {
        return c.json({ error: 'Uploaded file exceeds 25 MB JSON limit' }, 413);
      }
      if (error instanceof EmptyUploadError) {
        return c.json({ error: error.message }, 400);
      }
      if (error instanceof MissingUploadFileError) {
        return c.json({ error: 'Missing file in multipart form data' }, 400);
      }
      throw error;
    } finally {
      if (!transferredToJob) await disposeAll();
    }
  });
}
