import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AssetItem } from '../../shared/types.ts';
import { type PgPool, type Queryable, withTransaction } from '../db.ts';
import type { S3Client } from './s3-client.ts';

export const MAX_VIDEO_DIRECT_UPLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_NON_VIDEO_DIRECT_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PRESIGN_PUT_EXPIRES_SEC = 600;
const MIN_PRESIGN_EXPIRES_SEC = 60;
const MAX_PRESIGN_EXPIRES_SEC = 3600;
const MAGIC_SAMPLE_BYTES = 8192;

const ALLOWED_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
]);

const ALLOWED_NON_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'model/gltf-binary',
  'model/gltf+json',
]);

const ACTIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.htm', '.html', '.xhtml', '.xht', '.shtml', '.mht', '.mhtml',
  '.svg', '.svgz', '.xml', '.xsl', '.xslt', '.js', '.mjs', '.cjs',
  '.wasm', '.hta', '.htc',
]);

const INVALID_KEY_CHARS_RE = /[\\\u0000-\u001f\u007f]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ACTIVE_CONTENT_RE = /<\s*(?:!doctype\s+html|html|script|svg|iframe|object|embed|meta\s+http-equiv|\?xml)\b/i;

export class DirectUploadError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'DirectUploadError';
    this.status = status;
    this.code = code;
  }
}

export interface PresignDirectUploadInput {
  workspaceId: string;
  projectId: string;
  actorUserId: string;
  rel: string;
  mimeType: string;
  sizeBytes: number;
  kind?: AssetItem['kind'];
  label?: string;
  expiresSec?: number;
}

export interface PresignDirectUploadResult {
  uploadId: string;
  objectKey: string;
  putUrl: string;
  expiresSec: number;
  rel: string;
  sizeBytes: number;
  mimeType: string;
}

export interface CommitDirectUploadInput {
  workspaceId: string;
  projectId: string;
  actorUserId: string;
  uploadId: string;
  etag?: string;
  sha256?: string;
}

export interface CommitDirectUploadResult {
  uploadId: string;
  objectKey: string;
  rel: string;
  sizeBytes: number;
  mimeType: string;
  etag?: string;
  state: 'live';
}

function validateSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || value.includes('/') || INVALID_KEY_CHARS_RE.test(value)) {
    throw new DirectUploadError(400, 'INVALID_PATH', `Invalid ${label}`);
  }
  return value;
}

function validateAssetRel(rawRel: string): { rel: string; objectRel: string } {
  if (typeof rawRel !== 'string') {
    throw new DirectUploadError(400, 'INVALID_PATH', 'Asset path must be a string');
  }
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.startsWith('/') || INVALID_KEY_CHARS_RE.test(trimmed)) {
    throw new DirectUploadError(400, 'INVALID_PATH', 'Invalid asset relative path');
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new DirectUploadError(400, 'INVALID_PATH', 'Path traversal is not allowed');
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (ACTIVE_EXTENSIONS.has(ext)) {
    throw new DirectUploadError(400, 'DISALLOWED_FILE_TYPE', `Active file extension is forbidden: ${ext}`);
  }
  const objectRel = trimmed.startsWith('assets/') ? trimmed.slice('assets/'.length) : trimmed;
  if (!objectRel) {
    throw new DirectUploadError(400, 'INVALID_PATH', 'Invalid asset relative path');
  }
  return { rel: trimmed, objectRel };
}

function normalizeAllowedMime(rawMime: string): { mimeType: string; isVideo: boolean } {
  if (typeof rawMime !== 'string') {
    throw new DirectUploadError(400, 'DISALLOWED_MIME_TYPE', 'MIME type is required');
  }
  const mimeType = rawMime.split(';', 1)[0].trim().toLowerCase();
  if (ALLOWED_VIDEO_MIMES.has(mimeType)) return { mimeType, isVideo: true };
  if (ALLOWED_NON_VIDEO_MIMES.has(mimeType)) return { mimeType, isVideo: false };
  throw new DirectUploadError(400, 'DISALLOWED_MIME_TYPE', `Unsupported or disallowed MIME type: ${mimeType || 'unknown'}`);
}

function inferAssetKind(mimeType: string, explicit?: AssetItem['kind']): AssetItem['kind'] {
  if (explicit) return explicit;
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('model/')) return 'model3d';
  return 'other';
}

function normalizeEtag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '');
}

