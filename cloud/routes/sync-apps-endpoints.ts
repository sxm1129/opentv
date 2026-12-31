import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from 'hono';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import {
  computeCreatorShareMicro, computeSyncManifestDiff, DEFAULT_REVENUE_SHARE_BPS,
  MAX_REVENUE_SHARE_BPS, materializeAppCanvas, sanitizeCanvasForTemplatePublish,
  validateAppFormInputs, validateTemplateInputSchema,
  type AssetManifestEntry, type PublishedTemplateSummary, type TemplateInputField,
  type TemplatePublishStatus, type TemplateVisibility,
} from '../../shared/sync-and-apps.ts';
import type { AssetItem } from '../../shared/types.ts';
import { verifyCsrfToken, type CloudAuthSession } from '../auth/service.ts';
import { type PgPool, type Queryable, withTransaction } from '../db.ts';
import { isTrustedRequestOrigin } from '../gateway-auth.ts';
import { S3Error, type S3Client } from '../storage/s3-client.ts';
import type { PgWorkspaceRegistry } from '../storage/workspace-registry.ts';
import { validateReviewAssetRel } from './studio-endpoints.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 256 * 1024;
const MAX_SYNC_ASSETS = 1000;
const MAX_TEMPLATE_LIST = 100;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CATEGORY_RE = /^[a-z0-9_-]{1,32}$/;
const TEMPLATE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ACTIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.htm', '.html', '.xhtml', '.xht', '.shtml', '.mht', '.mhtml',
  '.svg', '.svgz', '.xml', '.xsl', '.xslt', '.js', '.mjs', '.cjs',
  '.wasm', '.hta', '.htc',
]);
const TEMPLATE_SUMMARY_COLS = `id, slug, workspace_id, title, summary, category, visibility, status, app_mode,
  input_schema_json, cover_asset_rel, revenue_share_bps, run_count::text, created_at, updated_at`;

type ErrorStatus = 400 | 402 | 403 | 404 | 409 | 413 | 500 | 503;

export interface AppRunChargeContext {
  templateId: string;
  authorWorkspaceId: string;
  callerWorkspaceId: string;
  sanitizedCanvas: Record<string, unknown>;
  inputs: Record<string, string | number>;
}

export interface SyncAppsRouteDeps {
  pool: PgPool;
  s3: S3Client;
  apiPrefix?: string;
  trustedOrigins: ReadonlySet<string>;
  registry?: PgWorkspaceRegistry;
  computeAppRunChargeMicro?: (ctx: AppRunChargeContext) => bigint | Promise<bigint>;
}

interface LiveAssetRow { rel: string; sha256: string; size_bytes: string; version_id: string; updated_at: Date; }
interface DedupSourceRow {
  project_id: string; rel: string; version_id: string; object_key: string;
  size_bytes: string; sha256: string; item_json: Partial<AssetItem> | null;
}
interface TemplateSummaryRow {
  id: string; slug: string; workspace_id: string; title: string; summary: string;
  category: string; visibility: TemplateVisibility; status: TemplatePublishStatus;
  app_mode: boolean; input_schema_json: unknown; cover_asset_rel: string | null;
  revenue_share_bps: number; run_count: string; created_at: Date; updated_at: Date;
}

class RouteHttpError extends Error {
  readonly status: ErrorStatus;
  readonly code: string;
  readonly extra?: Record<string, unknown>;
  constructor(status: ErrorStatus, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'RouteHttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const jsonErr = (c: Context, status: ErrorStatus, code: string, error: string, extra?: Record<string, unknown>) =>
  c.json({ error, code, ...extra }, status, NO_STORE);
const isEditorOrAbove = (role: string) => role === 'owner' || role === 'admin' || role === 'editor';
const isOwnerOrAdmin = (role: string) => role === 'owner' || role === 'admin';
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasDisallowedExtension = (rel: string) => ACTIVE_EXTENSIONS.has(path.posix.extname(rel).toLowerCase());
const toObjectRel = (rel: string) => { const s = rel.startsWith('assets/') ? rel.slice(7) : rel; return s || undefined; };
const parseSha256 = (v: unknown) => (typeof v === 'string' && SHA256_RE.test(v.trim()) ? v.trim().toLowerCase() : undefined);
const slugifyTitle = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'template';

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeDecodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    // fail-open: treat malformed percent-encoding as invalid route segment.
    return undefined;
  }
}

function isSafeIdSegment(raw: string, maxLen = 128): boolean {
  return Boolean(raw && raw.length <= maxLen && raw !== '.' && raw !== '..' && !raw.includes('/') && !raw.includes('\\') && !hasControlChar(raw));
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<{ tooLarge: true } | { tooLarge: false; bytes: Buffer }> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) return { tooLarge: true };
  }
  if (!req.body) return { tooLarge: false, bytes: Buffer.alloc(0) };
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // fail-open: cancel oversized stream immediately to cap memory.
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { tooLarge: false, bytes: Buffer.concat(chunks, total) };
}

function parseJsonObject(bytes: Buffer): Record<string, unknown> | undefined {
  if (bytes.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    // fail-open: caller rejects malformed JSON with 400.
    return undefined;
  }
}

async function readJsonBody(c: Context): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const read = await readBoundedBytes(c.req.raw, MAX_BODY_BYTES);
  if (read.tooLarge) return { ok: false, response: jsonErr(c, 413, 'payload_too_large', 'Payload too large') };
  const body = parseJsonObject(read.bytes);
  if (!body) return { ok: false, response: jsonErr(c, 400, 'invalid_json', 'Invalid JSON body') };
  return { ok: true, body };
}

