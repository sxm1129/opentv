import type { Context } from 'hono';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import {
  materializeCanvasFromCrdt,
  MAX_CRDT_OPS_BATCH,
  PRESENCE_TTL_MS,
  sanitizePresenceEntry,
  validateCrdtOp,
  type CrdtCollection,
  type CrdtOp,
  type PresenceEntry,
} from '../../shared/canvas-crdt.ts';
import type { CanvasDocument } from '../../shared/types.ts';
import { verifyCsrfToken, type CloudAuthSession } from '../auth/service.ts';
import { type PgPool, type Queryable, withTransaction } from '../db.ts';
import { isTrustedRequestOrigin } from '../gateway-auth.ts';
import {
  buildDocWithSnapshot,
  makeInitialCanvasDoc,
  saveCompactedSnapshot,
} from './collab-snapshot.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_OPS_BODY_BYTES = 512 * 1024;
const MAX_PRESENCE_BODY_BYTES = 16 * 1024;
const SSE_CATCHUP_LIMIT = 200;
const DEFAULT_SSE_POLL_MS = 1_500;
const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
const DEFAULT_COMPACT_THRESHOLD = 200;
const DEFAULT_MAX_CLOCK_JUMP = 1_000_000;
const NON_NEG_INT_RE = /^\d+$/;

type ErrorStatus = 400 | 403 | 404 | 413 | 500;

export interface CollabRouteDeps {
  pool: PgPool;
  apiPrefix?: string;
  trustedOrigins: ReadonlySet<string>;
  shutdownSignal?: AbortSignal;
  trackSse?: (sessionId: string, userId: string, ctrl: AbortController) => () => void;
  ssePollIntervalMs?: number;
  sseHeartbeatMs?: number;
  compactThreshold?: number;
  maxClockJump?: number;
}

class ClockOutOfRangeError extends Error {
  readonly index: number;
  readonly maxAllowed: number;
  constructor(index: number, maxAllowed: number) {
    super(`CRDT op clock at index ${index} exceeds max allowed ${maxAllowed}`);
    this.name = 'ClockOutOfRangeError';
    this.index = index;
    this.maxAllowed = maxAllowed;
  }
}

interface CrdtOpRow {
  seq: string;
  op_id: string;
  actor_id: string;
  clock: string;
  collection: CrdtCollection;
  item_key: string;
  value_json: unknown;
  deleted: boolean;
  client_ts_ms: string;
}

interface PresenceRow {
  actor_id: string;
  presence_json: unknown;
  updated_at: Date;
}

const jsonErr = (c: Context, status: ErrorStatus, code: string, error: string, extra?: Record<string, unknown>) =>
  c.json({ error, code, ...extra }, status, NO_STORE);

const isEditorOrAbove = (role: string) => role === 'owner' || role === 'admin' || role === 'editor';
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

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
  return Boolean(
    raw &&
    raw.length <= maxLen &&
    raw !== '.' &&
    raw !== '..' &&
    !raw.includes('/') &&
    !raw.includes('\\') &&
    !hasControlChar(raw),
  );
}

async function readBoundedBytes(
  req: Request,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; bytes: Buffer }> {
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
        // fail-open: cancel oversized request stream immediately to bound memory.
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

async function readJsonBody(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const read = await readBoundedBytes(c.req.raw, maxBytes);
  if (read.tooLarge) return { ok: false, response: jsonErr(c, 413, 'payload_too_large', 'Payload too large') };
  const body = parseJsonObject(read.bytes);
  if (!body) return { ok: false, response: jsonErr(c, 400, 'invalid_json', 'Invalid JSON body') };
  return { ok: true, body };
}

function checkOriginAndCsrf(c: Context, deps: CollabRouteDeps, session: CloudAuthSession): Response | undefined {
  if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
    return jsonErr(c, 403, 'cross_origin_forbidden', 'Forbidden request source');
  }
  if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
    return jsonErr(c, 403, 'CSRF_INVALID', 'Invalid CSRF token');
  }
  return undefined;
}