function hasMagic(sample: Buffer, mimeType: string): boolean {
  if (sample.length === 0) return false;
  const ascii = (start: number, end: number) => sample.subarray(start, end).toString('ascii');
  switch (mimeType) {
    case 'image/png':
      return sample.length >= 8 && sample.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return sample.length >= 3 && sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff;
    case 'image/gif':
      return sample.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a');
    case 'image/webp':
      return sample.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
    case 'image/avif':
      return sample.length >= 12 && ascii(4, 8) === 'ftyp';
    case 'video/mp4':
    case 'audio/mp4':
      return sample.length >= 8 && ascii(4, 8) === 'ftyp';
    case 'video/quicktime':
      return sample.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(ascii(4, 8));
    case 'video/webm':
    case 'video/x-matroska':
      return sample.length >= 4 && sample[0] === 0x1a && sample[1] === 0x45 && sample[2] === 0xdf && sample[3] === 0xa3;
    case 'video/x-msvideo':
      return sample.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ';
    case 'audio/wav':
    case 'audio/x-wav':
      return sample.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE';
    case 'audio/mpeg':
      return (sample.length >= 3 && ascii(0, 3) === 'ID3') || (sample.length >= 2 && sample[0] === 0xff && (sample[1] & 0xe0) === 0xe0);
    case 'audio/ogg':
      return sample.length >= 4 && ascii(0, 4) === 'OggS';
    case 'audio/flac':
      return sample.length >= 4 && ascii(0, 4) === 'fLaC';
    case 'audio/aac':
      return (
        (sample.length >= 2 && sample[0] === 0xff && (sample[1] & 0xf6) === 0xf0) ||
        (sample.length >= 4 && ascii(0, 4) === 'ADIF') ||
        (sample.length >= 8 && ascii(4, 8) === 'ftyp')
      );
    case 'model/gltf-binary':
      return sample.length >= 4 && ascii(0, 4) === 'glTF';
    case 'model/gltf+json': {
      const text = sample.toString('utf8').replace(/^\uFEFF/, '').trimStart();
      return text.startsWith('{');
    }
    default:
      return false;
  }
}

function inspectSample(sample: Buffer, mimeType: string): void {
  const textPreview = sample.toString('latin1').replace(/^\xef\xbb\xbf/, '').replaceAll('\0', '');
  if (ACTIVE_CONTENT_RE.test(textPreview)) {
    throw new DirectUploadError(400, 'ACTIVE_CONTENT_REJECTED', 'Uploaded content contains disallowed active markup');
  }
  if (!hasMagic(sample, mimeType)) {
    throw new DirectUploadError(400, 'MAGIC_BYTE_MISMATCH', `Uploaded bytes do not match declared type ${mimeType}`);
  }
}

async function readStreamPrefix(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const remaining = maxBytes - total;
    if (remaining <= 0) break;
    chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
    total += Math.min(chunk.length, remaining);
    if (total >= maxBytes) break;
  }
  return Buffer.concat(chunks, total);
}

async function assertEditorMembership(
  db: Queryable,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const res = await db.query<{ role: string }>(
    `SELECT m.role
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND m.user_id = $2
       AND w.status = 'active' AND u.status = 'active'
     LIMIT 1`,
    [workspaceId, userId],
  );
  const role = res.rows[0]?.role;
  if (role !== 'owner' && role !== 'admin' && role !== 'editor') {
    throw new DirectUploadError(403, 'ROLE_FORBIDDEN', 'Editor role or higher is required for uploads');
  }
}