function checkOriginAndCsrf(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession): Response | undefined {
  if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
    return jsonErr(c, 403, 'cross_origin_forbidden', 'Forbidden request source');
  }
  if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
    return jsonErr(c, 403, 'CSRF_INVALID', 'Invalid CSRF token');
  }
  return undefined;
}

function checkMutationGuards(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, minRole: 'editor' | 'admin'): Response | undefined {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  const allowed = minRole === 'admin' ? isOwnerOrAdmin(session.role) : isEditorOrAbove(session.role);
  return allowed ? undefined : jsonErr(c, 403, 'role_forbidden', minRole === 'admin' ? 'Owner or admin role required' : 'Editor role or higher required');
}

async function ensureProjectOwned(db: Queryable, workspaceId: string, projectId: string): Promise<boolean> {
  const res = await db.query<{ project_id: string }>(
    `SELECT project_id FROM projects_index
     WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready') LIMIT 1`,
    [workspaceId, projectId],
  );
  return res.rowCount === 1;
}

async function loadSyncHeader(db: Queryable, workspaceId: string, projectId: string) {
  const res = await db.query<{ sync_revision: string; canvas_sha256: string | null; last_synced_at: Date }>(
    `SELECT sync_revision::text, canvas_sha256, last_synced_at FROM sync_manifests WHERE workspace_id = $1 AND project_id = $2 LIMIT 1`,
    [workspaceId, projectId],
  );
  const row = res.rows[0];
  return row
    ? { syncRevision: Number(row.sync_revision), canvasSha256: row.canvas_sha256, lastSyncedAt: row.last_synced_at.toISOString() }
    : { syncRevision: 0, canvasSha256: null, lastSyncedAt: null };
}

const mapManifestEntry = (row: LiveAssetRow): AssetManifestEntry => ({
  rel: row.rel, sha256: row.sha256.toLowerCase(), sizeBytes: Number(row.size_bytes),
  versionId: row.version_id, updatedAt: row.updated_at.toISOString(),
});

const loadProjectLiveAssets = (db: Queryable, workspaceId: string, projectId: string) =>
  db.query<LiveAssetRow>(
    `SELECT rel, sha256, size_bytes::text, version_id, updated_at
     FROM asset_versions WHERE workspace_id = $1 AND project_id = $2 AND state = 'live' ORDER BY rel ASC`,
    [workspaceId, projectId],
  );

const mapTemplateSummary = (row: TemplateSummaryRow, callerWorkspaceId: string): PublishedTemplateSummary => ({
  id: row.id, slug: row.slug, workspaceId: row.workspace_id, title: row.title,
  summary: row.summary, category: row.category, visibility: row.visibility, status: row.status,
  appMode: row.app_mode,
  inputSchema: Array.isArray(row.input_schema_json) ? row.input_schema_json as TemplateInputField[] : [],
  revenueShareBps: row.revenue_share_bps, runCount: Number(row.run_count), coverAssetRel: row.cover_asset_rel,
  isOwner: row.workspace_id === callerWorkspaceId,
  createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
});

async function handleSyncManifest(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, projectId: string): Promise<Response> {
  if (!(await ensureProjectOwned(deps.pool, session.workspaceId, projectId))) return jsonErr(c, 404, 'project_not_found', 'Project not found');
  const [header, assetsRes] = await Promise.all([
    loadSyncHeader(deps.pool, session.workspaceId, projectId),
    loadProjectLiveAssets(deps.pool, session.workspaceId, projectId),
  ]);
  return c.json({ projectId, ...header, assets: assetsRes.rows.map(mapManifestEntry) }, 200, NO_STORE);
}

async function handleSyncDiff(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, projectId: string): Promise<Response> {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  if (!(await ensureProjectOwned(deps.pool, session.workspaceId, projectId))) return jsonErr(c, 404, 'project_not_found', 'Project not found');
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return parsed.response;
  const rawAssets = parsed.body.assets;
  if (!Array.isArray(rawAssets) || rawAssets.length > MAX_SYNC_ASSETS) {
    return jsonErr(c, 400, 'INVALID_SYNC_ASSETS', `assets must be an array of at most ${MAX_SYNC_ASSETS} items`);
  }
  const localAssets: AssetManifestEntry[] = [];
  const uniqueSha = new Set<string>();
  for (const item of rawAssets) {
    if (!isPlainObject(item)) return jsonErr(c, 400, 'INVALID_SYNC_ASSETS', 'Each asset entry must be an object');
    const rel = validateReviewAssetRel(item.rel);
    if (!rel) return jsonErr(c, 400, 'INVALID_PATH', 'Invalid asset relative path');
    const sha256 = parseSha256(item.sha256);
    if (!sha256) return jsonErr(c, 400, 'INVALID_SHA256', 'sha256 must be a 64-character hex digest');
    if (typeof item.sizeBytes !== 'number' || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0) {
      return jsonErr(c, 400, 'INVALID_SIZE_BYTES', 'sizeBytes must be a non-negative integer');
    }
    uniqueSha.add(sha256);
    localAssets.push({ rel, sha256, sizeBytes: item.sizeBytes });
  }
  const [header, projectRes, wsRes] = await Promise.all([
    loadSyncHeader(deps.pool, session.workspaceId, projectId),
    loadProjectLiveAssets(deps.pool, session.workspaceId, projectId),
    uniqueSha.size > 0
      ? deps.pool.query<LiveAssetRow & { project_id: string }>(
          `SELECT project_id, rel, sha256, size_bytes::text, version_id, updated_at FROM asset_versions
           WHERE workspace_id = $1 AND state = 'live' AND sha256 = ANY($2::text[])
           ORDER BY (project_id = $3) DESC, updated_at DESC`,
          [session.workspaceId, Array.from(uniqueSha), projectId],
        )
      : Promise.resolve({ rows: [] as Array<LiveAssetRow & { project_id: string }> }),
  ]);
  const diff = computeSyncManifestDiff(
    localAssets,
    projectRes.rows.map(mapManifestEntry),
    wsRes.rows.map((row) => ({ ...mapManifestEntry(row), projectId: row.project_id })),
  );
  return c.json({ projectId, syncRevision: header.syncRevision, ...diff }, 200, NO_STORE);
}

