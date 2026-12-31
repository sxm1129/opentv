import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from 'hono';
import {
  hashPassword,
  sha256Hex,
  verifyCsrfToken,
  verifyPassword,
  type CloudAuthSession,
} from '../auth/service.ts';
import type { PgPool } from '../db.ts';
import { isTrustedRequestOrigin, type SlidingWindowLimiter } from '../gateway-auth.ts';
import type { S3Client } from '../storage/s3-client.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_STUDIO_BODY_BYTES = 32 * 1024;
const MAX_COMMENT_BODY_BYTES = 16 * 1024;
const MAX_ENTITY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ENTITY_KIND_RE = /^[a-z0-9_-]{1,32}$/;
const ALLOWED_PUBLIC_STATUSES = new Set(['approved', 'changes_requested', 'in_review']);
const MAX_TIMECODE_MS = 86_400_000;
const MAX_REVIEW_EXPIRY_HOURS = 24 * 365;
const MAX_COMMENT_CHARS = 2000;
const MAX_ENTITY_REF_ASSETS = 24;
const MAX_ENTITY_REF_JSON_BYTES = 16 * 1024;
const MAX_ANNOTATION_JSON_BYTES = 8 * 1024;
const REVIEW_MEDIA_TTL_SEC = 900;
const MAX_REVIEW_MEDIA_TTL_SEC = 3600;
const RANGE_HEADER_RE = /^bytes=(?:\d+-\d*|\d*-\d+)$/;

export interface StudioRouteDeps {
  pool: PgPool;
  apiPrefix: string;
  trustedOrigins: ReadonlySet<string>;
  reviewLimiter: SlidingWindowLimiter;
  getClientIp: (c: Context) => string;
  s3?: S3Client;
  mediaSigningSecret?: string;
}

function deriveMediaSigningKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('opentv-review-media-v1', 'utf8').digest();
}

export function signReviewMediaGrant(
  secret: string,
  input: { reviewId: string; tokenSha256: string; passwordHash: string | null; expSec: number },
): string {
  const key = deriveMediaSigningKey(secret);
  const payload = `${input.reviewId}\n${input.tokenSha256}\n${input.passwordHash ?? ''}\n${input.expSec}`;
  return createHmac('sha256', key).update(payload, 'utf8').digest('base64url');
}

