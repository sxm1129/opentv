import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { CloudAssetHeadResult, CloudAssetStorageAdapter, CloudLiveAssetEntry } from '../../server/cloud-contracts.ts';
import type { AssetItem } from '../../shared/types.ts';
import { type PgPool, withTransaction } from '../db.ts';
import type { S3Client } from './s3-client.ts';

export class StorageQuotaExceededError extends Error {
  readonly status = 413;
  readonly code = 'STORAGE_QUOTA_EXCEEDED';

  constructor(message = 'Workspace storage quota exceeded') {
    super(message);
    this.name = 'StorageQuotaExceededError';
  }
}

const SAFE_REDIRECT_EXTENSIONS = new Set([
  '.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif',
  '.mp3', '.wav', '.aac', '.m4a', '.ogg', '.flac',
  '.glb', '.gltf',
]);
const ACTIVE_EXTENSIONS = new Set([
  '.htm', '.html', '.xhtml', '.xht', '.shtml', '.mht', '.mhtml',
  '.svg', '.svgz', '.xml', '.xsl', '.xslt', '.js', '.mjs', '.cjs', '.wasm', '.hta', '.htc',
]);
const NON_REDIRECT_EXTENSIONS = new Set(['.json', '.srt', '.vtt', '.txt', '.md', '.csv', '.yaml', '.yml', '.pdf']);
const ACTIVE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'application/javascript',
  'text/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
  'application/xslt+xml',
  'text/xsl',
  'application/wasm',
]);
const NON_REDIRECT_MIMES = new Set([
  'application/json',
  'application/x-subrip',
  'application/yaml',
  'text/yaml',
  'application/x-yaml',
  'application/pdf',
]);
const REDIRECT_MIN_BYTES = 2 * 1024 * 1024;
const NEVER_EVICT_FILES = new Set(['project.json', 'assets-index.json']);

const INVALID_KEY_CHARS_RE = /[\\\u0000-\u001f\u007f]/;

function stripAssetsPrefix(rel: string): string {
  return rel.startsWith('assets/') ? rel.slice('assets/'.length) : rel;
}

function validateKeySegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || value.includes('/') || INVALID_KEY_CHARS_RE.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function validateAssetObjectRel(rawRel: string): string {
  if (!rawRel || INVALID_KEY_CHARS_RE.test(rawRel)) {
    throw new Error('Invalid asset relative path');
  }
  const rel = stripAssetsPrefix(rawRel);
  if (!rel || INVALID_KEY_CHARS_RE.test(rel)) {
    throw new Error('Invalid asset relative path');
  }
  const segments = rel.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid asset relative path');
  }
  return rel;
}

function normalizedMime(raw: string | undefined): string | undefined {
  return raw?.split(';', 1)[0]?.trim().toLowerCase() || undefined;
}

function isRedirectBlocked(rel: string, contentType: string | undefined): boolean {
  const ext = path.extname(rel.trim()).toLowerCase();
  if (!SAFE_REDIRECT_EXTENSIONS.has(ext) || ACTIVE_EXTENSIONS.has(ext) || NON_REDIRECT_EXTENSIONS.has(ext)) return true;
  const mime = normalizedMime(contentType);
  if (!mime) return false;
  if (ACTIVE_MIMES.has(mime) || NON_REDIRECT_MIMES.has(mime) || mime.startsWith('text/')) return true;
  return false;
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const info = await stat(filePath);
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return { sha256: hash.digest('hex'), sizeBytes: info.size };
}

interface MaterializeFlight {
  promise: Promise<boolean>;
  controller: AbortController;
  waiters: number;
}

export interface PgS3AssetStorageOptions {
  pool: PgPool;
  s3: S3Client;
  workspaceId: string;
  redirectReadsEnabled: () => boolean;
  evictionEnabled?: () => boolean;
}