export async function presignDirectAssetUpload(
  pool: PgPool,
  s3: S3Client,
  input: PresignDirectUploadInput,
): Promise<PresignDirectUploadResult> {
  const wsSeg = validateSegment(input.workspaceId.trim(), 'workspace id');
  const projSeg = validateSegment(input.projectId.trim(), 'project id');
  const { rel, objectRel } = validateAssetRel(input.rel);
  const { mimeType, isVideo } = normalizeAllowedMime(input.mimeType);
  const maxBytes = isVideo ? MAX_VIDEO_DIRECT_UPLOAD_BYTES : MAX_NON_VIDEO_DIRECT_UPLOAD_BYTES;
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > maxBytes) {
    throw new DirectUploadError(
      400,
      'INVALID_UPLOAD_SIZE',
      `sizeBytes must be between 1 and ${maxBytes} for ${mimeType}`,
    );
  }
  const expiresSec = Math.max(
    MIN_PRESIGN_EXPIRES_SEC,
    Math.min(MAX_PRESIGN_EXPIRES_SEC, Math.trunc(input.expiresSec ?? DEFAULT_PRESIGN_PUT_EXPIRES_SEC)),
  );
  const uploadId = `v_${randomBytes(8).toString('hex')}`;
  const objectKey = `workspaces/${wsSeg}/projects/${projSeg}/assets/${objectRel}/${uploadId}`;
  const item: AssetItem = {
    id: `ast_${randomBytes(6).toString('hex')}`,
    projectId: projSeg,
    name: input.label?.trim() || path.basename(rel),
    kind: inferAssetKind(mimeType, input.kind),
    relativePath: rel,
    mimeType,
    sizeBytes: input.sizeBytes,
    source: 'uploaded',
    createdAt: new Date().toISOString(),
  };

  await withTransaction(pool, async (client) => {
    await assertEditorMembership(client, wsSeg, input.actorUserId);
    const wsRes = await client.query<{ storage_limit_bytes: string; storage_reserved_bytes: string }>(
      `SELECT storage_limit_bytes::text, storage_reserved_bytes::text
       FROM workspaces WHERE id = $1 FOR UPDATE`,
      [wsSeg],
    );
    const ws = wsRes.rows[0];
    if (!ws) throw new DirectUploadError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    const projRes = await client.query<{ project_id: string }>(
      `SELECT project_id FROM projects_index
       WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready')
       FOR UPDATE`,
      [wsSeg, projSeg],
    );
    if (projRes.rowCount !== 1) {
      throw new DirectUploadError(404, 'PROJECT_NOT_FOUND', 'Project not available for upload');
    }
    const usedRes = await client.query<{ used: string }>(
      `SELECT COALESCE(sum(storage_bytes), 0)::text AS used
       FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [wsSeg],
    );
    const limit = BigInt(ws.storage_limit_bytes);
    const reserved = BigInt(ws.storage_reserved_bytes);
    const used = BigInt(usedRes.rows[0]?.used ?? '0');
    if (used + reserved + BigInt(input.sizeBytes) > limit) {
      throw new DirectUploadError(413, 'STORAGE_QUOTA_EXCEEDED', 'Workspace storage quota exceeded');
    }
    await client.query(
      `INSERT INTO asset_versions (
         workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'staged')`,
      [wsSeg, projSeg, rel, uploadId, objectKey, String(input.sizeBytes), `pending:${uploadId}`, JSON.stringify(item)],
    );
    await client.query(
      `UPDATE workspaces SET storage_reserved_bytes = storage_reserved_bytes + $2 WHERE id = $1`,
      [wsSeg, String(input.sizeBytes)],
    );
  });

  const putUrl = s3.presignPutUrl(objectKey, expiresSec);
  return {
    uploadId,
    objectKey,
    putUrl,
    expiresSec,
    rel,
    sizeBytes: input.sizeBytes,
    mimeType,
  };
}

async function retireAndReleaseReservation(
  pool: PgPool,
  workspaceId: string,
  projectId: string,
  rel: string,
  uploadId: string,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
    const upd = await client.query<{ size_bytes: string }>(
      `UPDATE asset_versions
       SET state = 'retired', updated_at = now()
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4
         AND state IN ('staged', 'uploaded')
       RETURNING size_bytes::text`,
      [workspaceId, projectId, rel, uploadId],
    );
    if (upd.rowCount === 1 && upd.rows[0]) {
      await client.query(
        `UPDATE workspaces
         SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2)
         WHERE id = $1`,
        [workspaceId, upd.rows[0].size_bytes],
      );
    }
  });
}

export async function commitDirectAssetUpload(
  pool: PgPool,
  s3: S3Client,
  input: CommitDirectUploadInput,
): Promise<CommitDirectUploadResult> {
  const wsSeg = validateSegment(input.workspaceId.trim(), 'workspace id');
  const projSeg = validateSegment(input.projectId.trim(), 'project id');
  const uploadId = validateSegment(input.uploadId.trim(), 'upload id');
  if (input.sha256 !== undefined && !SHA256_HEX_RE.test(input.sha256.trim())) {
    throw new DirectUploadError(400, 'INVALID_SHA256', 'sha256 must be a 64-character hex digest');
  }

  await assertEditorMembership(pool, wsSeg, input.actorUserId);

  const stagedRes = await pool.query<{
    rel: string;
    object_key: string;
    size_bytes: string;
    item_json: AssetItem;
    state: string;
  }>(
    `SELECT rel, object_key, size_bytes::text, item_json, state
     FROM asset_versions
     WHERE workspace_id = $1 AND project_id = $2 AND version_id = $3
     LIMIT 1`,
    [wsSeg, projSeg, uploadId],
  );
  const staged = stagedRes.rows[0];
  if (!staged || staged.state !== 'staged') {
    throw new DirectUploadError(404, 'UPLOAD_NOT_FOUND', 'Staged upload not found');
  }
  const expectedSize = Number(staged.size_bytes);
  const declaredMime = (staged.item_json.mimeType || '').split(';', 1)[0].trim().toLowerCase();

  try {
    const head = await s3.headObject(staged.object_key);
    if (head.unavailable) {
      throw new DirectUploadError(503, 'S3_UNAVAILABLE', 'Object storage is temporarily unavailable');
    }
    if (!head.exists) {
      throw new DirectUploadError(400, 'UPLOAD_OBJECT_MISSING', 'Uploaded object was not found in storage');
    }
    if (head.sizeBytes !== expectedSize) {
      throw new DirectUploadError(400, 'UPLOAD_SIZE_MISMATCH', 'Uploaded object size does not match presigned size');
    }
    if (input.etag !== undefined && normalizeEtag(head.etag) !== normalizeEtag(input.etag)) {
      throw new DirectUploadError(400, 'UPLOAD_ETAG_MISMATCH', 'Uploaded object ETag does not match expected ETag');
    }

    const rangeEnd = Math.min(MAGIC_SAMPLE_BYTES, expectedSize) - 1;
    const obj = await s3.getObjectStream(staged.object_key, { range: `bytes=0-${rangeEnd}` });
    let sample: Buffer;
    try {
      sample = await readStreamPrefix(obj.stream, MAGIC_SAMPLE_BYTES);
    } finally {
      obj.stream.destroy();
    }
    inspectSample(sample, declaredMime);

    const markUploaded = await pool.query(
      `UPDATE asset_versions SET state = 'uploaded', updated_at = now()
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'staged'`,
      [wsSeg, projSeg, staged.rel, uploadId],
    );
    if (markUploaded.rowCount !== 1) {
      throw new DirectUploadError(409, 'UPLOAD_STATE_CONFLICT', 'Staged upload state changed during commit');
    }

    const verifiedSha = input.sha256 ? input.sha256.trim().toLowerCase() : `direct:${uploadId}`;
    const nextItem: AssetItem = {
      ...staged.item_json,
      sizeBytes: expectedSize,
      ...(input.sha256 ? { sha256: verifiedSha } : {}),
    };

    await withTransaction(pool, async (client) => {
      await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [wsSeg]);
      const projRes = await client.query<{ project_id: string }>(
        `SELECT project_id FROM projects_index
         WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready')
         FOR UPDATE`,
        [wsSeg, projSeg],
      );
      if (projRes.rowCount !== 1) {
        throw new DirectUploadError(404, 'PROJECT_NOT_FOUND', 'Project is no longer available');
      }
      const oldLive = await client.query<{ size_bytes: string }>(
        `UPDATE asset_versions SET state = 'retired', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
         RETURNING size_bytes::text`,
        [wsSeg, projSeg, staged.rel],
      );
      const oldSize = BigInt(oldLive.rows[0]?.size_bytes ?? '0');
      const promoted = await client.query(
        `UPDATE asset_versions
         SET state = 'live', sha256 = $5, item_json = $6::jsonb, updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'uploaded'`,
        [wsSeg, projSeg, staged.rel, uploadId, verifiedSha, JSON.stringify(nextItem)],
      );
      if (promoted.rowCount !== 1) {
        throw new DirectUploadError(409, 'UPLOAD_PROMOTE_FAILED', 'Failed to promote upload to live');
      }
      const delta = BigInt(expectedSize) - oldSize;
      await client.query(
        `UPDATE projects_index
         SET storage_bytes = GREATEST(0, storage_bytes + $3), updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2`,
        [wsSeg, projSeg, delta.toString()],
      );
      await client.query(
        `UPDATE workspaces
         SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2)
         WHERE id = $1`,
        [wsSeg, String(expectedSize)],
      );
    });

    return {
      uploadId,
      objectKey: staged.object_key,
      rel: staged.rel,
      sizeBytes: expectedSize,
      mimeType: declaredMime,
      ...(head.etag ? { etag: head.etag } : {}),
      state: 'live',
    };
  } catch (err) {
    // fail-open: preserve original rejection/failure while ensuring staged upload is retired and quota released.
    await retireAndReleaseReservation(pool, wsSeg, projSeg, staged.rel, uploadId).catch(() => undefined);
    throw err;
  }
}