export function verifyReviewMediaGrant(
  secret: string,
  input: { reviewId: string; tokenSha256: string; passwordHash: string | null; expRaw: string; sigRaw: string; nowSec?: number },
): boolean {
  if (!/^[1-9]\d{0,11}$/.test(input.expRaw) || !/^[A-Za-z0-9_-]{43}$/.test(input.sigRaw)) return false;
  const expSec = Number(input.expRaw);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec || expSec > nowSec + MAX_REVIEW_MEDIA_TTL_SEC) return false;
  const expected = signReviewMediaGrant(secret, {
    reviewId: input.reviewId,
    tokenSha256: input.tokenSha256,
    passwordHash: input.passwordHash,
    expSec,
  });
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(input.sigRaw, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function buildContentDisposition(rawFilename: string): string {
  const base = path.posix.basename(rawFilename).replace(/[\r\n"]/g, '_').slice(0, 120) || 'review-video';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

function isEditorOrAbove(role: string): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

function safeDecodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    // fail-open: treat malformed percent-encoding as invalid route segment.
    return undefined;
  }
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
    const parsed = JSON.parse(bytes.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    // fail-open: caller rejects malformed JSON with 400.
    return undefined;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateReviewAssetRel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  if (trimmed.includes('\\') || trimmed.includes('//') || trimmed.includes('://')) return undefined;
  if (trimmed.includes('?') || trimmed.includes('#') || hasControlChar(trimmed)) return undefined;
  if (trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:/.test(trimmed)) return undefined;
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return undefined;
  return trimmed;
}

function mapEntityRow(row: {
  id: string;
  kind: string;
  name: string;
  description: string;
  reference_assets_json: unknown;
  voice_id: string | null;
  prompt_anchor: string;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    referenceAssets: Array.isArray(row.reference_assets_json) ? row.reference_assets_json : [],
    voiceId: row.voice_id,
    promptAnchor: row.prompt_anchor,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function validateEntityFields(body: Record<string, unknown>, partial: boolean): { ok: true; data: {
  kind?: string; name?: string; description?: string; referenceAssets?: unknown[]; voiceId?: string | null; promptAnchor?: string;
} } | { ok: false; code: string; message: string } {
  const data: {
    kind?: string; name?: string; description?: string; referenceAssets?: unknown[]; voiceId?: string | null; promptAnchor?: string;
  } = {};
  if (!partial || body.kind !== undefined) {
    const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
    if (!ENTITY_KIND_RE.test(kind)) {
      return { ok: false, code: 'INVALID_ENTITY_KIND', message: 'kind must match [a-z0-9_-]{1,32}' };
    }
    data.kind = kind;
  }
  if (!partial || body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) {
      return { ok: false, code: 'INVALID_ENTITY_NAME', message: 'name must be 1 to 120 characters' };
    }
    data.name = name;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 4000) {
      return { ok: false, code: 'INVALID_ENTITY_DESCRIPTION', message: 'description must be at most 4000 characters' };
    }
    data.description = body.description;
  } else if (!partial) {
    data.description = '';
  }
  if (body.referenceAssets !== undefined) {
    if (!Array.isArray(body.referenceAssets) || body.referenceAssets.length > MAX_ENTITY_REF_ASSETS) {
      return { ok: false, code: 'INVALID_REFERENCE_ASSETS', message: `referenceAssets must be an array of at most ${MAX_ENTITY_REF_ASSETS} items` };
    }
    if (Buffer.byteLength(JSON.stringify(body.referenceAssets), 'utf8') > MAX_ENTITY_REF_JSON_BYTES) {
      return { ok: false, code: 'INVALID_REFERENCE_ASSETS', message: 'referenceAssets payload too large' };
    }
    data.referenceAssets = body.referenceAssets;
  } else if (!partial) {
    data.referenceAssets = [];
  }
  if (body.voiceId !== undefined) {
    if (body.voiceId === null) {
      data.voiceId = null;
    } else if (typeof body.voiceId === 'string' && body.voiceId.trim().length <= 128) {
      data.voiceId = body.voiceId.trim() || null;
    } else {
      return { ok: false, code: 'INVALID_VOICE_ID', message: 'voiceId must be a string up to 128 characters or null' };
    }
  } else if (!partial) {
    data.voiceId = null;
  }
  if (body.promptAnchor !== undefined) {
    if (typeof body.promptAnchor !== 'string' || body.promptAnchor.length > 2000) {
      return { ok: false, code: 'INVALID_PROMPT_ANCHOR', message: 'promptAnchor must be at most 2000 characters' };
    }
    data.promptAnchor = body.promptAnchor;
  } else if (!partial) {
    data.promptAnchor = '';
  }
  return { ok: true, data };
}

function checkMutationGuards(c: Context, deps: StudioRouteDeps, session: CloudAuthSession): Response | undefined {
  if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
    return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
  }
  if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
    return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, NO_STORE);
  }
  if (!isEditorOrAbove(session.role)) {
    return c.json({ error: 'Editor role or higher required', code: 'role_forbidden' }, 403, NO_STORE);
  }
  return undefined;
}

