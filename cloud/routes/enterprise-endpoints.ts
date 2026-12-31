import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { verifyWorkspacePat } from '../auth/pat.ts';
import { verifyCsrfToken, type CloudAuthSession } from '../auth/service.ts';
import { loadActiveTariffs } from '../billing/tariffs-db.ts';
import type { PgPool } from '../db.ts';
import { isTrustedRequestOrigin } from '../gateway-auth.ts';
import type { CloudLogger } from '../logger.ts';
import { verifyBearerAdminToken } from '../metrics.ts';
import { handleSyncAppsCloudRoute, type SyncAppsRouteDeps } from './sync-apps-endpoints.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_V1_RUN_BODY_BYTES = 256 * 1024;
const RECENT_AUDITS_LIMIT = 100;

export interface CloudOpsRouteDeps {
  pool: PgPool;
  adminToken?: string;
  apiPrefix?: string;
}

export interface CloudV1RouteDeps {
  pool: PgPool;
  apiPrefix?: string;
  trustedOrigins: ReadonlySet<string>;
  publicOrigin: string;
  logger?: CloudLogger;
  syncAppsDeps: SyncAppsRouteDeps;
  resolveSession: () => Promise<CloudAuthSession | undefined>;
}

interface StatusCountRow {
  status: string;
  count: string;
}

interface AuditOverviewRow {
  id: string;
  operator_id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  request_id: string | null;
  created_at: Date;
}

function toCountMap(rows: readonly StatusCountRow[]): Record<string, number> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const row of rows) {
    out[row.status] = Number(row.count);
  }
  return out;
}

function extractBearerToken(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : undefined;
}

