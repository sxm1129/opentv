import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { mediaType } from '../request-guard.ts';
import { ArchiveTooLarge } from './archive-errors.ts';

export { ArchiveTooLarge };

export class EmptyUploadError extends Error {
  constructor() {
    super('Uploaded file cannot be empty');
    this.name = 'EmptyUploadError';
  }
}

export class MissingUploadFileError extends Error {
  constructor(fileField: string) {
    super(`Missing file field "${fileField}"`);
    this.name = 'MissingUploadFileError';
  }
}

export class UploadTooLargeError extends ArchiveTooLarge {
  readonly limitBytes: number;
  readonly isVideo: boolean;
  constructor(limitBytes: number, isVideo = false, message?: string) {
    super();
    this.limitBytes = limitBytes;
    this.isVideo = isVideo;
    const mb = Math.round(limitBytes / (1024 * 1024));
    this.message = message ?? (isVideo ? `Uploaded video exceeds ${mb} MB limit` : `Uploaded file exceeds ${mb} MB limit`);
  }
}

function limitBytes(limit: number, makeError: () => Error = () => new ArchiveTooLarge()) {
  let remaining = limit;
  return new Transform({
    transform(chunk, _, done) {
      remaining -= chunk.length;
      done(remaining < 0 ? makeError() : null, chunk);
    },
  });
}

export interface UploadFileMeta {
  filename: string;
  mimeType?: string;
}

export interface ReceiveUploadStreamOptions {
  maxBytes: number;
  maxEnvelopeBytes?: number;
  maxFileBytes?: (info: UploadFileMeta) => { limit: number; isVideo?: boolean };
  multipartOverheadBytes?: number;
  tempPrefix?: string;
  fileField?: string;
  defaultFilename?: string;
  allowedFields?: readonly string[];
  maxFieldSize?: number;
  maxParts?: number;
  /** When true, return empty uploads with sizeBytes === 0 instead of throwing. */
  allowEmpty?: boolean;
}

export interface ReceivedUploadStream {
  file: string;
  sizeBytes: number;
  filename: string;
  mimeType?: string;
  fields: Record<string, string>;
  dispose: () => Promise<void>;
}

/**
 * Stream a multipart or raw binary upload directly to a bounded temp file.
 * Reads Node's native `incoming.iterator({ destroyOnReturn: false })` to preserve
 * backpressure and let rejected 413 uploads drain without resetting keep-alive sockets.
 */