export async function handleStudioCloudRoute(
  c: Context,
  deps: StudioRouteDeps,
  session: CloudAuthSession,
  pathname: string,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice(deps.apiPrefix.length);

  if (rel === '/cloud/series-entities' && method === 'GET') {
    const kind = c.req.query('kind')?.trim().toLowerCase();
    const res = kind && ENTITY_KIND_RE.test(kind)
      ? await deps.pool.query(
          `SELECT id, kind, name, description, reference_assets_json, voice_id, prompt_anchor, updated_by, created_at, updated_at
           FROM workspace_entities WHERE workspace_id = $1 AND kind = $2 ORDER BY updated_at DESC, id ASC`,
          [session.workspaceId, kind],
        )
      : await deps.pool.query(
          `SELECT id, kind, name, description, reference_assets_json, voice_id, prompt_anchor, updated_by, created_at, updated_at
           FROM workspace_entities WHERE workspace_id = $1 ORDER BY updated_at DESC, id ASC`,
          [session.workspaceId],
        );
    return c.json({ entities: res.rows.map((r) => mapEntityRow(r as Parameters<typeof mapEntityRow>[0])) }, 200, NO_STORE);
  }

  if (rel === '/cloud/series-entities' && method === 'POST') {
    const denied = checkMutationGuards(c, deps, session);
    if (denied) return denied;
    const read = await readBoundedBytes(c.req.raw, MAX_STUDIO_BODY_BYTES);
    if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
    const body = parseJsonObject(read.bytes);
    if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
    const validated = validateEntityFields(body, false);
    if (!validated.ok) return c.json({ error: validated.message, code: validated.code }, 400, NO_STORE);
    const rawId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `ent_${randomBytes(8).toString('hex')}`;
    if (!MAX_ENTITY_ID_RE.test(rawId)) {
      return c.json({ error: 'Invalid entity id', code: 'INVALID_ENTITY_ID' }, 400, NO_STORE);
    }
    try {
      const inserted = await deps.pool.query(
        `INSERT INTO workspace_entities (
           workspace_id, id, kind, name, description, reference_assets_json, voice_id, prompt_anchor, updated_by
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
         RETURNING id, kind, name, description, reference_assets_json, voice_id, prompt_anchor, updated_by, created_at, updated_at`,
        [
          session.workspaceId,
          rawId,
          validated.data.kind,
          validated.data.name,
          validated.data.description ?? '',
          JSON.stringify(validated.data.referenceAssets ?? []),
          validated.data.voiceId ?? null,
          validated.data.promptAnchor ?? '',
          session.userId,
        ],
      );
      return c.json({ entity: mapEntityRow(inserted.rows[0] as Parameters<typeof mapEntityRow>[0]) }, 201, NO_STORE);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === '23505') {
        return c.json({ error: 'Entity id already exists in workspace', code: 'ENTITY_CONFLICT' }, 409, NO_STORE);
      }
      throw err;
    }
  }

  const entityMatch = /^\/cloud\/series-entities\/([^/]+)$/.exec(rel);
  if (entityMatch) {
    const denied = checkMutationGuards(c, deps, session);
    if (denied) return denied;
    const entityId = safeDecodeSegment(entityMatch[1]);
    if (!entityId || !MAX_ENTITY_ID_RE.test(entityId)) {
      return c.json({ error: 'Invalid entity id', code: 'INVALID_ENTITY_ID' }, 400, NO_STORE);
    }
    if (method === 'PUT') {
      const read = await readBoundedBytes(c.req.raw, MAX_STUDIO_BODY_BYTES);
      if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
      const body = parseJsonObject(read.bytes);
      if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
      const validated = validateEntityFields(body, true);
      if (!validated.ok) return c.json({ error: validated.message, code: validated.code }, 400, NO_STORE);
      const d = validated.data;
      const updated = await deps.pool.query(
        `UPDATE workspace_entities
         SET kind = COALESCE($3, kind),
             name = COALESCE($4, name),
             description = COALESCE($5, description),
             reference_assets_json = COALESCE($6::jsonb, reference_assets_json),
             voice_id = CASE WHEN $7::boolean THEN $8 ELSE voice_id END,
             prompt_anchor = COALESCE($9, prompt_anchor),
             updated_by = $10,
             updated_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING id, kind, name, description, reference_assets_json, voice_id, prompt_anchor, updated_by, created_at, updated_at`,
        [
          session.workspaceId,
          entityId,
          d.kind ?? null,
          d.name ?? null,
          d.description ?? null,
          d.referenceAssets !== undefined ? JSON.stringify(d.referenceAssets) : null,
          d.voiceId !== undefined,
          d.voiceId ?? null,
          d.promptAnchor ?? null,
          session.userId,
        ],
      );
      if (!updated.rows[0]) return c.json({ error: 'Entity not found', code: 'ENTITY_NOT_FOUND' }, 404, NO_STORE);
      return c.json({ entity: mapEntityRow(updated.rows[0] as Parameters<typeof mapEntityRow>[0]) }, 200, NO_STORE);
    }
    if (method === 'DELETE') {
      const deleted = await deps.pool.query(
        `DELETE FROM workspace_entities WHERE workspace_id = $1 AND id = $2 RETURNING id`,
        [session.workspaceId, entityId],
      );
      if (!deleted.rows[0]) return c.json({ error: 'Entity not found', code: 'ENTITY_NOT_FOUND' }, 404, NO_STORE);
      return c.json({ ok: true, id: entityId }, 200, NO_STORE);
    }
  }

  const reviewsMatch = /^\/cloud\/projects\/([^/]+)\/reviews$/.exec(rel);
  if (reviewsMatch) {
    const projectId = safeDecodeSegment(reviewsMatch[1]);
    if (!projectId) return c.json({ error: 'Invalid project id', code: 'INVALID_PROJECT_ID' }, 400, NO_STORE);
    if (method === 'GET') {
      const owned = await deps.pool.query(
        `SELECT 1 FROM projects_index WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL LIMIT 1`,
        [session.workspaceId, projectId],
      );
      if (owned.rowCount === 0) return c.json({ error: 'Project not found', code: 'PROJECT_NOT_FOUND' }, 404, NO_STORE);
      const res = await deps.pool.query<{
        id: string; project_id: string; title: string; asset_rel: string; password_hash: string | null;
        allow_download: boolean; status: string; expires_at: Date | null; created_at: Date;
      }>(
        `SELECT id, project_id, title, asset_rel, password_hash, allow_download, status, expires_at, created_at
         FROM review_links
         WHERE workspace_id = $1 AND project_id = $2 AND revoked_at IS NULL
         ORDER BY created_at DESC`,
        [session.workspaceId, projectId],
      );
      return c.json({
        reviews: res.rows.map((r) => ({
          id: r.id, projectId: r.project_id, title: r.title, assetRel: r.asset_rel,
          hasPassword: Boolean(r.password_hash), allowDownload: r.allow_download,
          status: r.status, expiresAt: r.expires_at?.toISOString() ?? null, createdAt: r.created_at.toISOString(),
        })),
      }, 200, NO_STORE);
    }
    if (method === 'POST') {
      const denied = checkMutationGuards(c, deps, session);
      if (denied) return denied;
      const owned = await deps.pool.query(
        `SELECT 1 FROM projects_index WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL LIMIT 1`,
        [session.workspaceId, projectId],
      );
      if (owned.rowCount === 0) return c.json({ error: 'Project not found', code: 'PROJECT_NOT_FOUND' }, 404, NO_STORE);
      const read = await readBoundedBytes(c.req.raw, MAX_STUDIO_BODY_BYTES);
      if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
      const body = parseJsonObject(read.bytes);
      if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title || title.length > 160) {
        return c.json({ error: 'title must be 1 to 160 characters', code: 'INVALID_REVIEW_TITLE' }, 400, NO_STORE);
      }
      const assetRel = validateReviewAssetRel(body.assetRel);
      if (!assetRel) {
        return c.json({ error: 'Invalid assetRel path', code: 'INVALID_ASSET_REL' }, 400, NO_STORE);
      }
      let passwordHash: string | null = null;
      if (body.password !== undefined && body.password !== null && body.password !== '') {
        if (typeof body.password !== 'string' || body.password.length < 4 || body.password.length > 256) {
          return c.json({ error: 'Review password must be 4 to 256 characters', code: 'INVALID_REVIEW_PASSWORD' }, 400, NO_STORE);
        }
        passwordHash = await hashPassword(body.password);
      }
      let expiresAt: Date | null = null;
      if (body.expiresInHours !== undefined && body.expiresInHours !== null) {
        if (typeof body.expiresInHours !== 'number' || !Number.isFinite(body.expiresInHours) || body.expiresInHours <= 0 || body.expiresInHours > MAX_REVIEW_EXPIRY_HOURS) {
          return c.json({ error: 'Invalid expiresInHours', code: 'INVALID_REVIEW_EXPIRY' }, 400, NO_STORE);
        }
        expiresAt = new Date(Date.now() + Math.floor(body.expiresInHours * 3_600_000));
      }
      const allowDownload = Boolean(body.allowDownload);
      const id = `rev_${randomBytes(8).toString('hex')}`;
      const rawToken = `rvt_${randomBytes(24).toString('base64url')}`;
      const tokenHash = sha256Hex(rawToken);
      const inserted = await deps.pool.query<{ created_at: Date }>(
        `INSERT INTO review_links (
           id, token_sha256, workspace_id, project_id, title, asset_rel, password_hash, allow_download, status, expires_at, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'in_review', $9, $10)
         RETURNING created_at`,
        [id, tokenHash, session.workspaceId, projectId, title, assetRel, passwordHash, allowDownload, expiresAt, session.userId],
      );
      return c.json({
        review: {
          id,
          projectId,
          title,
          assetRel,
          hasPassword: Boolean(passwordHash),
          passwordProtected: Boolean(passwordHash),
          allowDownload,
          status: 'in_review',
          expiresAt: expiresAt?.toISOString() ?? null,
          createdAt: inserted.rows[0].created_at.toISOString(),
        },
        token: rawToken,
        shareUrl: `/review/${encodeURIComponent(rawToken)}`,
      }, 201, NO_STORE);
    }
  }

  const reviewDelMatch = /^\/cloud\/projects\/([^/]+)\/reviews\/([^/]+)$/.exec(rel);
  if (reviewDelMatch && method === 'DELETE') {
    const denied = checkMutationGuards(c, deps, session);
    if (denied) return denied;
    const projectId = safeDecodeSegment(reviewDelMatch[1]);
    const reviewId = safeDecodeSegment(reviewDelMatch[2]);
    if (!projectId || !reviewId) return c.json({ error: 'Invalid route parameter', code: 'INVALID_PARAM' }, 400, NO_STORE);
    const revoked = await deps.pool.query(
      `UPDATE review_links SET revoked_at = now()
       WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND revoked_at IS NULL
       RETURNING id`,
      [reviewId, session.workspaceId, projectId],
    );
    if (!revoked.rows[0]) return c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE);
    return c.json({ ok: true, id: reviewId }, 200, NO_STORE);
  }

  return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
}

