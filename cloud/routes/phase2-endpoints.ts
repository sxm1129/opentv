import type { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from 'hono';
import type { OpenTvServerHandle } from '../../server/index.ts';
import {
  createWorkspacePat,
  listWorkspacePats,
  PatError,
  revokeWorkspacePat,
  verifyWorkspacePat,
  type VerifiedWorkspacePat,
} from '../auth/pat.ts';
import { verifyCsrfToken, type CloudAuthSession } from '../auth/service.ts';
import type { PgPool } from '../db.ts';
import { isTrustedRequestOrigin } from '../gateway-auth.ts';
import {
  commitDirectAssetUpload,
  DirectUploadError,
  presignDirectAssetUpload,
} from '../storage/direct-upload.ts';
import type { S3Client } from '../storage/s3-client.ts';
import type { PgWorkspaceRegistry } from '../storage/workspace-registry.ts';

const MAX_PHASE2_JSON_BYTES = 16 * 1024;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
const MCP_SESSION_TTL_MS = 30 * 60_000;
const MAX_TRACKED_MCP_SESSIONS = 512;
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Safe read/canvas/media tool allowlist for cloud `opentv-native` agent.
 * Excludes local shell, filesystem path import/export, account login, installer, and cross-project tools.
 */
export const CLOUD_ALLOWED_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  'opentv_get_project_snapshot',
  'opentv_list_models',
  'opentv_update_plan',
  'opentv_create_canvas_node',
  'opentv_update_canvas_node',
  'opentv_delete_node',
  'opentv_connect_nodes',
  'opentv_create_story_entity',
  'opentv_disconnect_nodes',
  'opentv_batch_build_workflow',
  'opentv_run_node',
  'opentv_run_workflow',
  'opentv_stitch_video_clips',
  'opentv_read_canvas_file',
  'opentv_write_canvas_file',
  'opentv_extract_entities',
  'opentv_list_project_files',
  'opentv_list_templates',
  'opentv_instantiate_template',
  'opentv_get_node',
  'opentv_get_job',
  'opentv_list_jobs',
  'opentv_inspect_media',
  'opentv_cancel_job',
  'opentv_read_tool_result',
  'opentv_list_canvases',
  'opentv_create_canvas',
  'opentv_get_canvas',
  'opentv_add_node',
  'opentv_update_node',
  'opentv_list_assets',
  'opentv_stitch_video',
]);

const REMOTE_MCP_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'opentv_account_login',
  'opentv_account_status',
  'opentv_doctor',
  'opentv_local_h3_status',
  'opentv_open_preview',
  'opentv_import_asset',
  'opentv_analyze_reference',
  'opentv_adapt_analyze',
]);

const REMOTE_MCP_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'opentv_list_projects',
  'opentv_list_canvases',
  'opentv_get_canvas',
  'opentv_get_node',
  'opentv_list_models',
  'opentv_list_assets',
  'opentv_inspect_media',
  'opentv_list_templates',
  'opentv_get_job',
  'opentv_list_jobs',
  'opentv_read_tool_result',
]);

const REMOTE_MCP_EXECUTE_TOOLS: ReadonlySet<string> = new Set([
  'opentv_run_node',
  'opentv_run_workflow',
  'opentv_stitch_video',
  'opentv_extract_entities',
  'opentv_cancel_job',
  'opentv_export_project',
  'opentv_build_3d_sculta',
  'opentv_render_3d_views',
]);

export interface Phase2TenantContext {
  session: CloudAuthSession;
  workspaceId: string;
  userId: string;
}

export interface Phase2RouteDeps {
  pool: PgPool;
  s3: S3Client;
  apiPrefix: string;
  trustedOrigins: ReadonlySet<string>;
  registry: PgWorkspaceRegistry;
  coreHandle: OpenTvServerHandle;
  tenantAls: AsyncLocalStorage<Phase2TenantContext>;
  reqContextMap: WeakMap<Request, Phase2TenantContext>;
  loadCredForContext: (ctx: Phase2TenantContext) => Promise<unknown>;
  mcpSessionOwners?: Map<string, { workspaceId: string; lastSeenAt: number }>;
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
        // fail-open: abort oversized request stream immediately to bound memory.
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
    // fail-open: invalid JSON returns undefined so caller rejects with 400.
    return undefined;
  }
}