export async function receiveUploadStream(
  request: Request,
  options: ReceiveUploadStreamOptions,
  incoming?: Readable,
): Promise<ReceivedUploadStream> {
  const type = request.headers.get('content-type') ?? '';
  const multipart = mediaType(request) === 'multipart/form-data';
  const overhead = options.multipartOverheadBytes ?? (multipart ? 1024 * 1024 : 0);
  const defaultFilename = options.defaultFilename ?? `upload-${Date.now()}.bin`;
  const fileField = options.fileField ?? 'file';
  const resolveRawLimit = (info: UploadFileMeta) => options.maxFileBytes?.(info) ?? { limit: options.maxBytes };
  const url = new URL(request.url);
  const rawFilename = url.searchParams.get('filename') || url.searchParams.get('name') || defaultFilename;
  const rawMime = type.split(';')[0]?.trim().toLowerCase() || undefined;
  const envelopeLimit = multipart
    ? (options.maxEnvelopeBytes ?? options.maxBytes) + overhead
    : resolveRawLimit({ filename: rawFilename, mimeType: rawMime }).limit;
  const declaredRaw = request.headers.get('content-length')?.trim();
  const declaredLen = declaredRaw && /^\d+$/.test(declaredRaw) ? Number(declaredRaw) : undefined;
  if (declaredLen !== undefined && declaredLen > envelopeLimit) {
    if (multipart) {
      throw new UploadTooLargeError(options.maxEnvelopeBytes ?? options.maxBytes, false);
    }
    const rawLimit = resolveRawLimit({ filename: rawFilename, mimeType: rawMime });
    throw new UploadTooLargeError(rawLimit.limit, Boolean(rawLimit.isVideo));
  }
  if (!incoming?.iterator && !request.body) throw new Error('Missing upload body');

  const directory = await mkdtemp(path.join(tmpdir(), options.tempPrefix ?? 'opentv-upload-'));
  const file = path.join(directory, 'payload.bin');
  const dispose = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
  const output = () => createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const fields: Record<string, string> = {};
  const allowedFieldSet = options.allowedFields ? new Set(options.allowedFields) : undefined;
  let filename = rawFilename;
  let mimeType = multipart ? undefined : rawMime;
  let sizeBytes = 0;
  let writing: Promise<void> | undefined;

  const countBytes = (limit: number, isVideo = false) => {
    let seen = 0;
    return new Transform({
      transform(chunk, _, done) {
        seen += chunk.length;
        if (seen > limit) {
          done(new UploadTooLargeError(limit, isVideo));
          return;
        }
        sizeBytes = seen;
        done(null, chunk);
      },
    });
  };

  try {
    const input = incoming?.iterator
      ? incoming.iterator({ destroyOnReturn: false })
      : Readable.fromWeb(request.body as import('node:stream/web').ReadableStream<Uint8Array>);
    const pipeOpts = { signal: request.signal };
    if (multipart) {
      const parser = busboy({
        headers: { 'content-type': type },
        defParamCharset: 'utf8',
        limits: { fieldSize: options.maxFieldSize ?? 4096, parts: options.maxParts ?? 32 },
      });
      parser.on('field', (key, value) => {
        if (!allowedFieldSet || allowedFieldSet.has(key)) {
          fields[key] = value;
        }
      });
      parser.on('file', (key, stream, info) => {
        if (key !== fileField || writing) {
          stream.resume();
          return;
        }
        filename = info.filename || defaultFilename;
        mimeType = info.mimeType || undefined;
        const perFile = resolveRawLimit({ filename, mimeType });
        writing = pipeline(stream, countBytes(perFile.limit, Boolean(perFile.isVideo)), output(), pipeOpts);
        void writing.catch(error => parser.destroy(error));
      });
      await pipeline(
        input,
        limitBytes(envelopeLimit, () => new UploadTooLargeError(options.maxEnvelopeBytes ?? options.maxBytes)),
        parser,
        pipeOpts,
      );
      if (!writing) throw new MissingUploadFileError(fileField);
      await writing;
    } else {
      const perFile = resolveRawLimit({ filename, mimeType });
      await pipeline(input, countBytes(perFile.limit, Boolean(perFile.isVideo)), output(), pipeOpts);
    }
    if (!options.allowEmpty && sizeBytes <= 0) {
      throw new EmptyUploadError();
    }
    return { file, sizeBytes, filename, mimeType, fields, dispose };
  } catch (error) {
    // fail-open: ensure writer errors do not mask the original pipeline failure.
    await writing?.catch(() => {});
    await dispose();
    throw error;
  }
}

// Hono's generic body limit buffers chunked requests. Count bytes in the
// pipeline instead, including multipart overhead and unrecognized fields.
export async function receiveArchive(request: Request, maxBytes: number, incoming?: Readable) {
  const type = request.headers.get('content-type') ?? '';
  const multipart = mediaType(request) === 'multipart/form-data';
  const limit = maxBytes + (multipart ? 1024 * 1024 : 0);
  if (Number(request.headers.get('content-length')) > limit) throw new ArchiveTooLarge();
  if (!incoming?.iterator && !request.body) throw new Error('Missing ZIP body');
  const directory = await mkdtemp(path.join(tmpdir(), 'opentv-import-'));
  const file = path.join(directory, 'bundle.zip');
  const dispose = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
  const output = () => createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let writing: Promise<void> | undefined;
  let name: string | undefined;
  let filename: string | undefined;
  try {
    // The Node adapter's toWeb(incoming) counts chunks with a byte-sized
    // high water mark. Read the native iterator to preserve backpressure.
    // Let the adapter drain rejected uploads after sending the 413 response.
    const input = incoming?.iterator
      ? incoming.iterator({ destroyOnReturn: false })
      : Readable.fromWeb(request.body as import('node:stream/web').ReadableStream<Uint8Array>);
    const options = { signal: request.signal };
    if (multipart) {
      const parser = busboy({
        headers: { 'content-type': type },
        defParamCharset: 'utf8',
        limits: { fieldSize: 4096, parts: 32 },
      });
      parser.on('field', (key, value) => {
        if (key === 'name') name = value.trim() || undefined;
      });
      parser.on('file', (key, stream, info) => {
        if (key !== 'file' || writing) {
          stream.resume();
          return;
        }
        filename = info.filename || undefined;
        writing = pipeline(stream, limitBytes(maxBytes), output(), options);
        void writing.catch(error => parser.destroy(error));
      });
      await pipeline(input, limitBytes(limit), parser, options);
      if (!writing) throw new Error('Missing ZIP file field "file"');
      await writing;
    } else {
      await pipeline(input, limitBytes(limit), output(), options);
      name = new URL(request.url).searchParams.get('name') || undefined;
    }
    return { file, name, filename, dispose };
  } catch (error) {
    await writing?.catch(() => {}); // fail-open: preserve original error after waiting for pending write before dispose
    await dispose();
    throw error;
  }
}