async function resolveWorkspaceMemberRole(
  db: Queryable,
  workspaceId: string,
  userId: string,
): Promise<string | undefined> {
  const res = await db.query<{ role: string }>(
    `SELECT wm.role
     FROM workspace_members wm
     JOIN workspaces w ON w.id = wm.workspace_id
     WHERE wm.workspace_id = $1 AND wm.user_id = $2 AND w.status = 'active'
     LIMIT 1`,
    [workspaceId, userId],
  );
  return res.rows[0]?.role;
}

async function ensureProjectOwned(db: Queryable, workspaceId: string, projectId: string): Promise<boolean> {
  const res = await db.query<{ project_id: string }>(
    `SELECT project_id
     FROM projects_index
     WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL AND publication IN ('preparing', 'ready')
     LIMIT 1`,
    [workspaceId, projectId],
  );
  return res.rowCount === 1;
}

function rowToCrdtOp(row: CrdtOpRow): CrdtOp {
  return {
    opId: row.op_id,
    actorId: row.actor_id,
    clock: Number(row.clock),
    collection: row.collection,
    key: row.item_key,
    value: row.deleted ? null : row.value_json,
    deleted: row.deleted,
    ts: Number(row.client_ts_ms),
  };
}

const clampPositiveInt = (raw: number | undefined, fallback: number): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : fallback;

async function loadOps(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
  sinceSeq = 0,
  limit?: number,
): Promise<{ ops: CrdtOp[]; lastSeq: number }> {
  const params: unknown[] = [workspaceId, projectId, canvasId, String(sinceSeq)];
  const limitSql = limit !== undefined ? ' LIMIT $5' : '';
  if (limit !== undefined) params.push(limit);
  const res = await db.query<CrdtOpRow>(
    `SELECT seq::text, op_id, actor_id, clock::text, collection, item_key, value_json, deleted, client_ts_ms::text
     FROM canvas_crdt_ops
     WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3 AND seq > $4::bigint
     ORDER BY seq ASC${limitSql}`,
    params,
  );
  const ops = res.rows.map(rowToCrdtOp);
  const lastSeq = res.rows.length > 0 ? Number(res.rows[res.rows.length - 1].seq) : sinceSeq;
  return { ops, lastSeq };
}

async function pruneStalePresence(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
): Promise<void> {
  await db.query(
    `DELETE FROM canvas_presence
     WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3
       AND updated_at <= now() - ($4::int * interval '1 millisecond')`,
    [workspaceId, projectId, canvasId, PRESENCE_TTL_MS],
  );
}

async function loadActivePresence(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
): Promise<PresenceEntry[]> {
  const res = await db.query<PresenceRow>(
    `SELECT actor_id, presence_json, updated_at
     FROM canvas_presence
     WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3
       AND updated_at > now() - ($4::int * interval '1 millisecond')
     ORDER BY actor_id ASC`,
    [workspaceId, projectId, canvasId, PRESENCE_TTL_MS],
  );
  const out: PresenceEntry[] = [];
  for (const row of res.rows) {
    const sanitized = sanitizePresenceEntry(row.presence_json, {
      actorId: row.actor_id,
      nowMs: row.updated_at.getTime(),
    });
    if (sanitized) out.push(sanitized);
  }
  return out;
}

function parseSinceSeq(c: Context): { ok: true; sinceSeq: number } | { ok: false; response: Response } {
  const headerVal = c.req.raw.headers.get('last-event-id')?.trim();
  const queryVal = c.req.query('sinceSeq')?.trim();
  const raw = headerVal || queryVal;
  if (!raw) return { ok: true, sinceSeq: 0 };
  if (!NON_NEG_INT_RE.test(raw)) {
    return { ok: false, response: jsonErr(c, 400, 'invalid_since_seq', 'sinceSeq must be a non-negative integer') };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    return { ok: false, response: jsonErr(c, 400, 'invalid_since_seq', 'sinceSeq must be a safe non-negative integer') };
  }
  return { ok: true, sinceSeq: num };
}