export class PgS3AssetStorage implements CloudAssetStorageAdapter {
  private readonly pool: PgPool;
  private readonly s3: S3Client;
  private readonly workspaceId: string;
  private readonly redirectReadsEnabled: () => boolean;
  private readonly evictionEnabled: () => boolean;
  private readonly inFlightMaterialize = new Map<string, MaterializeFlight>();
  private readonly activeReaders = new Map<string, number>();

  constructor(options: PgS3AssetStorageOptions) {
    this.pool = options.pool;
    this.s3 = options.s3;
    this.workspaceId = options.workspaceId;
    this.redirectReadsEnabled = options.redirectReadsEnabled;
    this.evictionEnabled = options.evictionEnabled ?? (() => false);
  }

  private pinKey(projectId: string, rel: string): string {
    return `${this.workspaceId}:${projectId}:${rel}`;
  }

  async withPinnedAsset<T>(projectId: string, rel: string, fn: () => Promise<T>): Promise<T> {
    const key = this.pinKey(projectId, rel);
    this.activeReaders.set(key, (this.activeReaders.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.activeReaders.get(key) ?? 1) - 1;
      if (next <= 0) this.activeReaders.delete(key);
      else this.activeReaders.set(key, next);
    }
  }

  async listLiveAssets(projectId: string): Promise<CloudLiveAssetEntry[]> {
    const res = await this.pool.query<{
      rel: string;
      version_id: string;
      size_bytes: string;
      item_json: AssetItem;
      updated_at: Date;
    }>(
      `SELECT rel, version_id, size_bytes::text, item_json, updated_at
       FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND state = 'live'
       ORDER BY rel ASC`,
      [this.workspaceId, projectId],
    );
    return res.rows.map((row) => ({
      rel: row.rel,
      versionId: row.version_id,
      sizeBytes: Number(row.size_bytes),
      mtimeIso: row.updated_at.toISOString(),
      item: row.item_json,
    }));
  }

  async getAssetVersion(projectId: string, rel: string) {
    const res = await this.pool.query<{
      version_id: string;
      size_bytes: string;
      sha256: string;
      item_json: AssetItem;
    }>(
      `SELECT version_id, size_bytes::text, sha256, item_json
       FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
       LIMIT 1`,
      [this.workspaceId, projectId, rel],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      versionId: row.version_id,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      item: row.item_json,
    };
  }

