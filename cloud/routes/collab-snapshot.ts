import {
  applyCrdtOps,
  hydrateCrdtDocFromCanvas,
  isSafeCrdtKey,
  MAX_CRDT_ACTOR_ID_LEN,
  MAX_CRDT_OP_ID_LEN,
  mergeCrdtDocs,
  type CanvasCrdtDoc,
  type CrdtOp,
  type CrdtRegister,
} from '../../shared/canvas-crdt.ts';
import type { CanvasDocument } from '../../shared/types.ts';
import type { Queryable } from '../db.ts';
import { createCloudLogger, type CloudLogger } from '../logger.ts';

const defaultLogger = createCloudLogger();

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));

const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export type LoadOpsFn = (
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
  sinceSeq?: number,
  limit?: number,
) => Promise<{ ops: CrdtOp[]; lastSeq: number }>;

export interface CompactedSnapshot {
  lastSeq: number;
  doc: CanvasCrdtDoc;
}

export interface SnapshotBuildResult {
  doc: CanvasCrdtDoc;
  serverSeq: number;
  opsReplayed: number;
  lastCompactedSeq: number;
}

export function makeInitialCanvasDoc(projectId: string, canvasId: string): CanvasDocument {
  const nowIso = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: canvasId,
    projectId,
    name: 'Main',
    nodes: [],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    revision: 'crdt_0',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function validateRegisterMap(raw: unknown): Record<string, CrdtRegister> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, CrdtRegister> = {};
  for (const key of Object.keys(raw)) {
    if (!isSafeCrdtKey(key)) return undefined;
    const entry = raw[key];
    if (!isPlainObject(entry)) return undefined;
    if (entry.key !== key) return undefined;
    if (typeof entry.deleted !== 'boolean') return undefined;
    if (!isSafeNonNegInt(entry.clock)) return undefined;
    if (!isSafeCrdtKey(entry.actorId, MAX_CRDT_ACTOR_ID_LEN)) return undefined;
    if (!isSafeCrdtKey(entry.opId, MAX_CRDT_OP_ID_LEN)) return undefined;
    if (!isSafeNonNegInt(entry.ts)) return undefined;
    out[key] = {
      key,
      value: entry.deleted ? null : entry.value,
      deleted: entry.deleted,
      clock: entry.clock,
      actorId: entry.actorId,
      opId: entry.opId,
      ts: entry.ts,
    };
  }
  return out;
}

function validateCompactedDoc(
  raw: unknown,
  projectId: string,
  canvasId: string,
): { ok: true; doc: CanvasCrdtDoc } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'snapshot_not_object' };
  if (raw.version !== 1) return { ok: false, reason: 'snapshot_bad_version' };
  if (raw.projectId !== undefined && raw.projectId !== projectId) {
    return { ok: false, reason: 'snapshot_project_mismatch' };
  }
  if (raw.canvasId !== undefined && raw.canvasId !== canvasId) {
    return { ok: false, reason: 'snapshot_canvas_mismatch' };
  }
  if (!isSafeNonNegInt(raw.clock)) return { ok: false, reason: 'snapshot_bad_clock' };
  if (!isPlainObject(raw.stateVector)) return { ok: false, reason: 'snapshot_bad_state_vector' };

  const stateVector: Record<string, number> = {};
  for (const actorId of Object.keys(raw.stateVector)) {
    if (!isSafeCrdtKey(actorId, MAX_CRDT_ACTOR_ID_LEN)) {
      return { ok: false, reason: 'snapshot_bad_state_vector_key' };
    }
    const clock = raw.stateVector[actorId];
    if (!isSafeNonNegInt(clock)) {
      return { ok: false, reason: 'snapshot_bad_state_vector_value' };
    }
    stateVector[actorId] = clock;
  }

  const nodes = validateRegisterMap(raw.nodes);
  if (!nodes) return { ok: false, reason: 'snapshot_bad_nodes' };
  const edges = validateRegisterMap(raw.edges);
  if (!edges) return { ok: false, reason: 'snapshot_bad_edges' };
  const meta = validateRegisterMap(raw.meta);
  if (!meta) return { ok: false, reason: 'snapshot_bad_meta' };

  return {
    ok: true,
    doc: {
      version: 1,
      projectId,
      canvasId,
      clock: raw.clock,
      stateVector,
      nodes,
      edges,
      meta,
    },
  };
}