function extractBearerToken(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : undefined;
}

function isOwnerOrAdmin(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

function isEditorOrAbove(role: string): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

function safeDecodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    // fail-open: malformed path encoding is treated as invalid route segment.
    return undefined;
  }
}

function pruneMcpSessionOwners(owners: Map<string, { workspaceId: string; lastSeenAt: number }>, now = Date.now()): void {
  for (const [id, entry] of owners) {
    if (now - entry.lastSeenAt > MCP_SESSION_TTL_MS) owners.delete(id);
  }
  while (owners.size >= MAX_TRACKED_MCP_SESSIONS) {
    const oldest = owners.keys().next().value;
    if (oldest === undefined) break;
    owners.delete(oldest);
  }
}

function checkMcpToolAuthorization(
  payload: unknown,
  pat: VerifiedWorkspacePat,
): { ok: true } | { ok: false; status: 403; code: string; message: string } {
  const messages = Array.isArray(payload) ? payload : [payload];
  const scopeSet = new Set(pat.scopes);
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const rpc = msg as { method?: unknown; params?: { name?: unknown } };
    if (rpc.method !== 'tools/call') continue;
    const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
    if (!toolName) continue;
    if (REMOTE_MCP_BLOCKED_TOOLS.has(toolName)) {
      return { ok: false, status: 403, code: 'mcp_tool_disabled', message: `Tool ${toolName} is disabled on remote MCP` };
    }
    if (REMOTE_MCP_READ_ONLY_TOOLS.has(toolName)) {
      if (!scopeSet.has('mcp:read') && !scopeSet.has('mcp:write') && !scopeSet.has('mcp:execute')) {
        return { ok: false, status: 403, code: 'pat_scope_denied', message: `Missing scope for ${toolName}` };
      }
      continue;
    }
    if (!isEditorOrAbove(pat.role)) {
      return { ok: false, status: 403, code: 'role_forbidden', message: `Viewer role cannot invoke ${toolName}` };
    }
    if (REMOTE_MCP_EXECUTE_TOOLS.has(toolName)) {
      if (!scopeSet.has('mcp:execute')) {
        return { ok: false, status: 403, code: 'pat_scope_denied', message: `Scope mcp:execute required for ${toolName}` };
      }
      continue;
    }
    if (!scopeSet.has('mcp:write')) {
      return { ok: false, status: 403, code: 'pat_scope_denied', message: `Scope mcp:write required for ${toolName}` };
    }
  }
  return { ok: true };
}