interface ActiveReviewRow {
  id: string;
  workspace_id: string;
  project_id: string;
  title: string;
  asset_rel: string;
  password_hash: string | null;
  allow_download: boolean;
  status: string;
  expires_at: Date | null;
  created_at: Date;
}

async function resolveActiveReview(
  c: Context,
  deps: StudioRouteDeps,
  rawToken: string,
  options?: { requirePasswordHeader?: boolean },
): Promise<{ ok: true; row: ActiveReviewRow; tokenSha256: string } | { ok: false; response: Response }> {
  if (!rawToken || rawToken.length > 200) {
    return { ok: false, response: c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE) };
  }
  const tokenSha256 = sha256Hex(rawToken);
  const res = await deps.pool.query<ActiveReviewRow>(
    `SELECT id, workspace_id, project_id, title, asset_rel, password_hash, allow_download, status, expires_at, created_at
     FROM review_links
     WHERE token_sha256 = $1
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     LIMIT 1`,
    [tokenSha256],
  );
  const row = res.rows[0];
  if (!row) {
    return { ok: false, response: c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE) };
  }
  if (options?.requirePasswordHeader !== false && row.password_hash) {
    const provided = c.req.raw.headers.get('x-review-password') ?? '';
    if (!provided || provided.length > 256 || !(await verifyPassword(provided, row.password_hash))) {
      return { ok: false, response: c.json({ error: 'Review password required', code: 'REVIEW_PASSWORD_REQUIRED' }, 401, NO_STORE) };
    }
  }
  return { ok: true, row, tokenSha256 };
}