async function handleSyncDedup(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, projectId: string): Promise<Response> {
  const guardErr = checkMutationGuards(c, deps, session, 'editor');
  if (guardErr) return guardErr;
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return parsed.response;
  const rel = validateReviewAssetRel(parsed.body.rel);
  if (!rel) return jsonErr(c, 400, 'INVALID_PATH', 'Invalid asset relative path');
  if (hasDisallowedExtension(rel)) return jsonErr(c, 400, 'DISALLOWED_FILE_TYPE', 'Active file extension is forbidden');
  const objectRel = toObjectRel(rel);
  if (!objectRel) return jsonErr(c, 400, 'INVALID_PATH', 'Invalid asset relative path');
  const sha256 = parseSha256(parsed.body.sha256);
  if (!sha256) return jsonErr(c, 400, 'INVALID_SHA256', 'sha256 must be a 64-character hex digest');
  if (!(await ensureProjectOwned(deps.pool, session.workspaceId, projectId))) return jsonErr(c, 404, 'project_not_found', 'Project not found');

  const srcRes = await deps.pool.query<DedupSourceRow>(
    `SELECT project_id, rel, version_id, object_key, size_bytes::text, sha256, item_json
     FROM asset_versions WHERE workspace_id = $1 AND sha256 = $2 AND state = 'live'
     ORDER BY (project_id = $3) DESC, updated_at DESC LIMIT 1`,
    [session.workspaceId, sha256, projectId],
  );
  const src = srcRes.rows[0];
  if (!src) return jsonErr(c, 404, 'DEDUP_SOURCE_NOT_FOUND', 'No matching live asset found in workspace');
  const sizeBytesBig = BigInt(src.size_bytes);
  const sizeBytesNum = Number(src.size_bytes);
  if (!Number.isSafeInteger(sizeBytesNum) || sizeBytesNum < 0) return jsonErr(c, 400, 'INVALID_SOURCE_SIZE', 'Source asset size is invalid');

  const preQuota = await deps.pool.query<{ limit_bytes: string; reserved_bytes: string; used_bytes: string; old_bytes: string }>(
    `SELECT w.storage_limit_bytes::text AS limit_bytes, w.storage_reserved_bytes::text AS reserved_bytes,
            COALESCE((SELECT sum(storage_bytes) FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL), 0)::text AS used_bytes,
            COALESCE((SELECT size_bytes FROM asset_versions WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live' LIMIT 1), 0)::text AS old_bytes
     FROM workspaces w WHERE w.id = $1`,
    [session.workspaceId, projectId, rel],
  );
  const pq = preQuota.rows[0];
  if (!pq) return jsonErr(c, 404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  if (BigInt(pq.used_bytes) + BigInt(pq.reserved_bytes) + sizeBytesBig - BigInt(pq.old_bytes) > BigInt(pq.limit_bytes)) {
    return jsonErr(c, 413, 'STORAGE_QUOTA_EXCEEDED', 'Workspace storage quota exceeded');
  }

  const versionId = `v_${randomBytes(8).toString('hex')}`;
  const destKey = `workspaces/${session.workspaceId}/projects/${projectId}/assets/${objectRel}/${versionId}`;
  const mimeFromItem = typeof src.item_json?.mimeType === 'string' && src.item_json.mimeType.trim()
    ? src.item_json.mimeType.split(';', 1)[0].trim().toLowerCase()
    : 'application/octet-stream';

  let srcObj: Awaited<ReturnType<S3Client['getObjectStream']>>;
  try {
    srcObj = await deps.s3.getObjectStream(src.object_key, { signal: c.req.raw.signal });
  } catch (err) {
    if (err instanceof S3Error && err.status === 404) return jsonErr(c, 404, 'DEDUP_OBJECT_MISSING', 'Source asset object missing');
    throw err;
  }

  const contentType = srcObj.contentType || mimeFromItem;
  try {
    await deps.s3.putObjectStream(destKey, srcObj.stream, sizeBytesNum, contentType, c.req.raw.signal);
  } catch (err) {
    srcObj.stream.destroy();
    // fail-open: best-effort cleanup of partial destination object on copy failure.
    await deps.s3.deleteObject(destKey).catch(() => undefined);
    throw err;
  } finally {
    srcObj.stream.destroy();
  }

  const nextItem: AssetItem = {
    id: `ast_${randomBytes(6).toString('hex')}`, projectId, name: path.posix.basename(rel),
    kind: src.item_json?.kind ?? 'other', relativePath: rel, mimeType: contentType,
    sizeBytes: sizeBytesNum, source: src.item_json?.source ?? 'uploaded', sha256,
    createdAt: new Date().toISOString(),
  };

  try {
    await withTransaction(deps.pool, async (client) => {
      const wsRes = await client.query<{ storage_limit_bytes: string; storage_reserved_bytes: string }>(
        `SELECT storage_limit_bytes::text, storage_reserved_bytes::text FROM workspaces WHERE id = $1 FOR UPDATE`,
        [session.workspaceId],
      );
      const ws = wsRes.rows[0];
      if (!ws) throw new RouteHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      const projRes = await client.query<{ project_id: string }>(
        `SELECT project_id FROM projects_index
         WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready') FOR UPDATE`,
        [session.workspaceId, projectId],
      );
      if (projRes.rowCount !== 1) throw new RouteHttpError(404, 'project_not_found', 'Project not found');
      const oldLive = await client.query<{ size_bytes: string }>(
        `UPDATE asset_versions SET state = 'retired', updated_at = now()
         WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live' RETURNING size_bytes::text`,
        [session.workspaceId, projectId, rel],
      );
      const oldSizeBig = BigInt(oldLive.rows[0]?.size_bytes ?? '0');
      const usedRes = await client.query<{ used: string }>(
        `SELECT COALESCE(sum(storage_bytes), 0)::text AS used FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL`,
        [session.workspaceId],
      );
      if (BigInt(usedRes.rows[0]?.used ?? '0') + BigInt(ws.storage_reserved_bytes) + sizeBytesBig - oldSizeBig > BigInt(ws.storage_limit_bytes)) {
        throw new RouteHttpError(413, 'STORAGE_QUOTA_EXCEEDED', 'Workspace storage quota exceeded');
      }
      await client.query(
        `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'live')`,
        [session.workspaceId, projectId, rel, versionId, destKey, src.size_bytes, sha256, JSON.stringify(nextItem)],
      );
      await client.query(
        `UPDATE projects_index SET storage_bytes = GREATEST(0, storage_bytes + $3), updated_at = now() WHERE workspace_id = $1 AND project_id = $2`,
        [session.workspaceId, projectId, (sizeBytesBig - oldSizeBig).toString()],
      );
    });
  } catch (err) {
    // fail-open: preserve original DB failure while removing orphaned copied object from S3.
    await deps.s3.deleteObject(destKey).catch(() => undefined);
    throw err;
  }
  return c.json({ deduped: true, rel, sha256, sizeBytes: sizeBytesNum, versionId }, 201, NO_STORE);
}

async function handleSyncAck(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, projectId: string): Promise<Response> {
  const guardErr = checkMutationGuards(c, deps, session, 'editor');
  if (guardErr) return guardErr;
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  let expectedRevision: number | undefined;
  if (body.expectedRevision !== undefined) {
    if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
      return jsonErr(c, 400, 'INVALID_EXPECTED_REVISION', 'expectedRevision must be a non-negative integer');
    }
    expectedRevision = body.expectedRevision;
  }
  let canvasSha256: string | null = null;
  if (body.canvasSha256 !== undefined && body.canvasSha256 !== null) {
    const validSha = parseSha256(body.canvasSha256);
    if (!validSha) return jsonErr(c, 400, 'INVALID_SHA256', 'canvasSha256 must be a 64-character hex digest');
    canvasSha256 = validSha;
  }
  let clientId: string | null = null;
  if (body.clientId !== undefined && body.clientId !== null) {
    const trimmed = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    if (!trimmed || trimmed.length > 128 || hasControlChar(trimmed)) {
      return jsonErr(c, 400, 'INVALID_CLIENT_ID', 'clientId must be 1 to 128 printable characters');
    }
    clientId = trimmed;
  }

  const result = await withTransaction(deps.pool, async (client) => {
    const projRes = await client.query<{ project_id: string }>(
      `SELECT project_id FROM projects_index
       WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready') FOR UPDATE`,
      [session.workspaceId, projectId],
    );
    if (projRes.rowCount !== 1) throw new RouteHttpError(404, 'project_not_found', 'Project not found');
    const existing = await client.query<{ sync_revision: string; canvas_sha256: string | null; last_synced_at: Date }>(
      `SELECT sync_revision::text, canvas_sha256, last_synced_at FROM sync_manifests
       WHERE workspace_id = $1 AND project_id = $2 FOR UPDATE`,
      [session.workspaceId, projectId],
    );
    if (existing.rowCount === 0) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new RouteHttpError(409, 'SYNC_REVISION_CONFLICT', 'Sync revision conflict', { currentRevision: 0 });
      }
      const inserted = await client.query<{ sync_revision: string; canvas_sha256: string | null; last_synced_at: Date }>(
        `INSERT INTO sync_manifests (workspace_id, project_id, sync_revision, canvas_sha256, last_synced_at, last_client_id)
         VALUES ($1, $2, 1, $3, now(), $4) RETURNING sync_revision::text, canvas_sha256, last_synced_at`,
        [session.workspaceId, projectId, canvasSha256, clientId],
      );
      return inserted.rows[0];
    }
    const currentRev = Number(existing.rows[0].sync_revision);
    if (expectedRevision !== undefined && expectedRevision !== currentRev) {
      throw new RouteHttpError(409, 'SYNC_REVISION_CONFLICT', 'Sync revision conflict', { currentRevision: currentRev });
    }
    const updated = await client.query<{ sync_revision: string; canvas_sha256: string | null; last_synced_at: Date }>(
      `UPDATE sync_manifests SET sync_revision = sync_revision + 1, canvas_sha256 = COALESCE($3, canvas_sha256),
         last_client_id = COALESCE($4, last_client_id), last_synced_at = now()
       WHERE workspace_id = $1 AND project_id = $2 RETURNING sync_revision::text, canvas_sha256, last_synced_at`,
      [session.workspaceId, projectId, canvasSha256, clientId],
    );
    return updated.rows[0];
  });
  return c.json({
    projectId, syncRevision: Number(result.sync_revision),
    canvasSha256: result.canvas_sha256, lastSyncedAt: result.last_synced_at.toISOString(),
  }, 200, NO_STORE);
}

