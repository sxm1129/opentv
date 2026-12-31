import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { PgPool } from '../db.ts';
import type { S3Client } from './s3-client.ts';

const INVALID_KEY_CHARS_RE = /[\\\u0000-\u001f\u007f]/;
const DEFAULT_EXPORT_URL_EXPIRES_SEC = 600;

export interface ExportArchiveMeta {
  key: string;
  filename: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface PersistExportArchiveInput {
  workspaceId: string;
  jobId: string;
  projectId: string;
  filePath: string;
  filename?: string;
  sizeBytes?: number;
  signal?: AbortSignal;
}

export interface PresignExportDownloadInput {
  workspaceId: string;
  jobId: string;
  expiresSec?: number;
}

export interface PresignExportDownloadResult extends ExportArchiveMeta {
  url: string;
  expiresSec: number;
}

function validateSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || INVALID_KEY_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}`);
  }
  return trimmed;
}

function sanitizeArchiveFilename(raw: string | undefined, jobId: string): string {
  const fallback = `${jobId}.zip`;
  if (!raw) return fallback;
  const base = path.basename(raw.trim()).replace(/[\u0000-\u001f\u007f"'\\/\r\n]/g, '_').trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, 180);
}

export async function persistExportArchiveToS3(
  pool: PgPool,
  s3: S3Client,
  input: PersistExportArchiveInput,
): Promise<ExportArchiveMeta> {
  const workspaceSeg = validateSegment(input.workspaceId, 'workspace id');
  const jobSeg = validateSegment(input.jobId, 'job id');
  const projectSeg = validateSegment(input.projectId, 'project id');
  const info = await stat(input.filePath);
  if (!info.isFile()) {
    throw new Error('Export archive path is not a regular file');
  }
  const actualSize = input.sizeBytes !== undefined ? Math.trunc(input.sizeBytes) : info.size;
  if (!Number.isSafeInteger(actualSize) || actualSize < 0 || actualSize !== info.size) {
    throw new Error('Export archive size does not match file on disk');
  }
  const key = `workspaces/${workspaceSeg}/exports/${jobSeg}.zip`;
  const filename = sanitizeArchiveFilename(input.filename, jobSeg);

  const stream = createReadStream(input.filePath);
  try {
    await s3.putObjectStream(key, stream, actualSize, 'application/zip', input.signal);
  } finally {
    stream.destroy();
  }

  const meta: ExportArchiveMeta = {
    key,
    filename,
    sizeBytes: actualSize,
    uploadedAt: new Date().toISOString(),
  };

  try {
    const upd = await pool.query(
      `UPDATE cloud_jobs
       SET archive_meta_json = $3::jsonb,
           resolved_project_id = $4
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceSeg, jobSeg, JSON.stringify(meta), projectSeg],
    );
    if (upd.rowCount !== 1) {
      throw new Error('Cloud export job record not found');
    }
  } catch (err) {
    // fail-open: clean up orphaned S3 archive best-effort while preserving original DB error.
    await s3.deleteObject(key).catch(() => undefined);
    throw err;
  }

  return meta;
}

export async function presignExportDownloadUrl(
  pool: PgPool,
  s3: S3Client,
  input: PresignExportDownloadInput,
): Promise<PresignExportDownloadResult | undefined> {
  const workspaceSeg = validateSegment(input.workspaceId, 'workspace id');
  const jobSeg = validateSegment(input.jobId, 'job id');
  const res = await pool.query<{ archive_meta_json: unknown }>(
    `SELECT archive_meta_json
     FROM cloud_jobs
     WHERE workspace_id = $1 AND id = $2
     LIMIT 1`,
    [workspaceSeg, jobSeg],
  );
  const raw = res.rows[0]?.archive_meta_json;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const meta = raw as Partial<ExportArchiveMeta>;
  if (typeof meta.key !== 'string' || !meta.key.startsWith(`workspaces/${workspaceSeg}/exports/`)) {
    return undefined;
  }
  const filename = sanitizeArchiveFilename(typeof meta.filename === 'string' ? meta.filename : undefined, jobSeg);
  const sizeBytes = typeof meta.sizeBytes === 'number' && Number.isFinite(meta.sizeBytes) ? meta.sizeBytes : 0;
  const uploadedAt = typeof meta.uploadedAt === 'string' ? meta.uploadedAt : '';
  const expiresSec = Math.max(60, Math.min(3600, Math.trunc(input.expiresSec ?? DEFAULT_EXPORT_URL_EXPIRES_SEC)));
  const url = s3.presignGetUrl(meta.key, expiresSec, {
    'response-content-disposition': `attachment; filename="${filename}"`,
    'response-content-type': 'application/zip',
  });
  return {
    url,
    key: meta.key,
    filename,
    sizeBytes,
    uploadedAt,
    expiresSec,
  };
}
