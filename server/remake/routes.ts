import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { Hono, type Context } from 'hono';
import { hostedApiPrefix, standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { loopbackPort } from '../request-guard.ts';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { LinkPreviews } from './link-preview.ts';
import type { CloudUploadLimiter } from '../cloud-contracts.ts';
import { checkSize, MAX_UPLOAD_BYTES, RemakeError } from './url-ingest.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { ProviderService } from '../providers/store.ts';
import { AdaptService } from './adapt.ts';
import { MAX_EPISODE_SEC, MAX_SHOT_SEC } from '../../shared/adapt-timing.ts';
import { ADAPT_BEAT_STAGES } from '../../shared/remake-types.ts';
import { cutToNextSchema } from './shot-continuity.ts';
import { RemakeService, type UploadedFilePayload } from './service.ts';
import { extractRequestTrackingContext, type OpenTvTracker } from '../tracking.ts';
export interface RegisterRemakeRoutesOptions {
  hosted?: boolean;
  previews?: LinkPreviews;
  store: ProjectStore;
  providers: ProviderService;
  remakeService?: RemakeService;
  adaptService?: AdaptService;
  tracker?: OpenTvTracker;
  uploadLimiter?: CloudUploadLimiter;
  getUploadScopeKey?: (request: Request) => string;
  onProjectCreated?: (projectId: string) => void | Promise<void>;
}

async function streamLocalFile(
  rangeHeader: string | undefined,
  absPath: string,
  contentType: string,
): Promise<Response> {
  const info = await stat(absPath).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new RemakeError(404, 'NOT_FOUND', 'Media not found.');
    throw error;
  });
  if (!info.isFile()) {
    return new Response(JSON.stringify({ error: 'Not a regular file' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const fileSize = info.size;

  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const [startRaw, endRaw] = rangeHeader.replace('bytes=', '').split('-');
    let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
    let end = endRaw ? Number.parseInt(endRaw, 10) : fileSize - 1;

    if (!startRaw && endRaw && !Number.isNaN(end)) {
      start = Math.max(0, fileSize - end);
      end = fileSize - 1;
    }
    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
      start >= fileSize ||
      end < start
    ) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${fileSize}` },
      });
    }
    end = Math.min(end, fileSize - 1);
    const chunkSize = end - start + 1;
    const nodeStream = createReadStream(absPath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    return new Response(webStream, {
      status: 206,
      headers: {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Content-Length': String(chunkSize),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const nodeStream = createReadStream(absPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(fileSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const text = z.string().trim().max(8000);
const label = z.string().trim().max(256);
const model = label.regex(/^[\w.:-][\w./:@-]*$/).optional();
const lookupSchema = z.object({
  fileHash: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
  sampleId: label.optional(),
  videoUrl: text.optional(),
  storyText: z.string().trim().max(15000).optional(),
  startSec: z.coerce.number().finite().nonnegative().optional(),
  endSec: z.coerce.number().finite().positive().optional(),
}).strict();
const analyzeAdaptSchema = lookupSchema.extend({
  force: z.union([z.boolean(), z.enum(['true', 'false']).transform(v => v === 'true')]).optional(),
  title: label.optional(),
  aspectRatio: z.enum(['9:16', '16:9', '1:1']).optional(),
}).strict();
const regenerateSuggestionsSchema = z.object({
  excludeTitles: z.array(label).max(20).optional(),
  preferenceHint: text.optional(),
}).strict();
const runId = z.string().regex(/^[a-zA-Z0-9_-]{4,80}$/).optional();
const reviseShotSchema = z.strictObject({
  analysisId: runId.unwrap(),
  runId: runId.unwrap(),
  index: z.number().int().positive(),
  note: z.string().trim().max(300).optional(),
});
const draftAdaptScriptSchema = z.object({
  videoModelMode: z.enum(['auto', 'fixed']).optional(),
  runId,
  videoModel: model,
  analysisId: label.min(4),
  suggestionId: label.optional(),
  useCustomOnly: z.boolean().optional(),
  customDirection: text.optional(),
  targetStyle: label.optional(),
  shotCount: z.union([z.literal('auto'), z.coerce.number().int().min(1).max(MAX_EPISODE_SEC)]).optional(),
  aspectRatio: z.enum(['9:16', '16:9', '1:1']).optional(),
}).strict();
const adaptDraftPayloadSchema = z.object({
  videoModelMode: z.enum(['auto', 'fixed']).optional(),
  runId,
  revision: z.number().int().positive().optional(),
  createdAt: label.optional(),
  updatedAt: label.optional(),
  suggestionSnapshot: z.object({
    id: label, title: text, genreTag: label, hookPitch: text, characterShifts: z.array(text),
    keptStructure: text, visualStyle: text, recommendedKind: z.enum(['short-drama', 'comic-drama']),
    recommendedVideoModel: label,
  }).strict().optional(),
  analysisId: label.min(4),
  suggestionId: label.optional(),
  genreTag: label,
  visualStyle: text,
  recommendedKind: z.enum(['short-drama', 'comic-drama']),
  recommendedVideoModel: label,
  aspectRatio: z.enum(['9:16', '16:9', '1:1']),
  adaptedTitle: label.min(1),
  logline: text,
  modelUsed: label,
  initialReviewReason: z.enum(['truncated', 'timeout', 'malformed', 'provider']).optional(),
  initialReview: z.enum(['passed', 'revised', 'invalid', 'unavailable']).optional(),
  characters: z.array(z.object({
    id: label.min(1),
    name: label.min(1),
    role: label,
    sourceCharacterName: label.optional(),
    description: text,
    visualPrompt: text,
    voiceStyle: label,
    libraryItemId: label.optional(),
    photoUrl: text.optional(),
  })).min(1).max(8),
  scenes: z.array(z.object({
    id: label.min(1),
    name: label.min(1),
    description: text,
    visualPrompt: text,
  })).min(1).max(6),
  shots: z.array(z.object({
    index: z.number().int().positive(),
    title: label.min(1),
    sceneId: label.min(1),
    characterIds: z.array(label.min(1)),
    durationSec: z.number().min(1).max(MAX_SHOT_SEC),
    stage: z.enum(ADAPT_BEAT_STAGES).optional(),
    tensionScore: z.number().min(0).max(100).optional(),
    camera: label,
    visualPrompt: text,
    motionPrompt: text,
    lines: z.array(z.object({
      speakerName: label.min(1), text: text.min(1),
      startSec: z.number().nonnegative(), endSec: z.number().positive(),
    })).max(60).optional(),
    handoff: z.enum(['continue', 'reverse', 'reset']).optional(),
    cutToNext: cutToNextSchema.optional(),
    dialogue: text,
    speakerName: label.optional(),
  })).min(1).max(MAX_EPISODE_SEC),
}).strict();
const buildAdaptWorkflowSchema = z.object({
  videoModelMode: z.enum(['auto', 'fixed']).optional(),
  runId,
  analysisId: label.min(4),
  suggestionId: label.optional(),
  customDirection: text.optional(),
  targetStyle: label.optional(),
  shotCount: z.coerce.number().int().min(1).max(MAX_EPISODE_SEC).optional(),
  aspectRatio: z.enum(['9:16', '16:9', '1:1']).optional(),
  imageModel: model,
  videoModel: model,
  audioModel: model,
  audioSyncMode: z.enum(['native', 'tts']).optional(),
  burnSubtitles: z.boolean().optional(),
  autoFilmReview: z.boolean().optional(),
  autoRetake: z.boolean().optional(),
  directVideo: z.boolean().optional(),
  draft: adaptDraftPayloadSchema.optional(),
}).strict();

function mediaType(c: Context) {
  return c.req.header('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

async function json(c: Context) {
  if (mediaType(c) !== 'application/json') {
    throw new RemakeError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json.');
  }
  return c.req.json().catch(() => { throw new RemakeError(400, 'INVALID_INPUT', 'Invalid JSON body.'); });
}

const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const MAX_MULTIPART_FIELD_BYTES = 128 * 1024;

export async function readMultipartWithLimit(
  req: Request,
  creating: boolean,
  maxFileBytes = MAX_UPLOAD_BYTES,
  overheadBytes = MULTIPART_OVERHEAD_BYTES,
): Promise<{
  fields: Record<string, string>;
  videoFile?: UploadedFilePayload;
  actorPhotoFile?: UploadedFilePayload;
}> {
  const envelopeLimit = maxFileBytes + overheadBytes;
  const declaredRaw = req.headers.get('content-length')?.trim();
  if (declaredRaw && /^\d+$/.test(declaredRaw) && Number(declaredRaw) > envelopeLimit) {
    throw new RemakeError(413, 'MEDIA_TOO_LARGE', 'The media limit is 500 MB.');
  }
  if (!req.body) {
    throw new RemakeError(400, 'INVALID_INPUT', 'Invalid multipart body.');
  }
  if (req.signal.aborted) {
    throw new RemakeError(400, 'INVALID_INPUT', 'Invalid multipart body.');
  }
  const fields: Record<string, string> = Object.create(null);
  let videoFile: UploadedFilePayload | undefined;
  let actorPhotoFile: UploadedFilePayload | undefined;
  let hasVideo = false;
  let hasActor = false;
  let totalFileBytes = 0;
  let rawBytes = 0;
  let parseError: RemakeError | undefined;
  let parserClosed = false;
  let tempDir: string | undefined;
  let tempDirPromise: Promise<string> | undefined;
  let fileSeq = 0;
  const writes: Promise<void>[] = [];
  const invalidBody = () => new RemakeError(400, 'INVALID_INPUT', 'Invalid multipart body.');
  const tooLarge = () => new RemakeError(413, 'MEDIA_TOO_LARGE', 'The media limit is 500 MB.');
  const setError = (err: RemakeError) => {
    parseError ??= err;
  };
  const ensureTempDir = () => {
    tempDirPromise ??= mkdtemp(path.join(tmpdir(), 'opentv-remake-upload-')).then(dir => {
      tempDir = dir;
      return dir;
    });
    return tempDirPromise;
  };
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { 'content-type': req.headers.get('content-type') ?? '' },
      defParamCharset: 'utf8',
      limits: {
        fieldSize: MAX_MULTIPART_FIELD_BYTES,
        fields: 64,
        files: 4,
        parts: 68,
        fileSize: maxFileBytes,
      },
    });
  } catch {
    throw invalidBody();
  }
  const done = new Promise<void>((resolve, reject) => {
    const fail = (err: RemakeError) => {
      setError(err);
      if (!parserClosed) parser.destroy();
      reject(parseError);
    };
    parser.on('field', (key, value, info) => {
      if (info.nameTruncated || info.valueTruncated) {
        fail(invalidBody());
        return;
      }
      fields[key] = value;
    });
    parser.on('file', (key, stream, info) => {
      // Always attach an error listener before destroy() can emit on this stream.
      stream.on('error', () => fail(invalidBody()));
      const isVideo = creating && (key === 'video' || key === 'file') && !hasVideo;
      const isActor = !isVideo && (key === 'actorPhoto' || (!creating && key === 'file')) && !hasActor;
      if (!isVideo && !isActor) {
        stream.resume();
        fail(new RemakeError(400, 'INVALID_UPLOAD', 'Unexpected upload field.'));
        return;
      }
      if (isVideo) hasVideo = true;
      else hasActor = true;
      const filename = info.filename || '';
      const slot = ++fileSeq;
      stream.on('limit', () => fail(tooLarge()));
      let fileBytes = 0;
      const writePromise = (async () => {
        const dir = await ensureTempDir();
        if (parseError) {
          stream.resume();
          return;
        }
        const filePath = path.join(dir, `part-${slot}.bin`);
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, cb) {
            if (parseError) {
              cb(parseError);
              return;
            }
            fileBytes += chunk.length;
            totalFileBytes += chunk.length;
            if (totalFileBytes > maxFileBytes) {
              const err = tooLarge();
              fail(err);
              cb(err);
              return;
            }
            cb(null, chunk);
          },
        });
        await pipeline(stream, counter, createWriteStream(filePath, { flags: 'wx', mode: 0o600 }), { signal: req.signal });
        if (parseError) return;
        if (stream.truncated) {
          fail(tooLarge());
          return;
        }
        const buffer = fileBytes === 0 ? Buffer.alloc(0) : await readFile(filePath);
        const payload: UploadedFilePayload = { filename, buffer };
        if (isVideo) videoFile = payload;
        else actorPhotoFile = payload;
      })().catch((err) => {
        if (!parseError) fail(err instanceof RemakeError ? err : invalidBody());
      });
      writes.push(writePromise);
    });
    parser.on('filesLimit', () => fail(new RemakeError(400, 'INVALID_UPLOAD', 'Unexpected upload field.')));
    parser.on('fieldsLimit', () => fail(invalidBody()));
    parser.on('partsLimit', () => fail(invalidBody()));
    parser.on('error', () => fail(invalidBody()));
    parser.on('close', () => {
      parserClosed = true;
      if (parseError) reject(parseError);
      else resolve();
    });
  });
  // fail-open: surfaced via await done once reader unwinds.
  void done.catch(() => undefined);

  const reader = req.body.getReader();
  const cancelReader = async () => {
    // fail-open: cancellation is best-effort after an overflow or parse error.
    await reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    setError(invalidBody());
    if (!parserClosed) parser.destroy();
  };
  req.signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (parseError) {
        await cancelReader();
        throw parseError;
      }
      const { done: eof, value } = await reader.read();
      if (eof) {
        if (!parserClosed) parser.end();
        break;
      }
      if (!value || value.byteLength === 0) continue;
      rawBytes += value.byteLength;
      if (rawBytes > envelopeLimit) {
        setError(tooLarge());
        if (!parserClosed) parser.destroy();
        await cancelReader();
        throw parseError!;
      }
      if (parserClosed) {
        await cancelReader();
        break;
      }
      const writable = parser.write(value);
      if (parseError) {
        await cancelReader();
        throw parseError;
      }
      if (!writable && !parserClosed) {
        await new Promise<void>(resolve => {
          const onDone = () => {
            parser.removeListener('drain', onDone);
            parser.removeListener('close', onDone);
            resolve();
          };
          parser.once('drain', onDone);
          parser.once('close', onDone);
        });
      }
    }
    await done;
    await Promise.all(writes);
    if (parseError) throw parseError;
    return { fields, videoFile, actorPhotoFile };
  } catch (error) {
    if (!parserClosed) parser.destroy();
    await cancelReader();
    if (parseError) throw parseError;
    if (error instanceof RemakeError) throw error;
    throw invalidBody();
  } finally {
    req.signal.removeEventListener('abort', onAbort);
    // fail-open: wait for pending stream writes to settle before deleting temp files.
    await Promise.allSettled(writes);
    const createdDir = tempDir ?? await tempDirPromise?.catch(() => undefined); // fail-open: temp dir creation failed so no created directory exists to remove
    if (createdDir) {
      // fail-open: best-effort cleanup of temp upload directory.
      await rm(createdDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }
}

async function input(c: Context, creating: boolean): Promise<{
  fields: unknown;
  videoFile?: UploadedFilePayload;
  actorPhotoFile?: UploadedFilePayload;
}> {
  if (mediaType(c) !== 'multipart/form-data') return { fields: await json(c) };
  const parsed = await readMultipartWithLimit(c.req.raw, creating);
  if (parsed.videoFile) checkSize(parsed.videoFile.buffer.length);
  if (parsed.actorPhotoFile) checkSize(parsed.actorPhotoFile.buffer.length);
  return parsed;
}

async function withMultipartUploadLimit<T>(
  c: Context,
  opts: RegisterRemakeRoutesOptions,
  fn: () => Promise<T>,
): Promise<T | Response> {
  if (!opts.uploadLimiter || mediaType(c) !== 'multipart/form-data') return fn();
  let release: (() => void) | undefined;
  try {
    release = await opts.uploadLimiter.acquire(opts.getUploadScopeKey?.(c.req.raw) ?? 'global', MAX_UPLOAD_BYTES, c.req.raw.signal);
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: number }).status : undefined;
    if (status === 429) return c.json({ error: error instanceof Error ? error.message : 'Too many concurrent uploads', code: 'upload_capacity_reached' }, 429, { 'Retry-After': '2' });
    throw error;
  }
  try { return await fn(); } finally { release(); }
}

export function registerRemakeRoutes(app: Hono, opts: RegisterRemakeRoutesOptions): RemakeService {
  const service = opts.remakeService ?? new RemakeService(opts.store, opts.providers, opts.tracker);
  const adaptService = opts.adaptService ?? new AdaptService(opts.store, opts.providers, service, { tracker: opts.tracker });
  const api = new Hono();
  api.onError((error, c) => {
    if (error instanceof RemakeError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return c.json({ error: 'Invalid request fields or JSON.', code: 'INVALID_INPUT' }, 400);
    }
    return c.json({ error: 'Could not complete the remake operation.', code: 'REMAKE_FAILED' }, 500);
  });
  // Reject untrusted writes before buffering even a chunked upload.
  api.use('*', async (c, next) => {
    if (opts.hosted || !['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.req.method)) return next();
    if (!loopbackPort(c.req.header('host') ?? '')) {
      return c.json({ error: 'Expected a loopback host.', code: 'FORBIDDEN_HOST' }, 403);
    }
    const origin = c.req.header('origin');
    if (c.req.header('sec-fetch-site')?.toLowerCase() === 'cross-site' ||
        (origin !== undefined && !loopbackPort(/^https?:\/\/(.+)$/i.exec(origin)?.[1] ?? ''))) {
      return c.json({ error: 'Expected a local origin.', code: 'FORBIDDEN_ORIGIN' }, 403);
    }
    return next();
  });
  const nonMultipartBodyLimit = bodyLimit({
    maxSize: MAX_UPLOAD_BYTES,
    onError: c => c.json({ error: 'The upload limit is 500 MB.', code: 'MEDIA_TOO_LARGE' }, 413),
  });
  api.use('*', (c, next) =>
    mediaType(c) === 'multipart/form-data' ? next() : nonMultipartBodyLimit(c, next),
  );
  api.get('/capabilities', async c => c.json({ capabilities: await service.capabilities() }));
  api.get('/samples', c => c.json({ samples: service.listSamples() }));
  api.get('/sample-media/:sampleId/:kind', async c => {
    const kind = z.enum(['cover', 'video']).parse(c.req.param('kind'));
    const { absPath, mimeType } = service.resolveSampleMediaPath(c.req.param('sampleId'), kind);
    return streamLocalFile(c.req.header('range'), absPath, mimeType);
  });
  api.get('/library', async c => {
    const items = await service.listLibrary(c.req.query('kind'), c.req.query('q'));
    return c.json({ items, total: items.length });
  });
  api.get('/library/:itemId/image', async c =>
    streamLocalFile(c.req.header('range'), await service.libraryImage(c.req.param('itemId')), 'image/png'));
  api.post('/cast/generate', async c => {
    const body = z.object({
      description: text.min(1), name: label.optional(), styleHint: text.optional(),
      aspectRatio: z.enum(['9:16', '16:9', '1:1', '3:4', '4:3']).optional(),
      imageModel: model,
    }).strict().parse(await json(c));
    return c.json(await service.generateCast(body, extractRequestTrackingContext(c.req.raw)), 201);
  });
  api.get('/adapt/sessions', async c => {
    const sessions = await adaptService.listSessions();
    return c.json({ sessions });
  });
  // A hosted process has no per-user preview store. Never share receipts or slots.
  const previews = opts.hosted ? undefined : opts.previews ?? new LinkPreviews();
  api.post('/adapt/link-preview', async c => {
    if (!previews) return c.json({ code: 'PREVIEW_UNAVAILABLE' }, 403);
    const { videoUrl } = z.object({ videoUrl: text.min(1) }).strict().parse(await json(c));
    return c.json(await previews.prepare(videoUrl, c.req.raw.signal));
  });
  api.delete('/adapt/link-preview/:id', async c => {
    if (!previews) return c.json({ code: 'PREVIEW_UNAVAILABLE' }, 403);
    await previews.release(z.string().uuid().parse(c.req.param('id')));
    return c.body(null, 204);
  });
  api.post('/adapt/lookup', async c => {
    return c.json(await adaptService.lookupReuse(lookupSchema.parse(await json(c))));
  });
  api.post('/adapt/analyze', async c => withMultipartUploadLimit(c, opts, async () => {
    const { fields, videoFile } = await input(c, true);
    const { previewId, ...parsed } = analyzeAdaptSchema.extend({ previewId: z.string().uuid().optional() }).parse(fields);
    if (previewId && !parsed.videoUrl) throw new RemakeError(400, 'INVALID_INPUT', 'Missing preview URL.');
    const analyze = (file?: string) => adaptService.analyzeReference({ ...parsed, videoFile }, file);
    if (previewId && !previews) return c.json({ code: 'PREVIEW_UNAVAILABLE' }, 403);
    const result = previewId && previews ? await previews.consume(previewId, parsed.videoUrl!, analyze) : await analyze();
    return c.json(result, result.reused ? 200 : 201);
  }));
  api.get('/adapt/:analysisId', async c => {
    return c.json(await adaptService.getSession(c.req.param('analysisId'), c.req.query('runId')));
  });
  api.post('/adapt/:analysisId/runs/:runId/duplicate', async c => {
    const draft = await adaptService.duplicateRun(c.req.param('analysisId'), c.req.param('runId'));
    return c.json({ draft }, 201);
  });
  api.patch('/adapt/:analysisId/draft', async c => {
    const body = adaptDraftPayloadSchema.parse(await json(c));
    const draft = await adaptService.saveDraft(c.req.param('analysisId'), body);
    return c.json({ draft });
  });
  api.get('/adapt/:analysisId/media/:filename', async c => {
    const { absPath, contentType } = await adaptService.resolveMediaFile(
      c.req.param('analysisId'),
      c.req.param('filename'),
    );
    return streamLocalFile(c.req.header('range'), absPath, contentType);
  });
  api.post('/adapt/:analysisId/regenerate-suggestions', async c => {
    const body = regenerateSuggestionsSchema.parse(await json(c));
    const result = await adaptService.regenerateSuggestions(c.req.param('analysisId'), body);
    return c.json(result, 200);
  });
  api.post('/adapt/revise-shot', async c => {
    const body = reviseShotSchema.parse(await json(c));
    return c.json(await adaptService.reviseShot(body));
  });
  api.post('/adapt/replan', async c => {
    const body = z.object({
      analysisId: label.min(4), runId: runId.unwrap(), videoModel: label.min(1), draft: adaptDraftPayloadSchema,
    }).strict().parse(await json(c));
    return c.json({ draft: await adaptService.replan(body) }, 201);
  });
  api.post('/adapt/draft-script', async c => {
    const body = draftAdaptScriptSchema.parse(await json(c));
    const draft = await adaptService.draftScript(body);
    return c.json({ draft }, 201);
  });
  api.post('/adapt/:analysisId/upload-cast', async c => withMultipartUploadLimit(c, opts, async () => {
    const { actorPhotoFile } = await input(c, false);
    if (!actorPhotoFile) throw new RemakeError(400, 'INVALID_UPLOAD', '请上传一张角色图片。');
    const result = await adaptService.uploadCastImage(c.req.param('analysisId'), actorPhotoFile);
    return c.json(result, 201);
  }));
  api.post('/adapt/build-workflow', async c => {
    const body = buildAdaptWorkflowSchema.parse(await json(c));
    const workflow = await adaptService.buildWorkflow(body, {
      caller: 'ui',
      ctx: extractRequestTrackingContext(c.req.raw),
    });
    await Promise.resolve(opts.onProjectCreated?.(workflow.projectId)).catch(() => {}); // fail-open: post-create project hook failure must not fail created workflow response
    return c.json({ workflow }, 201);
  });
  app.route(`${standaloneApiPrefix}/remake`, api);
  app.route(`${hostedApiPrefix}/remake`, api);
  return service;
}