async function handleListTemplates(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession): Promise<Response> {
  const scopeRaw = c.req.query('scope')?.trim();
  if (scopeRaw && scopeRaw !== 'workspace' && scopeRaw !== 'all') return jsonErr(c, 400, 'INVALID_SCOPE', 'Invalid scope filter');
  const categoryRaw = c.req.query('category')?.trim().toLowerCase();
  if (categoryRaw && !CATEGORY_RE.test(categoryRaw)) return jsonErr(c, 400, 'INVALID_CATEGORY', 'Invalid category filter');
  const appModeRaw = c.req.query('appMode');
  const params: unknown[] = [session.workspaceId];
  const where = [
    `status = 'published'`,
    scopeRaw === 'workspace' ? `workspace_id = $1` : `(visibility = 'public' OR workspace_id = $1)`,
  ];
  if (appModeRaw === '1' || appModeRaw === 'true') where.push('app_mode = true');
  if (categoryRaw) { params.push(categoryRaw); where.push(`category = $${params.length}`); }
  params.push(MAX_TEMPLATE_LIST);
  const res = await deps.pool.query<TemplateSummaryRow>(
    `SELECT ${TEMPLATE_SUMMARY_COLS} FROM published_templates
     WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT $${params.length}`,
    params,
  );
  return c.json({ templates: res.rows.map((row) => mapTemplateSummary(row, session.workspaceId)) }, 200, NO_STORE);
}