async function authorizeCollabTarget(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  requireEditor: boolean,
): Promise<{ ok: true; role: string } | { ok: false; response: Response }> {
  const role = await resolveWorkspaceMemberRole(deps.pool, session.workspaceId, session.userId);
  if (!role) return { ok: false, response: jsonErr(c, 403, 'role_forbidden', 'Active workspace membership required') };
  if (requireEditor && !isEditorOrAbove(role)) {
    return { ok: false, response: jsonErr(c, 403, 'role_forbidden', 'Editor role or higher required') };
  }
  if (!(await ensureProjectOwned(deps.pool, session.workspaceId, projectId))) {
    return { ok: false, response: jsonErr(c, 404, 'project_not_found', 'Project not found') };
  }
  return { ok: true, role };
}

async function handleGetState(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const auth = await authorizeCollabTarget(c, deps, session, projectId, false);
  if (!auth.ok) return auth.response;

  const docRes = await deps.pool.query<{ doc_json: Partial<CanvasDocument> }>(
    `SELECT doc_json
     FROM project_meta_docs
     WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3
     LIMIT 1`,
    [session.workspaceId, projectId, canvasId],
  );
  const baseCanvas = docRes.rows[0]?.doc_json;
  const [{ doc, serverSeq, opsReplayed, lastCompactedSeq }, presence] = await Promise.all([
    buildDocWithSnapshot(deps.pool, session.workspaceId, projectId, canvasId, baseCanvas, loadOps),
    loadActivePresence(deps.pool, session.workspaceId, projectId, canvasId),
  ]);
  const canvas = materializeCanvasFromCrdt(doc, {
    projectId,
    canvasId,
    name: typeof baseCanvas?.name === 'string' ? baseCanvas.name : 'Main',
    createdAt: typeof baseCanvas?.createdAt === 'string' ? baseCanvas.createdAt : undefined,
    updatedAt: typeof baseCanvas?.updatedAt === 'string' ? baseCanvas.updatedAt : undefined,
    revision: `crdt_${serverSeq}`,
  });

  return c.json(
    {
      projectId,
      canvasId,
      serverSeq,
      lastCompactedSeq,
      opsReplayed,
      stateVector: doc.stateVector,
      doc,
      canvas,
      presence,
    },
    200,
    NO_STORE,
  );
}