function hasAnyMcpScope(scopes: readonly string[]): boolean {
  return scopes.includes('mcp:read') || scopes.includes('mcp:write') || scopes.includes('mcp:execute');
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
        // fail-open: cancel oversized request body immediately to bound memory.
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

function resolveTrustedOrigin(req: Request, deps: CloudV1RouteDeps): string {
  const incoming = req.headers.get('origin')?.trim();
  if (incoming && deps.trustedOrigins.has(incoming)) return incoming;
  if (deps.publicOrigin) return deps.publicOrigin;
  const first = deps.trustedOrigins.values().next().value;
  return first ?? new URL(req.url).origin;
}

export async function handleCloudOpsRoute(
  c: Context,
  deps: CloudOpsRouteDeps,
  pathname: string,
): Promise<Response> {
  const apiPrefix = deps.apiPrefix ?? standaloneApiPrefix;
  const rel = pathname.slice(apiPrefix.length);
  if (rel !== '/cloud/ops/overview' || c.req.method.toUpperCase() !== 'GET') {
    return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
  }
  if (!deps.adminToken?.trim()) {
    return c.json({ error: 'Ops overview disabled', code: 'ops_disabled' }, 403, NO_STORE);
  }
  if (!verifyBearerAdminToken(c.req.raw.headers.get('authorization'), deps.adminToken)) {
    return c.json({ error: 'Unauthorized', code: 'unauthorized' }, 401, NO_STORE);
  }

  const [wsRes, usersRes, sessionsRes, keysRes, jobsRes, ordersRes, auditsRes] = await Promise.all([
    deps.pool.query<StatusCountRow>('SELECT status, count(*)::text AS count FROM workspaces GROUP BY status'),
    deps.pool.query<StatusCountRow>('SELECT status, count(*)::text AS count FROM users GROUP BY status'),
    deps.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM sessions WHERE expires_at > now()'),
    deps.pool.query<StatusCountRow>('SELECT status, count(*)::text AS count FROM maas_sub_keys GROUP BY status'),
    deps.pool.query<StatusCountRow>('SELECT status, count(*)::text AS count FROM cloud_jobs GROUP BY status'),
    deps.pool.query<StatusCountRow>('SELECT status, count(*)::text AS count FROM payment_orders GROUP BY status'),
    // Strict projection: never expose payload_json, emails, ciphertext, or secrets.
    deps.pool.query<AuditOverviewRow>(
      `SELECT id::text, operator_id, action, target_type, target_id, request_id, created_at
       FROM admin_audit_logs
       ORDER BY id DESC
       LIMIT $1`,
      [RECENT_AUDITS_LIMIT],
    ),
  ]);

  return c.json(
    {
      generatedAt: new Date().toISOString(),
      workspacesByStatus: toCountMap(wsRes.rows),
      usersByStatus: toCountMap(usersRes.rows),
      activeSessions: Number(sessionsRes.rows[0]?.count ?? '0'),
      maasKeysByStatus: toCountMap(keysRes.rows),
      jobsByStatus: toCountMap(jobsRes.rows),
      ordersByStatus: toCountMap(ordersRes.rows),
      recentAudits: auditsRes.rows.map((row) => ({
        id: row.id,
        operatorId: row.operator_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        requestId: row.request_id,
        createdAt: row.created_at.toISOString(),
      })),
    },
    200,
    NO_STORE,
  );
}

async function handleV1Pricing(c: Context, deps: CloudV1RouteDeps): Promise<Response> {
  const authHeader = c.req.raw.headers.get('authorization');
  if (authHeader !== null) {
    const pat = await verifyWorkspacePat(deps.pool, extractBearerToken(authHeader));
    if (!pat) {
      return c.json(
        { error: 'Valid workspace PAT required', code: 'pat_auth_required' },
        401,
        { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="opentv-v1"' },
      );
    }
    if (!hasAnyMcpScope(pat.scopes)) {
      return c.json({ error: 'PAT lacks required scope', code: 'pat_scope_denied' }, 403, NO_STORE);
    }
  } else {
    const session = await deps.resolveSession();
    if (!session) {
      return c.json(
        { error: 'Authentication required', code: 'auth_required' },
        401,
        { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="opentv-v1"' },
      );
    }
  }

  const tariffs = await loadActiveTariffs(deps.pool, { logger: deps.logger });
  return c.json(
    {
      version: tariffs.version,
      currency: tariffs.currency,
      source: tariffs.source,
      models: Object.entries(tariffs.models).map(([modelId, entry]) => ({
        modelId,
        modality: entry.modality,
        unit: entry.unit,
        currency: tariffs.currency,
        ...(entry.baseCnyPerUnit !== undefined ? { baseCnyPerUnit: entry.baseCnyPerUnit } : {}),
        ...(entry.inputCnyPer1k !== undefined ? { inputCnyPer1k: entry.inputCnyPer1k } : {}),
        ...(entry.outputCnyPer1k !== undefined ? { outputCnyPer1k: entry.outputCnyPer1k } : {}),
        ...(entry.resolutionMultipliers ? { resolutionMultipliers: entry.resolutionMultipliers } : {}),
        platformMarkupBps: Object.prototype.hasOwnProperty.call(tariffs.markupBpsByModel, modelId)
          ? tariffs.markupBpsByModel[modelId]
          : 0,
        ...(Object.prototype.hasOwnProperty.call(tariffs.effectiveFromByModel, modelId)
          ? { effectiveFrom: tariffs.effectiveFromByModel[modelId] }
          : {}),
      })),
    },
    200,
    NO_STORE,
  );
}

async function handleV1WorkflowRun(
  c: Context,
  deps: CloudV1RouteDeps,
  apiPrefix: string,
  templateId: string,
): Promise<Response> {
  const authHeader = c.req.raw.headers.get('authorization');
  let session: CloudAuthSession;
  let originHeader: string;
  let csrfHeader: string;

  if (authHeader !== null) {
    const pat = await verifyWorkspacePat(deps.pool, extractBearerToken(authHeader));
    if (!pat) {
      return c.json(
        { error: 'Valid workspace PAT required', code: 'pat_auth_required' },
        401,
        { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="opentv-v1"' },
      );
    }
    const site = c.req.raw.headers.get('sec-fetch-site')?.toLowerCase();
    if (site === 'cross-site' || (c.req.raw.headers.has('origin') && !isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins))) {
      return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
    }
    if (!pat.scopes.includes('mcp:execute')) {
      return c.json({ error: 'Scope mcp:execute required', code: 'pat_scope_denied' }, 403, NO_STORE);
    }
    if (!isEditorOrAbove(pat.role)) {
      return c.json({ error: 'Editor role or higher required', code: 'role_forbidden' }, 403, NO_STORE);
    }
    csrfHeader = randomBytes(16).toString('base64url');
    originHeader = resolveTrustedOrigin(c.req.raw, deps);
    session = {
      sessionId: `pat:${pat.patId}`,
      userId: pat.userId,
      email: '',
      displayName: '',
      workspaceId: pat.workspaceId,
      workspaceName: '',
      workspaceKind: 'team',
      role: pat.role,
      csrfToken: csrfHeader,
      expiresAt: '',
    };
  } else {
    const cookieSession = await deps.resolveSession();
    if (!cookieSession) {
      return c.json(
        { error: 'Authentication required', code: 'auth_required' },
        401,
        { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="opentv-v1"' },
      );
    }
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
      return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
    }
    const callerCsrf = c.req.raw.headers.get('x-csrf-token') ?? '';
    if (!verifyCsrfToken(cookieSession.csrfToken, callerCsrf)) {
      return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, NO_STORE);
    }
    if (!isEditorOrAbove(cookieSession.role)) {
      return c.json({ error: 'Editor role or higher required', code: 'role_forbidden' }, 403, NO_STORE);
    }
    session = cookieSession;
    originHeader = c.req.raw.headers.get('origin')?.trim() || resolveTrustedOrigin(c.req.raw, deps);
    csrfHeader = callerCsrf;
  }

  const read = await readBoundedBytes(c.req.raw, MAX_V1_RUN_BODY_BYTES);
  if (read.tooLarge) {
    return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
  }

  const targetPath = `${apiPrefix}/cloud/templates/${encodeURIComponent(templateId)}/run`;
  const targetOrigin = resolveTrustedOrigin(c.req.raw, deps);
  const headers = new Headers();
  headers.set('Origin', originHeader);
  headers.set('X-CSRF-Token', csrfHeader);
  headers.set('Content-Type', c.req.raw.headers.get('content-type') || 'application/json');
  const syntheticReq = new Request(`${targetOrigin}${targetPath}`, {
    method: 'POST',
    headers,
    body: read.bytes.length > 0 ? new Uint8Array(read.bytes) : '{}',
  });
  // Delegate through a fresh Hono app so sync-apps receives a genuine Context with zero duplicated logic.
  const delegateApp = new Hono();
  delegateApp.all('*', (subCtx) => handleSyncAppsCloudRoute(subCtx, deps.syncAppsDeps, session, targetPath));
  return delegateApp.fetch(syntheticReq);
}

export async function handleCloudV1Route(
  c: Context,
  deps: CloudV1RouteDeps,
  pathname: string,
): Promise<Response> {
  const apiPrefix = deps.apiPrefix ?? standaloneApiPrefix;
  const rel = pathname.slice(apiPrefix.length);
  const method = c.req.method.toUpperCase();

  if (rel === '/v1/pricing' && method === 'GET') {
    return handleV1Pricing(c, deps);
  }
  const runMatch = /^\/v1\/workflows\/([^/]+)\/run$/.exec(rel);
  if (runMatch && method === 'POST') {
    const templateId = safeDecodeSegment(runMatch[1]);
    if (!templateId) return c.json({ error: 'Template not found', code: 'template_not_found' }, 404, NO_STORE);
    return handleV1WorkflowRun(c, deps, apiPrefix, templateId);
  }
  return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
}