async function handleGetTemplate(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, templateId: string): Promise<Response> {
  if (!TEMPLATE_ID_RE.test(templateId)) return jsonErr(c, 404, 'template_not_found', 'Template not found');
  const res = await deps.pool.query<TemplateSummaryRow & { sanitized_canvas_json: Record<string, unknown> }>(
    `SELECT ${TEMPLATE_SUMMARY_COLS}, sanitized_canvas_json FROM published_templates
     WHERE id = $1 AND status <> 'archived'
       AND (workspace_id = $2 OR (visibility = 'public' AND status IN ('published', 'unlisted'))) LIMIT 1`,
    [templateId, session.workspaceId],
  );
  const row = res.rows[0];
  if (!row) return jsonErr(c, 404, 'template_not_found', 'Template not found');
  return c.json({
    template: { ...mapTemplateSummary(row, session.workspaceId), sanitizedCanvas: isPlainObject(row.sanitized_canvas_json) ? row.sanitized_canvas_json : {} },
  }, 200, NO_STORE);
}

async function handlePublishTemplate(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession): Promise<Response> {
  const guardErr = checkMutationGuards(c, deps, session, 'editor');
  if (guardErr) return guardErr;
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 120 || hasControlChar(title)) return jsonErr(c, 400, 'INVALID_TITLE', 'title must be 1 to 120 printable characters');
  const summary = body.summary === undefined ? '' : (typeof body.summary === 'string' ? body.summary.trim() : undefined);
  if (summary === undefined || summary.length > 1000) return jsonErr(c, 400, 'INVALID_SUMMARY', 'summary must be a string up to 1000 characters');
  const category = body.category === undefined ? 'general' : (typeof body.category === 'string' ? body.category.trim().toLowerCase() : '');
  if (!CATEGORY_RE.test(category)) return jsonErr(c, 400, 'INVALID_CATEGORY', 'category must match [a-z0-9_-]{1,32}');
  const visibility = body.visibility === undefined ? 'workspace' : body.visibility;
  if (visibility !== 'workspace' && visibility !== 'public') return jsonErr(c, 400, 'INVALID_VISIBILITY', 'visibility must be workspace or public');
  const appMode = body.appMode === undefined ? false : body.appMode;
  if (typeof appMode !== 'boolean') return jsonErr(c, 400, 'INVALID_APP_MODE', 'appMode must be a boolean');
  let revenueShareBps = DEFAULT_REVENUE_SHARE_BPS;
  if (body.revenueShareBps !== undefined) {
    if (typeof body.revenueShareBps !== 'number' || !Number.isInteger(body.revenueShareBps) || body.revenueShareBps < 0 || body.revenueShareBps > MAX_REVENUE_SHARE_BPS) {
      return jsonErr(c, 400, 'INVALID_REVENUE_SHARE_BPS', `revenueShareBps must be an integer between 0 and ${MAX_REVENUE_SHARE_BPS}`);
    }
    revenueShareBps = body.revenueShareBps;
  }
  let inputSchema: TemplateInputField[] = [];
  if (body.inputSchema !== undefined) {
    const schemaCheck = validateTemplateInputSchema(body.inputSchema);
    if (!schemaCheck.ok) return jsonErr(c, 400, 'INVALID_INPUT_SCHEMA', schemaCheck.error);
    inputSchema = schemaCheck.schema;
  }
  let coverAssetRel: string | null = null;
  if (body.coverAssetRel !== undefined && body.coverAssetRel !== null) {
    const validatedRel = validateReviewAssetRel(body.coverAssetRel);
    if (!validatedRel || hasDisallowedExtension(validatedRel)) return jsonErr(c, 400, 'INVALID_COVER_ASSET_REL', 'Invalid coverAssetRel');
    coverAssetRel = validatedRel;
  }
  if (!isPlainObject(body.canvas)) return jsonErr(c, 400, 'INVALID_CANVAS', 'canvas must be a JSON object');

  const { sanitizedCanvas, strippedCount } = sanitizeCanvasForTemplatePublish(body.canvas);
  const id = `tpl_${randomBytes(8).toString('hex')}`;
  const slug = `${slugifyTitle(title)}-${randomBytes(4).toString('hex')}`;
  const inserted = await deps.pool.query<TemplateSummaryRow>(
    `INSERT INTO published_templates (id, slug, workspace_id, author_user_id, title, summary, category,
       visibility, status, app_mode, sanitized_canvas_json, input_schema_json, cover_asset_rel, revenue_share_bps)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'published', $9, $10::jsonb, $11::jsonb, $12, $13)
     RETURNING ${TEMPLATE_SUMMARY_COLS}`,
    [id, slug, session.workspaceId, session.userId, title, summary, category, visibility, appMode,
      JSON.stringify(sanitizedCanvas), JSON.stringify(inputSchema), coverAssetRel, revenueShareBps],
  );
  return c.json({ template: mapTemplateSummary(inserted.rows[0], session.workspaceId), strippedCount }, 201, NO_STORE);
}