async function handlePostOps(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  const auth = await authorizeCollabTarget(c, deps, session, projectId, true);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(c, MAX_OPS_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const rawOps = parsed.body.ops;
  if (!Array.isArray(rawOps)) {
    return jsonErr(c, 400, 'invalid_ops', 'ops must be an array');
  }
  if (rawOps.length > MAX_CRDT_OPS_BATCH) {
    return jsonErr(c, 400, 'batch_too_large', `ops batch must contain at most ${MAX_CRDT_OPS_BATCH} operations`);
  }
  const validatedOps: CrdtOp[] = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    const checked = validateCrdtOp(rawOps[i]);
    if (!checked.ok) {
      return jsonErr(c, 400, 'invalid_op', `Invalid CRDT op at index ${i}: ${checked.reason}`, { index: i });
    }
    validatedOps.push(checked.op);
  }

  const compactThreshold = clampPositiveInt(deps.compactThreshold, DEFAULT_COMPACT_THRESHOLD);
  const maxClockJump = clampPositiveInt(deps.maxClockJump, DEFAULT_MAX_CLOCK_JUMP);

  let result: {
    accepted: number;
    duplicated: number;
    acceptedOpIds: string[];
    serverSeq: number;
    lastCompactedSeq: number;
    opsReplayed: number;
    stateVector: Record<string, number>;
  };
  try {
    result = await withTransaction(deps.pool, async (client) => {
      const seedCanvas = makeInitialCanvasDoc(projectId, canvasId);
      await client.query(
        `INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json, updated_at)
         VALUES ($1, $2, 'canvas', $3, $4::jsonb, now())
         ON CONFLICT (workspace_id, project_id, doc_kind, doc_id) DO NOTHING`,
        [session.workspaceId, projectId, canvasId, JSON.stringify(seedCanvas)],
      );
      const lockRes = await client.query<{ doc_json: Partial<CanvasDocument> }>(
        `SELECT doc_json
         FROM project_meta_docs
         WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3
         FOR UPDATE`,
        [session.workspaceId, projectId, canvasId],
      );
      const baseCanvas = lockRes.rows[0]?.doc_json ?? seedCanvas;
      const currentState = await buildDocWithSnapshot(client, session.workspaceId, projectId, canvasId, baseCanvas, loadOps);
      const maxAllowedClock = Math.min(Number.MAX_SAFE_INTEGER, currentState.doc.clock + maxClockJump);
      for (let i = 0; i < validatedOps.length; i += 1) {
        if (validatedOps[i].clock > maxAllowedClock) throw new ClockOutOfRangeError(i, maxAllowedClock);
      }

      const acceptedOpIds: string[] = [];
      for (const op of validatedOps) {
        const ins = await client.query<{ op_id: string }>(
          `INSERT INTO canvas_crdt_ops
             (workspace_id, project_id, doc_kind, canvas_id, op_id, actor_id, clock, collection, item_key, value_json, deleted, client_ts_ms)
           VALUES ($1, $2, 'canvas', $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
           ON CONFLICT (workspace_id, project_id, canvas_id, op_id) DO NOTHING
           RETURNING op_id`,
          [
            session.workspaceId,
            projectId,
            canvasId,
            op.opId,
            op.actorId,
            String(op.clock),
            op.collection,
            op.key,
            op.deleted ? null : JSON.stringify(op.value),
            op.deleted,
            String(op.ts),
          ],
        );
        if (ins.rowCount === 1) acceptedOpIds.push(op.opId);
      }

      let finalState = currentState;
      if (acceptedOpIds.length > 0) {
        finalState = await buildDocWithSnapshot(client, session.workspaceId, projectId, canvasId, baseCanvas, loadOps);
        const nextCanvas = materializeCanvasFromCrdt(finalState.doc, {
          projectId,
          canvasId,
          name: typeof baseCanvas.name === 'string' ? baseCanvas.name : 'Main',
          createdAt: typeof baseCanvas.createdAt === 'string' ? baseCanvas.createdAt : undefined,
          updatedAt: new Date().toISOString(),
          revision: `crdt_${finalState.serverSeq}`,
        });
        await client.query(
          `UPDATE project_meta_docs
           SET doc_json = $4::jsonb, updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3`,
          [session.workspaceId, projectId, canvasId, JSON.stringify(nextCanvas)],
        );
        if (finalState.opsReplayed >= compactThreshold) {
          const saved = await saveCompactedSnapshot(client, session.workspaceId, projectId, canvasId, finalState.serverSeq, finalState.doc);
          if (saved) finalState = { ...finalState, lastCompactedSeq: finalState.serverSeq, opsReplayed: 0 };
        }
      }

      return {
        accepted: acceptedOpIds.length,
        duplicated: validatedOps.length - acceptedOpIds.length,
        acceptedOpIds,
        serverSeq: finalState.serverSeq,
        lastCompactedSeq: finalState.lastCompactedSeq,
        opsReplayed: finalState.opsReplayed,
        stateVector: finalState.doc.stateVector,
      };
    });
  } catch (err: unknown) {
    if (err instanceof ClockOutOfRangeError) {
      return jsonErr(c, 400, 'clock_out_of_range', err.message, { index: err.index, maxAllowed: err.maxAllowed });
    }
    throw err;
  }

  return c.json({ projectId, canvasId, ...result }, 200, NO_STORE);
}