export async function handlePublicReviewRoute(
  c: Context,
  deps: StudioRouteDeps,
  pathname: string,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice(deps.apiPrefix.length);
  const ip = deps.getClientIp(c);
  const isRead = method === 'GET' || method === 'HEAD';
  if (!deps.reviewLimiter.allow(`pubrev:${isRead ? 'r' : 'w'}:${ip}`, isRead ? 60 : 20, 60_000)) {
    return c.json({ error: 'Too many requests', code: 'RATE_LIMITED' }, 429, NO_STORE);
  }

  const mediaMatch = /^\/cloud\/public\/reviews\/([^/]+)\/media$/.exec(rel);
  if (mediaMatch && (method === 'GET' || method === 'HEAD')) {
    if (!deps.s3) return c.json({ error: 'Review media unavailable', code: 'media_unavailable' }, 503, NO_STORE);
    const rawToken = safeDecodeSegment(mediaMatch[1]);
    if (!rawToken) return c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE);
    const resolved = await resolveActiveReview(c, deps, rawToken, { requirePasswordHeader: false });
    if (!resolved.ok) return resolved.response;
    const row = resolved.row;
    const expRaw = c.req.query('exp') ?? '';
    const sigRaw = c.req.query('sig') ?? '';
    const sigOk = Boolean(
      deps.mediaSigningSecret &&
      expRaw &&
      sigRaw &&
      verifyReviewMediaGrant(deps.mediaSigningSecret, {
        reviewId: row.id,
        tokenSha256: resolved.tokenSha256,
        passwordHash: row.password_hash,
        expRaw,
        sigRaw,
      }),
    );
    if (row.password_hash && !sigOk) {
      const provided = c.req.raw.headers.get('x-review-password') ?? '';
      if (!provided || provided.length > 256 || !(await verifyPassword(provided, row.password_hash))) {
        return c.json({ error: 'Review password required', code: 'REVIEW_PASSWORD_REQUIRED' }, 401, NO_STORE);
      }
    }
    const wantsDownload = c.req.query('download') === '1';
    if (wantsDownload && !row.allow_download) {
      return c.json({ error: 'Download is disabled for this review link', code: 'DOWNLOAD_FORBIDDEN' }, 403, NO_STORE);
    }
    const assetRes = await deps.pool.query<{ object_key: string; item_json: { mimeType?: string } | null }>(
      `SELECT object_key, item_json FROM asset_versions
       WHERE workspace_id = $1 AND project_id = $2 AND rel = $3 AND state = 'live'
       LIMIT 1`,
      [row.workspace_id, row.project_id, row.asset_rel],
    );
    const assetRow = assetRes.rows[0];
    if (!assetRow) {
      return c.json({ error: 'Review media not found', code: 'media_not_found' }, 404, NO_STORE);
    }
    const mimeRaw = typeof assetRow.item_json?.mimeType === 'string' ? assetRow.item_json.mimeType.split(';', 1)[0].trim() : '';
    const safeMime = /^(?:video|audio|image)\/[A-Za-z0-9.+-]+$/.test(mimeRaw) ? mimeRaw : 'application/octet-stream';
    const baseHeaders: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(wantsDownload ? { 'Content-Disposition': buildContentDisposition(row.asset_rel) } : {}),
    };
    if (method === 'HEAD') {
      const head = await deps.s3.headObject(assetRow.object_key, c.req.raw.signal);
      if (head.unavailable) return c.json({ error: 'Storage unavailable', code: 'storage_unavailable' }, 503, NO_STORE);
      if (!head.exists) return c.json({ error: 'Review media not found', code: 'media_not_found' }, 404, NO_STORE);
      return new Response(null, {
        status: 200,
        headers: {
          ...baseHeaders,
          'Content-Type': head.contentType && /^(?:video|audio|image)\//.test(head.contentType) ? head.contentType : safeMime,
          ...(head.sizeBytes !== undefined ? { 'Content-Length': String(head.sizeBytes) } : {}),
        },
      });
    }
    const rangeHeader = c.req.raw.headers.get('range')?.trim();
    const safeRange = rangeHeader && RANGE_HEADER_RE.test(rangeHeader) ? rangeHeader : undefined;
    try {
      const obj = await deps.s3.getObjectStream(assetRow.object_key, { range: safeRange, signal: c.req.raw.signal });
      const resHeaders: Record<string, string> = {
        ...baseHeaders,
        'Content-Type': obj.contentType && /^(?:video|audio|image)\//.test(obj.contentType) ? obj.contentType : safeMime,
        ...(obj.contentLength !== undefined ? { 'Content-Length': String(obj.contentLength) } : {}),
        ...(obj.contentRange ? { 'Content-Range': obj.contentRange } : {}),
      };
      return new Response(Readable.toWeb(obj.stream) as ReadableStream, {
        status: obj.statusCode,
        headers: resHeaders,
      });
    } catch (err) {
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 416) return new Response(null, { status: 416, headers: baseHeaders });
      if (status === 404) return c.json({ error: 'Review media not found', code: 'media_not_found' }, 404, NO_STORE);
      throw err;
    }
  }

  const getMatch = /^\/cloud\/public\/reviews\/([^/]+)$/.exec(rel);
  if (getMatch && method === 'GET') {
    const rawToken = safeDecodeSegment(getMatch[1]);
    if (!rawToken) return c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE);
    const resolved = await resolveActiveReview(c, deps, rawToken);
    if (!resolved.ok) return resolved.response;
    const commentsRes = await deps.pool.query<{
      id: string; author_name: string; timecode_ms: number; body: string; annotation_json: unknown; resolved: boolean; created_at: Date;
    }>(
      `SELECT id::text, author_name, timecode_ms, body, annotation_json, resolved, created_at
       FROM review_comments
       WHERE review_link_id = $1
       ORDER BY timecode_ms ASC, id ASC`,
      [resolved.row.id],
    );
    let videoUrl: string | undefined;
    if (deps.s3 && deps.mediaSigningSecret) {
      const expSec = Math.floor(Date.now() / 1000) + REVIEW_MEDIA_TTL_SEC;
      const sig = signReviewMediaGrant(deps.mediaSigningSecret, {
        reviewId: resolved.row.id,
        tokenSha256: resolved.tokenSha256,
        passwordHash: resolved.row.password_hash,
        expSec,
      });
      videoUrl = `${deps.apiPrefix}/cloud/public/reviews/${encodeURIComponent(rawToken)}/media?exp=${expSec}&sig=${sig}`;
    }
    return c.json({
      review: {
        id: resolved.row.id,
        title: resolved.row.title,
        assetName: path.posix.basename(resolved.row.asset_rel),
        allowDownload: resolved.row.allow_download,
        status: resolved.row.status,
        expiresAt: resolved.row.expires_at?.toISOString() ?? null,
        createdAt: resolved.row.created_at.toISOString(),
        ...(videoUrl ? { videoUrl } : {}),
      },
      ...(videoUrl ? { videoUrl } : {}),
      comments: commentsRes.rows.map((cm) => ({
        id: cm.id,
        authorName: cm.author_name,
        timecodeMs: cm.timecode_ms,
        body: cm.body,
        annotation: cm.annotation_json ?? null,
        resolved: cm.resolved,
        createdAt: cm.created_at.toISOString(),
      })),
    }, 200, NO_STORE);
  }

  const commentMatch = /^\/cloud\/public\/reviews\/([^/]+)\/comments$/.exec(rel);
  if (commentMatch && method === 'POST') {
    const rawToken = safeDecodeSegment(commentMatch[1]);
    if (!rawToken) return c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE);
    const resolved = await resolveActiveReview(c, deps, rawToken);
    if (!resolved.ok) return resolved.response;
    const read = await readBoundedBytes(c.req.raw, MAX_COMMENT_BODY_BYTES);
    if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
    const body = parseJsonObject(read.bytes);
    if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    if (!text || text.length > MAX_COMMENT_CHARS) {
      return c.json({ error: `Comment body must be 1 to ${MAX_COMMENT_CHARS} characters`, code: 'INVALID_COMMENT_BODY' }, 400, NO_STORE);
    }
    const timecodeMs = typeof body.timecodeMs === 'number' && Number.isInteger(body.timecodeMs) && body.timecodeMs >= 0 && body.timecodeMs <= MAX_TIMECODE_MS
      ? body.timecodeMs
      : undefined;
    if (timecodeMs === undefined) {
      return c.json({ error: 'timecodeMs must be a non-negative integer', code: 'INVALID_TIMECODE' }, 400, NO_STORE);
    }
    const authorName = typeof body.authorName === 'string' && body.authorName.trim()
      ? body.authorName.trim().slice(0, 80)
      : 'Reviewer';
    let annotationJson: string | null = null;
    if (body.annotation !== undefined && body.annotation !== null) {
      if (typeof body.annotation !== 'object' || Array.isArray(body.annotation)) {
        return c.json({ error: 'annotation must be an object or null', code: 'INVALID_ANNOTATION' }, 400, NO_STORE);
      }
      annotationJson = JSON.stringify(body.annotation);
      if (Buffer.byteLength(annotationJson, 'utf8') > MAX_ANNOTATION_JSON_BYTES) {
        return c.json({ error: 'annotation payload too large', code: 'INVALID_ANNOTATION' }, 400, NO_STORE);
      }
    }
    const inserted = await deps.pool.query<{ id: string; created_at: Date }>(
      `INSERT INTO review_comments (review_link_id, author_name, timecode_ms, body, annotation_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id::text, created_at`,
      [resolved.row.id, authorName, timecodeMs, text, annotationJson],
    );
    return c.json({
      comment: {
        id: inserted.rows[0].id,
        authorName,
        timecodeMs,
        body: text,
        annotation: annotationJson ? JSON.parse(annotationJson) : null,
        resolved: false,
        createdAt: inserted.rows[0].created_at.toISOString(),
      },
    }, 201, NO_STORE);
  }

  const statusMatch = /^\/cloud\/public\/reviews\/([^/]+)\/status$/.exec(rel);
  if (statusMatch && method === 'PATCH') {
    const rawToken = safeDecodeSegment(statusMatch[1]);
    if (!rawToken) return c.json({ error: 'Review link not found', code: 'review_not_found' }, 404, NO_STORE);
    const resolved = await resolveActiveReview(c, deps, rawToken);
    if (!resolved.ok) return resolved.response;
    const read = await readBoundedBytes(c.req.raw, MAX_COMMENT_BODY_BYTES);
    if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
    const body = parseJsonObject(read.bytes);
    if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
    const nextStatus = typeof body.status === 'string' ? body.status.trim() : '';
    if (!ALLOWED_PUBLIC_STATUSES.has(nextStatus)) {
      return c.json({ error: 'status must be approved, changes_requested, or in_review', code: 'INVALID_REVIEW_STATUS' }, 400, NO_STORE);
    }
    await deps.pool.query(
      `UPDATE review_links SET status = $2 WHERE id = $1`,
      [resolved.row.id, nextStatus],
    );
    return c.json({ id: resolved.row.id, status: nextStatus }, 200, NO_STORE);
  }

  return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
}