async function handleDeleteTemplate(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, templateId: string): Promise<Response> {
  const guardErr = checkMutationGuards(c, deps, session, 'admin');
  if (guardErr) return guardErr;
  if (!TEMPLATE_ID_RE.test(templateId)) return jsonErr(c, 404, 'template_not_found', 'Template not found');
  const updated = await deps.pool.query<{ id: string }>(
    `UPDATE published_templates SET status = 'archived', updated_at = now()
     WHERE id = $1 AND workspace_id = $2 AND status <> 'archived' RETURNING id`,
    [templateId, session.workspaceId],
  );
  return updated.rowCount === 1 ? c.json({ ok: true, id: templateId }, 200, NO_STORE) : jsonErr(c, 404, 'template_not_found', 'Template not found');
}

async function applyAppRunCharges(
  client: Queryable,
  p: { runId: string; templateId: string; callerWorkspaceId: string; authorWorkspaceId: string; projectId: string | null; chargeMicro: bigint; creatorShareMicro: bigint },
): Promise<void> {
  const creditAuthor = p.creatorShareMicro > 0n && p.authorWorkspaceId !== p.callerWorkspaceId;
  const lockIds = creditAuthor ? [p.callerWorkspaceId, p.authorWorkspaceId].sort() : [p.callerWorkspaceId];
  const balances = new Map<string, bigint>();
  for (const wsId of lockIds) {
    const qRes = await client.query<{ balance_micro: string }>(`SELECT balance_micro::text FROM workspace_quotas WHERE workspace_id = $1 FOR UPDATE`, [wsId]);
    if (!qRes.rows[0]) {
      throw wsId === p.callerWorkspaceId
        ? new RouteHttpError(402, 'INSUFFICIENT_BALANCE', 'Insufficient workspace balance')
        : new RouteHttpError(500, 'AUTHOR_QUOTA_MISSING', 'Author workspace quota not found');
    }
    balances.set(wsId, BigInt(qRes.rows[0].balance_micro));
  }
  const callerBalance = balances.get(p.callerWorkspaceId) ?? 0n;
  if (callerBalance < p.chargeMicro) throw new RouteHttpError(402, 'INSUFFICIENT_BALANCE', 'Insufficient workspace balance');
  const nextCaller = callerBalance - p.chargeMicro;
  await client.query(`UPDATE workspace_quotas SET balance_micro = $2, updated_at = now() WHERE workspace_id = $1`, [p.callerWorkspaceId, nextCaller.toString()]);
  await client.query(
    `INSERT INTO quota_ledger (workspace_id, entry_type, delta_balance, delta_reserved, overshoot_micro, balance_after, idempotency_key, project_id, meta_json)
     VALUES ($1, 'ADJUST', $2, 0, 0, $3, $4, $5, $6::jsonb)`,
    [p.callerWorkspaceId, (-p.chargeMicro).toString(), nextCaller.toString(), `app-run:${p.runId}`, p.projectId,
      JSON.stringify({ source: 'template_app_run', templateId: p.templateId, runId: p.runId, authorWorkspaceId: p.authorWorkspaceId })],
  );
  if (creditAuthor) {
    const nextAuthor = (balances.get(p.authorWorkspaceId) ?? 0n) + p.creatorShareMicro;
    await client.query(`UPDATE workspace_quotas SET balance_micro = $2, updated_at = now() WHERE workspace_id = $1`, [p.authorWorkspaceId, nextAuthor.toString()]);
    await client.query(
      `INSERT INTO quota_ledger (workspace_id, entry_type, delta_balance, delta_reserved, overshoot_micro, balance_after, idempotency_key, meta_json)
       VALUES ($1, 'ADJUST', $2, 0, 0, $3, $4, $5::jsonb)`,
      [p.authorWorkspaceId, p.creatorShareMicro.toString(), nextAuthor.toString(), `app-share:${p.runId}`,
        JSON.stringify({ source: 'template_app_share', templateId: p.templateId, runId: p.runId, callerWorkspaceId: p.callerWorkspaceId })],
    );
  }
}