  private async rollbackPendingVersion(projectId: string, rel: string, versionId: string, objectKey: string): Promise<void> {
    let purged = false;
    const committed = await withTransaction(this.pool, async (client) => {
      await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [this.workspaceId]);
      const upd = await client.query<{ size_bytes: string }>(
        `UPDATE asset_versions SET state = 'purged', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state IN ('staged', 'uploaded')
         RETURNING size_bytes::text`,
        [this.workspaceId, projectId, rel, versionId],
      );
      if (upd.rowCount === 1 && upd.rows[0]) {
        await client.query(
          `UPDATE workspaces SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2) WHERE id = $1`,
          [this.workspaceId, upd.rows[0].size_bytes],
        );
        purged = true;
      }
      return purged;
    // fail-open: preserve original upload/promote error and never delete S3 when DB state is uncertain.
    }).catch(() => false);
    if (!committed) return;
    // fail-open: best-effort cleanup of unpromoted object only after PG committed 'purged'.
    await this.s3.deleteObject(objectKey).catch(() => undefined);
  }

  async putAssetFile(input: {
    projectId: string;
    rel: string;
    sourcePath: string;
    item: AssetItem;
    signal?: AbortSignal;
  }) {
    const workspaceSeg = validateKeySegment(this.workspaceId, 'workspace id');
    const projectSeg = validateKeySegment(input.projectId, 'project id');
    const assetRel = validateAssetObjectRel(input.rel);
    // Step 1: Hash & measure outside any DB transaction.
    const { sha256, sizeBytes } = await hashFileSha256(input.sourcePath);
    const versionId = `v_${randomBytes(8).toString('hex')}`;
    const objectKey = `workspaces/${workspaceSeg}/projects/${projectSeg}/assets/${assetRel}/${versionId}`;
    const itemWithHash: AssetItem = { ...input.item, sizeBytes, sha256 };

    // Step 2: Short PG tx locking workspace -> project, verifying active project, reserving quota.
    await withTransaction(this.pool, async (client) => {
      const wsRes = await client.query<{ storage_limit_bytes: string; storage_reserved_bytes: string }>(
        `SELECT storage_limit_bytes::text, storage_reserved_bytes::text
         FROM workspaces WHERE id = $1 FOR UPDATE`,
        [this.workspaceId],
      );
      const ws = wsRes.rows[0];
      if (!ws) throw new Error('Workspace not found');
      const projRes = await client.query<{ project_id: string }>(
        `SELECT project_id FROM projects_index
         WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready')
         FOR UPDATE`,
        [this.workspaceId, input.projectId],
      );
      if (projRes.rowCount !== 1) throw new Error('Project not available for upload');
      const usedRes = await client.query<{ used: string }>(
        `SELECT COALESCE(sum(storage_bytes), 0)::text AS used
         FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL`,
        [this.workspaceId],
      );
      const limit = BigInt(ws.storage_limit_bytes);
      const reserved = BigInt(ws.storage_reserved_bytes);
      const used = BigInt(usedRes.rows[0].used);
      if (used + reserved + BigInt(sizeBytes) > limit) {
        throw new StorageQuotaExceededError();
      }
      await client.query(
        `INSERT INTO asset_versions (
           workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'staged')`,
        [this.workspaceId, input.projectId, input.rel, versionId, objectKey, String(sizeBytes), sha256, JSON.stringify(itemWithHash)],
      );
      await client.query(
        `UPDATE workspaces SET storage_reserved_bytes = storage_reserved_bytes + $2 WHERE id = $1`,
        [this.workspaceId, String(sizeBytes)],
      );
    });

    // Step 3: Upload immutable object outside PG tx.
    try {
      await this.s3.putObjectFile(objectKey, input.sourcePath, itemWithHash.mimeType || 'application/octet-stream', input.signal);
      const markUploaded = await this.pool.query(
        `UPDATE asset_versions SET state = 'uploaded', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'staged'`,
        [this.workspaceId, input.projectId, input.rel, versionId],
      );
      if (markUploaded.rowCount !== 1) {
        throw new Error('Asset upload version was purged or deleted during upload');
      }
    } catch (error) {
      await this.rollbackPendingVersion(input.projectId, input.rel, versionId, objectKey);
      throw error;
    }

    // Step 4: Promote to live, retire previous live version, reconcile storage bytes, release reservation.
    try {
      await withTransaction(this.pool, async (client) => {
        await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [this.workspaceId]);
        const projRes = await client.query<{ project_id: string }>(
          `SELECT project_id FROM projects_index
           WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready')
           FOR UPDATE`,
          [this.workspaceId, input.projectId],
        );
        if (projRes.rowCount !== 1) throw new Error('Project deleted before upload could commit');
        const oldRes = await client.query<{ version_id: string; size_bytes: string }>(
          `UPDATE asset_versions SET state = 'retired', updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
           RETURNING version_id, size_bytes::text`,
          [this.workspaceId, input.projectId, input.rel],
        );
        const oldSize = BigInt(oldRes.rows[0]?.size_bytes ?? '0');
        const promoted = await client.query(
          `UPDATE asset_versions SET state = 'live', updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'uploaded'`,
          [this.workspaceId, input.projectId, input.rel, versionId],
        );
        if (promoted.rowCount !== 1) throw new Error('Failed to promote uploaded asset version to live');
        const delta = BigInt(sizeBytes) - oldSize;
        await client.query(
          `UPDATE projects_index SET storage_bytes = GREATEST(0, storage_bytes + $3), updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2`,
          [this.workspaceId, input.projectId, delta.toString()],
        );
        await client.query(
          `UPDATE workspaces SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2) WHERE id = $1`,
          [this.workspaceId, String(sizeBytes)],
        );
      });
    } catch (error) {
      await this.rollbackPendingVersion(input.projectId, input.rel, versionId, objectKey);
      throw error;
    }

    return { versionId, sizeBytes, sha256, item: itemWithHash };
  }

  async updateAssetMetadata(input: { projectId: string; rel: string; sha256: string; item: AssetItem }): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE asset_versions SET item_json = $5::jsonb, updated_at = now()
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND sha256 = $4 AND state = 'live'`,
      [this.workspaceId, input.projectId, input.rel, input.sha256, JSON.stringify({ ...input.item, sha256: input.sha256 })],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async materializeAsset(input: { projectId: string; rel: string; destAbsPath: string; signal?: AbortSignal }): Promise<boolean> {
    input.signal?.throwIfAborted();
    const rowRes = await this.pool.query<{
      version_id: string;
      object_key: string;
      size_bytes: string;
      sha256: string;
    }>(
      `SELECT version_id, object_key, size_bytes::text, sha256
       FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
       LIMIT 1`,
      [this.workspaceId, input.projectId, input.rel],
    );
    const live = rowRes.rows[0];
    if (!live) return false;
    input.signal?.throwIfAborted();
    const flightKey = `${this.workspaceId}:${input.projectId}:${input.rel}:${live.version_id}:${input.destAbsPath}`;
    let flight = this.inFlightMaterialize.get(flightKey);
    if (!flight) {
      const controller = new AbortController();
      let createdFlight!: MaterializeFlight;
      const promise = (async () => {
        const parent = path.dirname(input.destAbsPath);
        await mkdir(parent, { recursive: true });
        const tmpPath = path.join(parent, `.s3-${live.version_id}-${randomBytes(4).toString('hex')}.tmp`);
        const expectedBytes = BigInt(live.size_bytes);
        const hash = createHash('sha256');
        let seenBytes = 0n;
        try {
          const obj = await this.s3.getObjectStream(live.object_key, { signal: controller.signal });
          const verifier = new Transform({
            transform(chunk: Buffer, _enc, done) {
              seenBytes += BigInt(chunk.length);
              if (seenBytes > expectedBytes) {
                done(new Error('Materialized asset exceeded expected size'));
                return;
              }
              hash.update(chunk);
              done(null, chunk);
            },
          });
          await pipeline(obj.stream, verifier, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
          if (seenBytes !== expectedBytes || hash.digest('hex') !== live.sha256) {
            throw new Error('Materialized asset integrity check failed');
          }
          // Avoid overwriting a newer live version promoted while this download was in flight.
          const stillLive = await this.pool.query(
            `SELECT 1 FROM asset_versions
             WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'live' LIMIT 1`,
            [this.workspaceId, input.projectId, input.rel, live.version_id],
          );
          if (stillLive.rowCount !== 1) {
            await rm(tmpPath, { force: true });
            return false;
          }
          await rename(tmpPath, input.destAbsPath);
          return true;
        } catch (error) {
          // fail-open: remove incomplete temp file before surfacing error.
          await rm(tmpPath, { force: true }).catch(() => undefined);
          throw error;
        }
      })().finally(() => {
        if (this.inFlightMaterialize.get(flightKey) === createdFlight) {
          this.inFlightMaterialize.delete(flightKey);
        }
      });
      // fail-open: individual waiters receive rejection; suppress unhandledRejection when sole waiter aborts.
      promise.catch(() => undefined);
      createdFlight = { promise, controller, waiters: 0 };
      flight = createdFlight;
      this.inFlightMaterialize.set(flightKey, createdFlight);
    }

    const activeFlight = flight;
    activeFlight.waiters += 1;
    const callerSignal = input.signal;
    try {
      if (!callerSignal) return await activeFlight.promise;
      return await new Promise<boolean>((resolve, reject) => {
        const onAbort = () => {
          reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (callerSignal.aborted) {
          onAbort();
          return;
        }
        callerSignal.addEventListener('abort', onAbort, { once: true });
        activeFlight.promise.then(
          (ok) => { callerSignal.removeEventListener('abort', onAbort); resolve(ok); },
          (err) => { callerSignal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    } finally {
      activeFlight.waiters -= 1;
      if (activeFlight.waiters <= 0 && this.inFlightMaterialize.get(flightKey) === activeFlight) {
        this.inFlightMaterialize.delete(flightKey);
        activeFlight.controller.abort();
      }
    }
  }

  async deleteAsset(input: { projectId: string; rel: string }): Promise<void> {
    const toPurge = await withTransaction(this.pool, async (client) => {
      await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [this.workspaceId]);
      await client.query(
        'SELECT project_id FROM projects_index WHERE workspace_id = $1 AND project_id = $2 FOR UPDATE',
        [this.workspaceId, input.projectId],
      );
      const retiredLive = await client.query<{ version_id: string; object_key: string; size_bytes: string }>(
        `UPDATE asset_versions SET state = 'retired', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
         RETURNING version_id, object_key, size_bytes::text`,
        [this.workspaceId, input.projectId, input.rel],
      );
      if (retiredLive.rows[0]) {
        await client.query(
          `UPDATE projects_index SET storage_bytes = GREATEST(0, storage_bytes - $3), updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2`,
          [this.workspaceId, input.projectId, retiredLive.rows[0].size_bytes],
        );
      }
      // Also pick up any previously retired rows left behind by a transient S3 delete failure.
      const pending = await client.query<{ version_id: string; object_key: string }>(
        `SELECT version_id, object_key FROM asset_versions
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'retired'`,
        [this.workspaceId, input.projectId, input.rel],
      );
      return pending.rows;
    });
    for (const row of toPurge) {
      await this.s3.deleteObject(row.object_key);
      await this.pool.query(
        `UPDATE asset_versions SET state = 'purged', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state = 'retired'`,
        [this.workspaceId, input.projectId, input.rel, row.version_id],
      );
    }
  }

  async headAsset(input: { projectId: string; rel: string; signal?: AbortSignal }): Promise<CloudAssetHeadResult> {
    const rowRes = await this.pool.query<{ object_key: string; size_bytes: string; item_json: AssetItem }>(
      `SELECT object_key, size_bytes::text, item_json
       FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
       LIMIT 1`,
      [this.workspaceId, input.projectId, input.rel],
    );
    const live = rowRes.rows[0];
    if (!live) return { exists: false };
    const head = await this.s3.headObject(live.object_key, input.signal);
    if (head.unavailable) return { exists: false, unavailable: true };
    if (!head.exists) return { exists: false };
    return {
      exists: true,
      sizeBytes: head.sizeBytes ?? Number(live.size_bytes),
      contentType: head.contentType ?? live.item_json.mimeType,
      etag: head.etag,
    };
  }

  async getReadRedirectUrl(input: {
    projectId: string;
    rel: string;
    range?: string;
    sizeBytes?: number;
    contentType?: string;
  }): Promise<string | null> {
    if (!this.redirectReadsEnabled()) return null;
    const rowRes = await this.pool.query<{ object_key: string; size_bytes: string; item_json: AssetItem }>(
      `SELECT object_key, size_bytes::text, item_json
       FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
       LIMIT 1`,
      [this.workspaceId, input.projectId, input.rel],
    );
    const live = rowRes.rows[0];
    if (!live) return null;
    const storedMime = normalizedMime(live.item_json.mimeType);
    const callerMime = normalizedMime(input.contentType);
    // Check BOTH stored authoritative MIME and caller hint against active/non-redirect rules.
    if (isRedirectBlocked(input.rel, storedMime) || isRedirectBlocked(input.rel, callerMime)) return null;
    const sizeBytes = input.sizeBytes ?? Number(live.size_bytes);
    const isVideo = Boolean(storedMime?.startsWith('video/') || callerMime?.startsWith('video/') || live.item_json.kind === 'video');
    if (!isVideo && sizeBytes < REDIRECT_MIN_BYTES) return null;
    return this.s3.presignGetUrl(live.object_key, 600);
  }

  async reapStaleUploads(maxAgeSec = 3600): Promise<number> {
    const stale = await this.pool.query<{ project_id: string; rel: string; version_id: string; object_key: string }>(
      `SELECT project_id, rel, version_id, object_key
       FROM asset_versions
       WHERE workspace_id = $1 AND state IN ('staged', 'uploaded')
         AND updated_at < now() - ($2::int * interval '1 second')`,
      [this.workspaceId, Math.max(60, maxAgeSec)],
    );
    for (const row of stale.rows) {
      await this.rollbackPendingVersion(row.project_id, row.rel, row.version_id, row.object_key);
    }
    return stale.rows.length;
  }

  isAssetPinned(projectId: string, rel: string): boolean {
    return (this.activeReaders.get(this.pinKey(projectId, rel)) ?? 0) > 0;
  }

  async collectCacheCandidates(
    projectRootDir: string,
    projectId: string,
  ): Promise<{ totalBytes: number; candidates: Array<{ projectId: string; rel: string; absPath: string; sizeBytes: number; atimeMs: number }> }> {
    const liveList = await this.listLiveAssets(projectId);
    const liveSet = new Set(liveList.map((e) => e.rel));
    const candidates: Array<{ projectId: string; rel: string; absPath: string; sizeBytes: number; atimeMs: number }> = [];
    let totalBytes = 0;
    const walk = async (dir: string, relPrefix: string) => {
      // fail-open: missing cache subdirectory means nothing cached there to evict.
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const abs = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (rel === 'canvases' || rel === 'assets/thumbnails') continue;
          await walk(abs, rel);
          continue;
        }
        if (NEVER_EVICT_FILES.has(entry.name) || entry.name.endsWith('.canvas.json')) continue;
        if (!liveSet.has(rel)) continue;
        if (this.isAssetPinned(projectId, rel)) continue;
        // fail-open: skip files concurrently removed during LRU scan.
        const info = await stat(abs).catch(() => null);
        if (!info || !info.isFile()) continue;
        totalBytes += info.size;
        if (info.size >= REDIRECT_MIN_BYTES) {
          candidates.push({ projectId, rel, absPath: abs, sizeBytes: info.size, atimeMs: info.atimeMs });
        }
      }
    };
    await walk(path.join(projectRootDir, 'assets'), 'assets');
    return { totalBytes, candidates };
  }

  async unlinkCacheCandidateIfUnpinned(projectId: string, rel: string, absPath: string): Promise<boolean> {
    // Re-check active reader pin synchronously immediately before unlink to close TOCTOU window.
    if (this.isAssetPinned(projectId, rel)) return false;
    await rm(absPath, { force: true });
    return true;
  }

  async evictStaleCache(projectRootDir: string, projectId: string, maxBytes: number): Promise<{ evicted: number; freedBytes: number }> {
    if (!this.evictionEnabled()) return { evicted: 0, freedBytes: 0 };
    const { totalBytes, candidates } = await this.collectCacheCandidates(projectRootDir, projectId);
    if (totalBytes <= maxBytes) return { evicted: 0, freedBytes: 0 };
    candidates.sort((a, b) => a.atimeMs - b.atimeMs);
    let evicted = 0;
    let freedBytes = 0;
    for (const c of candidates) {
      if (totalBytes - freedBytes <= maxBytes) break;
      if (await this.unlinkCacheCandidateIfUnpinned(projectId, c.rel, c.absPath)) {
        evicted += 1;
        freedBytes += c.sizeBytes;
      }
    }
    return { evicted, freedBytes };
  }
}

export const DEFAULT_RETIRED_RETENTION_SEC = 24 * 60 * 60;

export async function reapAllStaleUploads(
  pool: PgPool,
  s3: S3Client,
  opts: { maxAgeSec?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<{ retired: number; purged: number; failed: number }> {
  const maxAgeSec = Math.max(60, Math.trunc(opts.maxAgeSec ?? 3600));
  const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)));
  const stale = await pool.query<{ workspace_id: string; project_id: string; rel: string; version_id: string; object_key: string }>(
    `SELECT workspace_id, project_id, rel, version_id, object_key
     FROM asset_versions
     WHERE state IN ('staged', 'uploaded')
       AND updated_at < now() - ($1::int * interval '1 second')
     ORDER BY updated_at ASC
     LIMIT $2`,
    [maxAgeSec, limit],
  );
  const retiredKeys: string[] = [];
  for (const row of stale.rows) {
    const moved = await withTransaction(pool, async (client) => {
      await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [row.workspace_id]);
      const upd = await client.query<{ size_bytes: string }>(
        `UPDATE asset_versions SET state = 'retired', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND version_id = $4 AND state IN ('staged', 'uploaded')
         RETURNING size_bytes::text`,
        [row.workspace_id, row.project_id, row.rel, row.version_id],
      );
      if (upd.rowCount === 1 && upd.rows[0]) {
        await client.query(
          `UPDATE workspaces SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2) WHERE id = $1`,
          [row.workspace_id, upd.rows[0].size_bytes],
        );
        return true;
      }
      return false;
    });
    if (moved) retiredKeys.push(row.object_key);
  }
  if (retiredKeys.length === 0) return { retired: 0, purged: 0, failed: 0 };
  // Best-effort immediate batch delete; any failed keys remain 'retired' for reapRetiredS3Objects().
  const delRes = await s3.deleteObjects(retiredKeys, opts.signal);
  const failedKeys = new Set(delRes.errors.map((e) => e.key));
  const purgedKeys = retiredKeys.filter((k) => !failedKeys.has(k));
  if (purgedKeys.length > 0) {
    await pool.query(
      `UPDATE asset_versions SET state = 'purged', updated_at = now()
       WHERE state = 'retired' AND object_key = ANY($1::text[])`,
      [purgedKeys],
    );
  }
  return { retired: retiredKeys.length, purged: purgedKeys.length, failed: failedKeys.size };
}

export async function reapRetiredS3Objects(
  pool: PgPool,
  s3: S3Client,
  opts: { retentionSec?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<{ scanned: number; purged: number; failed: number }> {
  const retentionSec = Math.max(0, Math.trunc(opts.retentionSec ?? DEFAULT_RETIRED_RETENTION_SEC));
  const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 500)));
  const rows = await pool.query<{ object_key: string }>(
    `SELECT object_key
     FROM asset_versions
     WHERE state = 'retired'
       AND updated_at < now() - ($1::int * interval '1 second')
     ORDER BY updated_at ASC
     LIMIT $2`,
    [retentionSec, limit],
  );
  if (rows.rows.length === 0) return { scanned: 0, purged: 0, failed: 0 };
  const keys = rows.rows.map((r) => r.object_key);
  const delRes = await s3.deleteObjects(keys, opts.signal);
  const failedKeys = new Set(delRes.errors.map((e) => e.key));
  const purgedKeys = keys.filter((k) => !failedKeys.has(k));
  if (purgedKeys.length > 0) {
    await pool.query(
      `UPDATE asset_versions SET state = 'purged', updated_at = now()
       WHERE state = 'retired' AND object_key = ANY($1::text[])`,
      [purgedKeys],
    );
  }
  return { scanned: keys.length, purged: purgedKeys.length, failed: failedKeys.size };
}