async function handlePostCompact(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  const auth = await authorizeCollabTarget(c, deps, session, projectId, true);
  if (!auth.ok) return auth.response;

  const result = await withTransaction(deps.pool, async (client) => {
    const lockRes = await client.query<{ doc_json: Partial<CanvasDocument> }>(
      `SELECT doc_json FROM project_meta_docs
       WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3
       FOR UPDATE`,
      [session.workspaceId, projectId, canvasId],
    );
    if (lockRes.rowCount === 0) return { compacted: false, lastSeq: 0, opsReplayed: 0 };
    const built = await buildDocWithSnapshot(client, session.workspaceId, projectId, canvasId, lockRes.rows[0]?.doc_json, loadOps);
    if (built.serverSeq <= built.lastCompactedSeq) {
      return { compacted: false, lastSeq: built.lastCompactedSeq, opsReplayed: built.opsReplayed };
    }
    const saved = await saveCompactedSnapshot(client, session.workspaceId, projectId, canvasId, built.serverSeq, built.doc);
    return { compacted: saved, lastSeq: saved ? built.serverSeq : built.lastCompactedSeq, opsReplayed: saved ? 0 : built.opsReplayed };
  });

  return c.json({ projectId, canvasId, ...result }, 200, NO_STORE);
}

async function handleEventsStream(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const auth = await authorizeCollabTarget(c, deps, session, projectId, false);
  if (!auth.ok) return auth.response;
  const sinceParsed = parseSinceSeq(c);
  if (!sinceParsed.ok) return sinceParsed.response;

  const pollMs = Math.max(25, deps.ssePollIntervalMs ?? DEFAULT_SSE_POLL_MS);
  const heartbeatMs = Math.max(250, deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS);
  const sseCtrl = new AbortController();
  const releaseSse = deps.trackSse?.(session.sessionId, session.userId, sseCtrl);
  const signals: AbortSignal[] = [c.req.raw.signal, sseCtrl.signal];
  if (deps.shutdownSignal) signals.push(deps.shutdownSignal);
  const combinedSignal = AbortSignal.any(signals);
  const encoder = new TextEncoder();

  let lastSeq = sinceParsed.sinceSeq;
  let lastPresenceJson = '';
  let closed = false;
  let inFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    combinedSignal.removeEventListener('abort', onAbort);
    releaseSse?.();
  };

  const closeStream = () => {
    if (closed) return;
    cleanup();
    try {
      streamCtrl?.close();
    } catch {
      // fail-open: stream controller may already be closed or errored by runtime.
    }
  };

  const enqueue = (chunk: string): boolean => {
    if (closed || !streamCtrl) return false;
    try {
      streamCtrl.enqueue(encoder.encode(chunk));
      return true;
    } catch {
      // fail-open: disconnect cleanup when consumer tears down the stream.
      cleanup();
      return false;
    }
  };

  const onAbort = () => {
    closeStream();
  };

  const pollOnce = async (forcePresence: boolean) => {
    if (closed || inFlight) return;
    inFlight = true;
    try {
      for (;;) {
        const batch = await loadOps(deps.pool, session.workspaceId, projectId, canvasId, lastSeq, SSE_CATCHUP_LIMIT);
        if (closed) return;
        if (batch.ops.length === 0) break;
        lastSeq = batch.lastSeq;
        const payload = JSON.stringify({ ops: batch.ops, serverSeq: lastSeq });
        if (!enqueue(`id: ${lastSeq}\nevent: ops\ndata: ${payload}\n\n`)) return;
        if (batch.ops.length < SSE_CATCHUP_LIMIT) break;
      }

      const presence = await loadActivePresence(deps.pool, session.workspaceId, projectId, canvasId);
      if (closed) return;
      const presenceJson = JSON.stringify({ presence });
      if (forcePresence || presenceJson !== lastPresenceJson) {
        lastPresenceJson = presenceJson;
        enqueue(`event: presence\ndata: ${presenceJson}\n\n`);
      }
    } catch {
      // fail-open: terminate broken SSE stream cleanly so client reconnects via Last-Event-ID.
      closeStream();
    } finally {
      inFlight = false;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamCtrl = controller;
      if (combinedSignal.aborted) {
        closeStream();
        return;
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      if (!enqueue(': connected\n\n') || closed) return;
      void pollOnce(true);
      if (closed) return;
      pollTimer = setInterval(() => {
        void pollOnce(false);
      }, pollMs);
      pollTimer.unref?.();
      heartbeatTimer = setInterval(() => {
        enqueue(': heartbeat\n\n');
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

async function handleUpsertPresence(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  const auth = await authorizeCollabTarget(c, deps, session, projectId, false);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(c, MAX_PRESENCE_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const entry = sanitizePresenceEntry(parsed.body, {
    actorId: session.userId,
    displayNameFallback: session.displayName,
    nowMs: Date.now(),
  });
  if (!entry) {
    return jsonErr(c, 400, 'invalid_presence', 'Invalid presence payload');
  }

  const presence = await withTransaction(deps.pool, async (client) => {
    await pruneStalePresence(client, session.workspaceId, projectId, canvasId);
    await client.query(
      `INSERT INTO canvas_presence (workspace_id, project_id, canvas_id, actor_id, presence_json, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, now())
       ON CONFLICT (workspace_id, project_id, canvas_id, actor_id)
       DO UPDATE SET presence_json = EXCLUDED.presence_json, updated_at = now()`,
      [session.workspaceId, projectId, canvasId, entry.actorId, JSON.stringify(entry)],
    );
    return loadActivePresence(client, session.workspaceId, projectId, canvasId);
  });

  return c.json({ entry, presence }, 200, NO_STORE);
}

async function handleDeletePresence(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  projectId: string,
  canvasId: string,
): Promise<Response> {
  const csrfErr = checkOriginAndCsrf(c, deps, session);
  if (csrfErr) return csrfErr;
  const auth = await authorizeCollabTarget(c, deps, session, projectId, false);
  if (!auth.ok) return auth.response;

  await withTransaction(deps.pool, async (client) => {
    await pruneStalePresence(client, session.workspaceId, projectId, canvasId);
    await client.query(
      `DELETE FROM canvas_presence
       WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3 AND actor_id = $4`,
      [session.workspaceId, projectId, canvasId, session.userId],
    );
  });

  return c.json({ ok: true, actorId: session.userId }, 200, NO_STORE);
}

export async function handleCollabCloudRoute(
  c: Context,
  deps: CollabRouteDeps,
  session: CloudAuthSession,
  pathname: string,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice((deps.apiPrefix ?? standaloneApiPrefix).length);
  const match = /^\/cloud\/collab\/([^/]+)\/([^/]+)\/(state|ops|events|presence|compact)$/.exec(rel);
  if (!match) return jsonErr(c, 404, 'route_not_found', 'Route not found');

  const projectId = safeDecodeSegment(match[1]);
  const canvasId = safeDecodeSegment(match[2]);
  if (!projectId || !isSafeIdSegment(projectId)) return jsonErr(c, 400, 'invalid_project_id', 'Invalid project id');
  if (!canvasId || !isSafeIdSegment(canvasId)) return jsonErr(c, 400, 'invalid_canvas_id', 'Invalid canvas id');

  const action = match[3];
  if (action === 'state' && method === 'GET') return handleGetState(c, deps, session, projectId, canvasId);
  if (action === 'ops' && method === 'POST') return handlePostOps(c, deps, session, projectId, canvasId);
  if (action === 'compact' && method === 'POST') return handlePostCompact(c, deps, session, projectId, canvasId);
  if (action === 'events' && method === 'GET') return handleEventsStream(c, deps, session, projectId, canvasId);
  if (action === 'presence' && method === 'POST') return handleUpsertPresence(c, deps, session, projectId, canvasId);
  if (action === 'presence' && method === 'DELETE') return handleDeletePresence(c, deps, session, projectId, canvasId);
  return jsonErr(c, 404, 'route_not_found', 'Route not found');
}