function buildDraftProjectDocs(projectId: string, canvasId: string, templateId: string, title: string, materializedCanvas: Record<string, unknown>) {
  const nowIso = new Date().toISOString();
  const nodes = Array.isArray(materializedCanvas.nodes) ? materializedCanvas.nodes : [];
  const edges = Array.isArray(materializedCanvas.edges) ? materializedCanvas.edges : [];
  const viewport = isPlainObject(materializedCanvas.viewport) ? materializedCanvas.viewport : { x: 0, y: 0, zoom: 1 };
  const canvasDoc: Record<string, unknown> = { ...materializedCanvas, schemaVersion: 1, id: canvasId, projectId, name: 'Main', nodes, edges, viewport, revision: 'rev_1', createdAt: nowIso, updatedAt: nowIso };
  const projectDoc: Record<string, unknown> = {
    schemaVersion: 1, id: projectId, name: title.trim() || 'AI App Draft', kind: 'custom', rootDir: '', linkedExternal: false, aspectRatio: '16:9', activeCanvasId: canvasId,
    canvases: [{ id: canvasId, name: 'Main', file: `canvases/${canvasId}.json`, order: 0, nodeCount: nodes.length, updatedAt: nowIso }],
    totalCostUsd: 0, sourceTemplateId: templateId, createdAt: nowIso, updatedAt: nowIso,
  };
  return { projectDoc, canvasDoc };
}