export async function handlePhase2CloudRoute(
  c: Context,
  deps: Phase2RouteDeps,
  session: CloudAuthSession,
  pathname: string,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice(deps.apiPrefix.length);

  if (method !== 'GET' && method !== 'HEAD') {
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
      return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
    }
    if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, NO_STORE);
    }
  }

  try {
    if (rel === '/cloud/pats' && method === 'GET') {
      const pats = await listWorkspacePats(deps.pool, session.workspaceId);
      return c.json({ pats }, 200, NO_STORE);
    }
    if (rel === '/cloud/pats' && method === 'POST') {
      if (!isOwnerOrAdmin(session.role)) {
        return c.json({ error: 'Owner or admin role required', code: 'role_forbidden' }, 403, NO_STORE);
      }
      const raw = await readBoundedBytes(c.req.raw, MAX_PHASE2_JSON_BYTES);
      if (raw.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
      const body = parseJsonObject(raw.bytes);
      if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
      const pat = await createWorkspacePat(deps.pool, {
        workspaceId: session.workspaceId,
        createdBy: session.userId,
        label: typeof body.label === 'string' ? body.label : '',
        scopes: Array.isArray(body.scopes) ? body.scopes as string[] : undefined,
        expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined,
      });
      return c.json({ pat }, 201, NO_STORE);
    }
    const patMatch = /^\/cloud\/pats\/([^/]+)$/.exec(rel);
    if (patMatch && method === 'DELETE') {
      if (!isOwnerOrAdmin(session.role)) {
        return c.json({ error: 'Owner or admin role required', code: 'role_forbidden' }, 403, NO_STORE);
      }
      const patId = safeDecodeSegment(patMatch[1]);
      if (!patId) return c.json({ error: 'Invalid PAT id', code: 'invalid_pat_id' }, 400, NO_STORE);
      const revoked = await revokeWorkspacePat(deps.pool, session.workspaceId, patId);
      if (!revoked.ok) return c.json({ error: 'PAT not found', code: 'pat_not_found' }, 404, NO_STORE);
      return c.json(revoked, 200, NO_STORE);
    }

    const presignMatch = /^\/cloud\/projects\/([^/]+)\/assets\/presign$/.exec(rel);
    if (presignMatch && method === 'POST') {
      if (!isEditorOrAbove(session.role)) {
        return c.json({ error: 'Editor role or higher required', code: 'role_forbidden' }, 403, NO_STORE);
      }
      const projectId = safeDecodeSegment(presignMatch[1]);
      if (!projectId) return c.json({ error: 'Invalid project id', code: 'invalid_project_id' }, 400, NO_STORE);
      const raw = await readBoundedBytes(c.req.raw, MAX_PHASE2_JSON_BYTES);
      if (raw.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
      const body = parseJsonObject(raw.bytes);
      if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
      const upload = await presignDirectAssetUpload(deps.pool, deps.s3, {
        workspaceId: session.workspaceId,
        projectId,
        actorUserId: session.userId,
        rel: typeof body.rel === 'string' ? body.rel : '',
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : '',
        sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : NaN,
        label: typeof body.label === 'string' ? body.label : undefined,
        expiresSec: typeof body.expiresSec === 'number' ? body.expiresSec : undefined,
      });
      return c.json({ upload }, 201, NO_STORE);
    }

    const commitMatch = /^\/cloud\/projects\/([^/]+)\/assets\/commit$/.exec(rel);
    if (commitMatch && method === 'POST') {
      if (!isEditorOrAbove(session.role)) {
        return c.json({ error: 'Editor role or higher required', code: 'role_forbidden' }, 403, NO_STORE);
      }
      const projectId = safeDecodeSegment(commitMatch[1]);
      if (!projectId) return c.json({ error: 'Invalid project id', code: 'invalid_project_id' }, 400, NO_STORE);
      const raw = await readBoundedBytes(c.req.raw, MAX_PHASE2_JSON_BYTES);
      if (raw.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
      const body = parseJsonObject(raw.bytes);
      if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
      const asset = await commitDirectAssetUpload(deps.pool, deps.s3, {
        workspaceId: session.workspaceId,
        projectId,
        actorUserId: session.userId,
        uploadId: typeof body.uploadId === 'string' ? body.uploadId : '',
        etag: typeof body.etag === 'string' ? body.etag : undefined,
        sha256: typeof body.sha256 === 'string' ? body.sha256 : undefined,
      });
      return c.json({ asset }, 200, NO_STORE);
    }

    return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
  } catch (err) {
    if (err instanceof PatError || err instanceof DirectUploadError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400, NO_STORE);
    }
    throw err;
  }
}

export async function handleRemoteMcpRequest(c: Context, deps: Phase2RouteDeps): Promise<Response> {
  const rawToken = extractBearerToken(c.req.raw.headers.get('authorization'));
  const pat = await verifyWorkspacePat(deps.pool, rawToken);
  if (!pat) {
    return c.json(
      { error: 'Valid workspace PAT required', code: 'pat_auth_required' },
      401,
      { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="opentv-mcp"' },
    );
  }

  const site = c.req.raw.headers.get('sec-fetch-site')?.toLowerCase();
  if (site === 'cross-site' || (c.req.raw.headers.has('origin') && !isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins))) {
    return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
  }

  if (!pat.scopes.some((s) => s === 'mcp:read' || s === 'mcp:write' || s === 'mcp:execute')) {
    return c.json({ error: 'PAT lacks MCP scopes', code: 'pat_scope_denied' }, 403, NO_STORE);
  }

  const owners = deps.mcpSessionOwners ?? new Map<string, { workspaceId: string; lastSeenAt: number }>();
  const now = Date.now();
  pruneMcpSessionOwners(owners, now);
  const incomingSessionId = c.req.raw.headers.get('mcp-session-id')?.trim() || '';
  if (incomingSessionId) {
    const owner = owners.get(incomingSessionId);
    if (!owner || owner.workspaceId !== pat.workspaceId) {
      return c.json({ error: 'MCP session not found', code: 'mcp_session_not_found' }, 404, NO_STORE);
    }
    owner.lastSeenAt = now;
  }

  const method = c.req.method.toUpperCase();
  let bodyBytes: Buffer | undefined;
  if (method === 'POST') {
    const read = await readBoundedBytes(c.req.raw, MAX_MCP_BODY_BYTES);
    if (read.tooLarge) {
      return c.json({ error: 'MCP request body exceeds 2 MiB limit', code: 'payload_too_large' }, 413, NO_STORE);
    }
    bodyBytes = read.bytes;
    if (bodyBytes.length > 0) {
      try {
        const payload = JSON.parse(bodyBytes.toString('utf8'));
        const check = checkMcpToolAuthorization(payload, pat);
        if (!check.ok) {
          return c.json({ error: check.message, code: check.code }, check.status, NO_STORE);
        }
      } catch {
        // fail-open: forward malformed JSON so MCP server returns standard JSON-RPC -32700 Parse error.
      }
    }
  }

  const patSession: CloudAuthSession = {
    sessionId: `pat:${pat.patId}`,
    userId: pat.userId,
    email: '',
    displayName: '',
    workspaceId: pat.workspaceId,
    workspaceName: '',
    workspaceKind: 'team',
    role: pat.role,
    csrfToken: '',
    expiresAt: '',
  };
  const ctx: Phase2TenantContext = {
    session: patSession,
    workspaceId: pat.workspaceId,
    userId: pat.userId,
  };
  await deps.registry.refreshOwnedProjects(ctx.workspaceId);
  await deps.loadCredForContext(ctx);

  // Rewrite only the internal in-process hop after enforcing PAT + origin checks at the cloud gateway boundary.
  const corePort = deps.coreHandle.port || 41730;
  const incomingUrl = new URL(c.req.raw.url);
  const forwardHeaders = new Headers(c.req.raw.headers);
  forwardHeaders.delete('authorization');
  forwardHeaders.delete('origin');
  forwardHeaders.delete('referer');
  forwardHeaders.delete('sec-fetch-site');
  forwardHeaders.set('host', `127.0.0.1:${corePort}`);
  const forwardReq = new Request(`http://127.0.0.1:${corePort}${incomingUrl.pathname}${incomingUrl.search}`, {
    method,
    headers: forwardHeaders,
    ...(bodyBytes !== undefined ? { body: new Uint8Array(bodyBytes) } : {}),
  });
  deps.reqContextMap.set(forwardReq, ctx);
  deps.reqContextMap.set(c.req.raw, ctx);

  const syntheticEnv = { incoming: { socket: { remoteAddress: '127.0.0.1', localPort: corePort } } };
  const res = await deps.tenantAls.run(ctx, () => deps.coreHandle.app.fetch(forwardReq, syntheticEnv));
  const issuedSessionId = res.headers.get('mcp-session-id')?.trim();
  if (issuedSessionId) {
    owners.set(issuedSessionId, { workspaceId: pat.workspaceId, lastSeenAt: Date.now() });
  }
  if (method === 'DELETE' && incomingSessionId && res.status === 204) {
    owners.delete(incomingSessionId);
  }
  return res;
}