export async function loadCompactedDoc(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
  logger: CloudLogger = defaultLogger,
): Promise<CompactedSnapshot | undefined> {
  const res = await db.query<{ last_seq: string; doc_json: unknown }>(
    `SELECT last_seq::text, doc_json
     FROM canvas_crdt_snapshots
     WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3
     LIMIT 1`,
    [workspaceId, projectId, canvasId],
  );
  const row = res.rows[0];
  if (!row) return undefined;

  const lastSeq = Number(row.last_seq);
  if (!isSafeNonNegInt(lastSeq)) {
    logger.warn({
      event: 'COLLAB_SNAPSHOT_CORRUPT',
      wsId: workspaceId,
      errorCategory: 'snapshot_bad_last_seq',
    });
    return undefined;
  }

  const validated = validateCompactedDoc(row.doc_json, projectId, canvasId);
  if (!validated.ok) {
    logger.warn({
      event: 'COLLAB_SNAPSHOT_CORRUPT',
      wsId: workspaceId,
      errorCategory: validated.reason,
    });
    return undefined;
  }

  return { lastSeq, doc: validated.doc };
}

export async function saveCompactedSnapshot(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
  lastSeq: number,
  doc: CanvasCrdtDoc,
): Promise<boolean> {
  if (!isSafeNonNegInt(lastSeq)) {
    throw new RangeError('Snapshot lastSeq must be a non-negative safe integer');
  }
  const res = await db.query(
    `INSERT INTO canvas_crdt_snapshots
       (workspace_id, project_id, doc_kind, canvas_id, last_seq, doc_json, updated_at)
     VALUES ($1, $2, 'canvas', $3, $4::bigint, $5::jsonb, now())
     ON CONFLICT (workspace_id, project_id, canvas_id)
     DO UPDATE SET
       last_seq = EXCLUDED.last_seq,
       doc_json = EXCLUDED.doc_json,
       updated_at = now()
     WHERE canvas_crdt_snapshots.last_seq <= EXCLUDED.last_seq`,
    [workspaceId, projectId, canvasId, String(lastSeq), JSON.stringify(doc)],
  );
  return res.rowCount === 1;
}

export async function buildDocWithSnapshot(
  db: Queryable,
  workspaceId: string,
  projectId: string,
  canvasId: string,
  baseCanvas: Partial<CanvasDocument> | undefined,
  loadOpsFn: LoadOpsFn,
  logger: CloudLogger = defaultLogger,
): Promise<SnapshotBuildResult> {
  const snapshot = await loadCompactedDoc(db, workspaceId, projectId, canvasId, logger);
  const startSeq = snapshot ? snapshot.lastSeq : 0;
  const baseDoc = snapshot
    ? snapshot.doc
    : hydrateCrdtDocFromCanvas(baseCanvas ?? makeInitialCanvasDoc(projectId, canvasId), {
        projectId,
        canvasId,
      });

  const { ops, lastSeq } = await loadOpsFn(db, workspaceId, projectId, canvasId, startSeq);
  if (ops.length === 0) {
    return {
      doc: baseDoc,
      serverSeq: startSeq,
      opsReplayed: 0,
      lastCompactedSeq: startSeq,
    };
  }
  const applied = applyCrdtOps(baseDoc, ops);
  return {
    doc: mergeCrdtDocs(baseDoc, applied.doc),
    serverSeq: lastSeq,
    opsReplayed: ops.length,
    lastCompactedSeq: startSeq,
  };
}