async function writeDraftProjectFiles(
  registry: PgWorkspaceRegistry, workspaceId: string, projectId: string, canvasId: string,
  projectDoc: Record<string, unknown>, canvasDoc: Record<string, unknown>,
): Promise<void> {
  const wsRoot = path.resolve(registry.managedProjectsRoot(workspaceId));
  const projectDir = path.resolve(wsRoot, projectId);
  const rel = path.relative(wsRoot, projectDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new RouteHttpError(500, 'INVALID_PROJECT_PATH', 'Invalid draft project directory');
  const canvasesDir = path.join(projectDir, 'canvases');
  const tag = randomBytes(4).toString('hex');
  const projectTmp = path.join(projectDir, `.project.json.tmp-${tag}`);
  const canvasTmp = path.join(canvasesDir, `.${canvasId}.json.tmp-${tag}`);
  try {
    await mkdir(canvasesDir, { recursive: true });
    await writeFile(projectTmp, JSON.stringify(projectDoc, null, 2), 'utf8');
    await writeFile(canvasTmp, JSON.stringify(canvasDoc, null, 2), 'utf8');
    await rename(canvasTmp, path.join(canvasesDir, `${canvasId}.json`));
    await rename(projectTmp, path.join(projectDir, 'project.json'));
  } catch (err) {
    // fail-open: clean up temp files and partial project directory after disk write failure.
    await rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function handleRunTemplateApp(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, templateId: string): Promise<Response> {
  const guardErr = checkMutationGuards(c, deps, session, 'editor');
  if (guardErr) return guardErr;
  if (!TEMPLATE_ID_RE.test(templateId)) return jsonErr(c, 404, 'template_not_found', 'Template not found');
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  let projectId: string | null = null;
  if (body.projectId !== undefined && body.projectId !== null) {
    if (typeof body.projectId !== 'string' || !isSafeIdSegment(body.projectId.trim())) return jsonErr(c, 400, 'invalid_project_id', 'Invalid projectId');
    projectId = body.projectId.trim();
    if (!(await ensureProjectOwned(deps.pool, session.workspaceId, projectId))) return jsonErr(c, 404, 'project_not_found', 'Project not found');
  }
  if (body.createProject !== undefined && typeof body.createProject !== 'boolean') return jsonErr(c, 400, 'INVALID_CREATE_PROJECT', 'createProject must be a boolean');
  const rawInputs = body.inputs === undefined ? {} : body.inputs;
  if (!isPlainObject(rawInputs)) return jsonErr(c, 400, 'INVALID_APP_INPUTS', 'inputs must be a JSON object');
  const shouldCreateProject = projectId === null && body.createProject !== false;

  const txOut = await withTransaction(deps.pool, async (client) => {
    const tplRes = await client.query<{ id: string; author_workspace_id: string; title: string; sanitized_canvas_json: Record<string, unknown>; input_schema_json: unknown; revenue_share_bps: number }>(
      `SELECT id, workspace_id AS author_workspace_id, title, sanitized_canvas_json, input_schema_json, revenue_share_bps
       FROM published_templates WHERE id = $1 AND status <> 'archived'
         AND (workspace_id = $2 OR (visibility = 'public' AND status IN ('published', 'unlisted'))) FOR UPDATE`,
      [templateId, session.workspaceId],
    );
    const tpl = tplRes.rows[0];
    if (!tpl) throw new RouteHttpError(404, 'template_not_found', 'Template not found');
    const schema = Array.isArray(tpl.input_schema_json) ? tpl.input_schema_json as TemplateInputField[] : [];
    const validated = validateAppFormInputs(schema, rawInputs);
    if (!validated.ok) throw new RouteHttpError(400, 'INVALID_APP_INPUTS', validated.error, validated.fieldKey ? { fieldKey: validated.fieldKey } : undefined);
    const baseCanvas = isPlainObject(tpl.sanitized_canvas_json) ? tpl.sanitized_canvas_json : {};
    const materializedCanvas = materializeAppCanvas(baseCanvas, schema, validated.values);
    // Server-authoritative: never trust client-supplied chargeMicro.
    const chargeMicro = deps.computeAppRunChargeMicro
      ? await deps.computeAppRunChargeMicro({ templateId: tpl.id, authorWorkspaceId: tpl.author_workspace_id, callerWorkspaceId: session.workspaceId, sanitizedCanvas: baseCanvas, inputs: validated.values })
      : 0n;
    if (typeof chargeMicro !== 'bigint' || chargeMicro < 0n) throw new RouteHttpError(500, 'INVALID_APP_CHARGE', 'Computed app run charge must be a non-negative bigint');
    const creatorShareMicro = tpl.author_workspace_id === session.workspaceId ? 0n : computeCreatorShareMicro(chargeMicro, tpl.revenue_share_bps);
    const runId = `run_${randomBytes(8).toString('hex')}`;
    const createdProjectId = shouldCreateProject ? `proj_${randomBytes(6).toString('hex')}` : null;
    const canvasId = createdProjectId ? 'canvas-main' : null;
    const targetProjectId = createdProjectId ?? projectId;

    if (chargeMicro > 0n) {
      await applyAppRunCharges(client, { runId, templateId: tpl.id, callerWorkspaceId: session.workspaceId, authorWorkspaceId: tpl.author_workspace_id, projectId: targetProjectId, chargeMicro, creatorShareMicro });
    }
    const draftDocs = createdProjectId && canvasId ? buildDraftProjectDocs(createdProjectId, canvasId, tpl.id, tpl.title, materializedCanvas) : undefined;
    if (createdProjectId && canvasId && draftDocs) {
      await client.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, name, storage_bytes, publication) VALUES ($1, $2, $3, $4, 0, 'ready')`, [createdProjectId, session.workspaceId, session.userId, String(draftDocs.projectDoc.name)]);
      await client.query(
        `INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json, updated_at)
         VALUES ($1, $2, 'project', 'project', $3::jsonb, now()), ($1, $2, 'canvas', $4, $5::jsonb, now())`,
        [session.workspaceId, createdProjectId, JSON.stringify(draftDocs.projectDoc), canvasId, JSON.stringify(draftDocs.canvasDoc)],
      );
    }
    const inserted = await client.query<{ created_at: Date }>(
      `INSERT INTO template_app_runs (id, template_id, caller_workspace_id, caller_user_id, project_id, inputs_json, status, charge_micro, creator_share_micro)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'completed', $7, $8) RETURNING created_at`,
      [runId, tpl.id, session.workspaceId, session.userId, targetProjectId, JSON.stringify(validated.values), chargeMicro.toString(), creatorShareMicro.toString()],
    );
    await client.query(`UPDATE published_templates SET run_count = run_count + 1, updated_at = now() WHERE id = $1`, [tpl.id]);
    return {
      createdProjectId, canvasId, draftDocs,
      body: {
        run: { id: runId, templateId: tpl.id, projectId: targetProjectId, status: 'completed' as const, chargeMicro: chargeMicro.toString(), creatorShareMicro: creatorShareMicro.toString(), createdAt: inserted.rows[0].created_at.toISOString() },
        materializedCanvas,
        ...(createdProjectId && canvasId ? { createdProjectId, canvasId } : {}),
      },
    };
  });
  if (txOut.createdProjectId && txOut.canvasId && txOut.draftDocs && deps.registry) {
    await writeDraftProjectFiles(deps.registry, session.workspaceId, txOut.createdProjectId, txOut.canvasId, txOut.draftDocs.projectDoc, txOut.draftDocs.canvasDoc);
  }
  return c.json(txOut.body, 201, NO_STORE);
}

export async function handleSyncAppsCloudRoute(c: Context, deps: SyncAppsRouteDeps, session: CloudAuthSession, pathname: string): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice((deps.apiPrefix ?? standaloneApiPrefix).length);
  try {
    const syncMatch = /^\/cloud\/projects\/([^/]+)\/sync\/(manifest|diff|dedup|ack)$/.exec(rel);
    if (syncMatch) {
      const projectId = safeDecodeSegment(syncMatch[1]);
      if (!projectId || !isSafeIdSegment(projectId)) return jsonErr(c, 400, 'invalid_project_id', 'Invalid project id');
      const action = syncMatch[2];
      if (action === 'manifest' && method === 'GET') return await handleSyncManifest(c, deps, session, projectId);
      if (action === 'diff' && method === 'POST') return await handleSyncDiff(c, deps, session, projectId);
      if (action === 'dedup' && method === 'POST') return await handleSyncDedup(c, deps, session, projectId);
      if (action === 'ack' && method === 'POST') return await handleSyncAck(c, deps, session, projectId);
      return jsonErr(c, 404, 'route_not_found', 'Route not found');
    }
    if (rel === '/cloud/templates') {
      if (method === 'GET') return await handleListTemplates(c, deps, session);
      if (method === 'POST') return await handlePublishTemplate(c, deps, session);
      return jsonErr(c, 404, 'route_not_found', 'Route not found');
    }
    const runMatch = /^\/cloud\/templates\/([^/]+)\/run$/.exec(rel);
    if (runMatch && method === 'POST') {
      const templateId = safeDecodeSegment(runMatch[1]);
      return templateId ? await handleRunTemplateApp(c, deps, session, templateId) : jsonErr(c, 404, 'template_not_found', 'Template not found');
    }
    const tplMatch = /^\/cloud\/templates\/([^/]+)$/.exec(rel);
    if (tplMatch) {
      const templateId = safeDecodeSegment(tplMatch[1]);
      if (!templateId) return jsonErr(c, 404, 'template_not_found', 'Template not found');
      if (method === 'GET') return await handleGetTemplate(c, deps, session, templateId);
      if (method === 'DELETE') return await handleDeleteTemplate(c, deps, session, templateId);
    }
    return jsonErr(c, 404, 'route_not_found', 'Route not found');
  } catch (err) {
    if (err instanceof RouteHttpError) return jsonErr(c, err.status, err.code, err.message, err.extra);
    throw err;
  }
}
