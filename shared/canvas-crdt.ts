import type { CanvasDocument, CanvasEdge, CanvasNode, CanvasViewport, ConsistencyLock } from './types.ts';

export type CrdtCollection = 'nodes' | 'edges' | 'meta';

export interface CrdtOp {
  opId: string;
  actorId: string;
  clock: number;
  collection: CrdtCollection;
  key: string;
  value: unknown;
  deleted: boolean;
  ts: number;
}

export interface CrdtRegister {
  key: string;
  value: unknown;
  deleted: boolean;
  clock: number;
  actorId: string;
  opId: string;
  ts: number;
}

export type CrdtStateVector = Record<string, number>;

export interface CanvasCrdtDoc {
  version: 1;
  projectId: string;
  canvasId: string;
  clock: number;
  stateVector: CrdtStateVector;
  nodes: Record<string, CrdtRegister>;
  edges: Record<string, CrdtRegister>;
  meta: Record<string, CrdtRegister>;
}

export interface PresenceEntry {
  actorId: string;
  displayName: string;
  color: string;
  cursor: { x: number; y: number } | null;
  selectedNodeIds: string[];
  activeTool?: string;
  updatedAt: number;
}

export type CollabTransportKind = 'sse' | 'ws';

export interface CollabTransportHandlers {
  onOps: (ops: CrdtOp[], serverSeq: number) => void;
  onPresence: (entries: PresenceEntry[]) => void;
  onStateChange?: (state: 'connecting' | 'open' | 'closed' | 'error') => void;
  onError?: (error: Error) => void;
}

export interface CollabConnectOptions {
  projectId: string;
  canvasId: string;
  sinceSeq?: number;
  signal?: AbortSignal;
}

export interface CollabPushResult {
  serverSeq: number;
  accepted: number;
  duplicated: number;
}

export interface CollabTransport {
  readonly kind: CollabTransportKind;
  connect(options: CollabConnectOptions, handlers: CollabTransportHandlers): Promise<void> | void;
  disconnect(): void;
  pushOps(ops: CrdtOp[]): Promise<CollabPushResult>;
  sendPresence(entry: PresenceEntry): Promise<void>;
  leavePresence?(): Promise<void>;
}

export const MAX_CRDT_OPS_BATCH = 200;
export const MAX_CRDT_CLOCK_JUMP = 1_000_000;
export const PRESENCE_TTL_MS = 45_000;
export const MAX_CRDT_KEY_LEN = 256;
export const MAX_CRDT_ACTOR_ID_LEN = 128;
export const MAX_CRDT_OP_ID_LEN = 160;
export const MAX_PRESENCE_SELECTED_NODES = 50;
export const MAX_PRESENCE_COORD = 1_000_000;
export const MAX_PRESENCE_NAME_LEN = 48;

const SEED_ACTOR_ID = '__seed__';
export const MAX_JSON_DEPTH = 24;
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const COLLECTIONS: readonly CrdtCollection[] = ['nodes', 'edges', 'meta'];
const COLLECTION_SET: ReadonlySet<string> = new Set(COLLECTIONS);
export const SAFE_ID_RE = /^[A-Za-z0-9._:@-]{1,160}$/;
const SAFE_NODE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_TOOL_RE = /^[A-Za-z0-9_-]{1,32}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UNIX_PATH_RE = /\/(?:Users|home|tmp|var|etc|opt|private|root|data)\/[^\s"')\]}>,;]*/gi;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s"')\]}>,;]*/g;
const FILE_URL_RE = /file:\/\/[^\s"')\]}>,;]*/gi;
const HTTP_URL_RE = /https?:\/\/[^\s"')\]}>,;]*/gi;
const SECRET_PREFIX_RE = /\b(?:sk|pk|ghp|gho|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{8,}\b/g;

const PRESENCE_PALETTE: readonly string[] = [
  '#2563eb',
  '#7c3aed',
  '#059669',
  '#d97706',
  '#dc2626',
  '#0891b2',
  '#db2777',
  '#4f46e5',
];

const HYDRATED_META_KEYS = [
  'name',
  'viewport',
  'consistencyLock',
  'schemaVersion',
  'revision',
  'createdAt',
  'updatedAt',
] as const;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function compareLex(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isSafeCrdtKey(value: unknown, maxLen = MAX_CRDT_KEY_LEN): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !UNSAFE_KEYS.has(value) &&
    !hasControlChar(value)
  );
}

export function cloneJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) return null;
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonSafe(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k) || v === undefined || typeof v === 'function' || typeof v === 'symbol') {
        continue;
      }
      out[k] = cloneJsonSafe(v, depth + 1);
    }
    return out;
  }
  return null;
}

export interface CrdtStamp {
  clock: number;
  actorId: string;
  opId: string;
  deleted: boolean;
}

/**
 * Total order over CRDT writes:
 * Lamport clock -> lexicographic actorId -> lexicographic opId -> tombstone tie-break.
 * Guarantees commutativity, associativity, and idempotency independent of delivery order.
 */
export function compareCrdtStamp(a: CrdtStamp, b: CrdtStamp): number {
  if (a.clock !== b.clock) return a.clock < b.clock ? -1 : 1;
  const actorCmp = compareLex(a.actorId, b.actorId);
  if (actorCmp !== 0) return actorCmp;
  const opCmp = compareLex(a.opId, b.opId);
  if (opCmp !== 0) return opCmp;
  if (a.deleted === b.deleted) return 0;
  return a.deleted ? 1 : -1;
}

export function validateCrdtOp(
  raw: unknown,
): { ok: true; op: CrdtOp } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'op_not_object' };
  if (!isSafeCrdtKey(raw.opId, MAX_CRDT_OP_ID_LEN) || !SAFE_ID_RE.test(raw.opId)) {
    return { ok: false, reason: 'invalid_op_id' };
  }
  if (!isSafeCrdtKey(raw.actorId, MAX_CRDT_ACTOR_ID_LEN) || !SAFE_ID_RE.test(raw.actorId)) {
    return { ok: false, reason: 'invalid_actor_id' };
  }
  if (!isSafeNonNegInt(raw.clock)) {
    return { ok: false, reason: 'invalid_clock' };
  }
  if (typeof raw.collection !== 'string' || !COLLECTION_SET.has(raw.collection)) {
    return { ok: false, reason: 'invalid_collection' };
  }
  if (!isSafeCrdtKey(raw.key, MAX_CRDT_KEY_LEN)) {
    return { ok: false, reason: 'invalid_key' };
  }
  if (typeof raw.deleted !== 'boolean') {
    return { ok: false, reason: 'invalid_deleted_flag' };
  }
  const ts = raw.ts === undefined ? 0 : raw.ts;
  if (!isSafeNonNegInt(ts)) {
    return { ok: false, reason: 'invalid_ts' };
  }
  const op: CrdtOp = {
    opId: raw.opId,
    actorId: raw.actorId,
    clock: raw.clock,
    collection: raw.collection as CrdtCollection,
    key: raw.key,
    value: raw.deleted ? null : cloneJsonSafe(raw.value),
    deleted: raw.deleted,
    ts,
  };
  return { ok: true, op };
}

function cloneRegister(reg: CrdtRegister): CrdtRegister {
  return {
    key: reg.key,
    value: reg.deleted ? null : cloneJsonSafe(reg.value),
    deleted: reg.deleted,
    clock: reg.clock,
    actorId: reg.actorId,
    opId: reg.opId,
    ts: reg.ts,
  };
}

function cloneCollection(src: Record<string, CrdtRegister>): Record<string, CrdtRegister> {
  const out: Record<string, CrdtRegister> = {};
  for (const key of Object.keys(src)) {
    if (!isSafeCrdtKey(key)) continue;
    out[key] = cloneRegister(src[key]);
  }
  return out;
}

function cloneStateVector(src: CrdtStateVector): CrdtStateVector {
  const out: CrdtStateVector = {};
  for (const actorId of Object.keys(src)) {
    if (!isSafeCrdtKey(actorId, MAX_CRDT_ACTOR_ID_LEN)) continue;
    const val = src[actorId];
    if (isSafeNonNegInt(val)) out[actorId] = val;
  }
  return out;
}

function bumpVector(vector: CrdtStateVector, actorId: string, clock: number): void {
  if (!isSafeCrdtKey(actorId, MAX_CRDT_ACTOR_ID_LEN) || !isSafeNonNegInt(clock)) return;
  if (!Object.hasOwn(vector, actorId) || clock > vector[actorId]) {
    vector[actorId] = clock;
  }
}

export function createEmptyCrdtDoc(projectId: string, canvasId: string): CanvasCrdtDoc {
  return {
    version: 1,
    projectId,
    canvasId,
    clock: 0,
    stateVector: {},
    nodes: {},
    edges: {},
    meta: {},
  };
}

export function hydrateCrdtDocFromCanvas(
  canvas: Partial<CanvasDocument> & { id?: string; projectId?: string },
  options?: {
    projectId?: string;
    canvasId?: string;
    actorId?: string;
    clock?: number;
    ts?: number;
  },
): CanvasCrdtDoc {
  const projectId = options?.projectId ?? (typeof canvas.projectId === 'string' ? canvas.projectId : '');
  const canvasId = options?.canvasId ?? (typeof canvas.id === 'string' ? canvas.id : '');
  const actorId = options?.actorId && isSafeCrdtKey(options.actorId, MAX_CRDT_ACTOR_ID_LEN)
    ? options.actorId
    : SEED_ACTOR_ID;
  const clock = options?.clock !== undefined && isSafeNonNegInt(options.clock) ? options.clock : 0;
  const ts = options?.ts !== undefined && isSafeNonNegInt(options.ts) ? options.ts : 0;

  const doc = createEmptyCrdtDoc(projectId, canvasId);
  let seeded = false;

  if (Array.isArray(canvas.nodes)) {
    for (const node of canvas.nodes) {
      if (!isPlainObject(node) || !isSafeCrdtKey(node.id)) continue;
      doc.nodes[node.id] = {
        key: node.id,
        value: cloneJsonSafe(node),
        deleted: false,
        clock,
        actorId,
        opId: `seed:node:${node.id}`,
        ts,
      };
      seeded = true;
    }
  }

  if (Array.isArray(canvas.edges)) {
    for (const edge of canvas.edges) {
      if (!isPlainObject(edge) || !isSafeCrdtKey(edge.id)) continue;
      doc.edges[edge.id] = {
        key: edge.id,
        value: cloneJsonSafe(edge),
        deleted: false,
        clock,
        actorId,
        opId: `seed:edge:${edge.id}`,
        ts,
      };
      seeded = true;
    }
  }

  for (const field of HYDRATED_META_KEYS) {
    const val = (canvas as Record<string, unknown>)[field];
    if (val === undefined) continue;
    doc.meta[field] = {
      key: field,
      value: cloneJsonSafe(val),
      deleted: false,
      clock,
      actorId,
      opId: `seed:meta:${field}`,
      ts,
    };
    seeded = true;
  }

  if (seeded) {
    doc.clock = clock;
    bumpVector(doc.stateVector, actorId, clock);
  }
  return doc;
}

export function applyCrdtOps(
  doc: CanvasCrdtDoc,
  ops: readonly CrdtOp[],
): { doc: CanvasCrdtDoc; applied: CrdtOp[]; rejected: CrdtOp[] } {
  const next: CanvasCrdtDoc = {
    version: 1,
    projectId: doc.projectId,
    canvasId: doc.canvasId,
    clock: doc.clock,
    stateVector: cloneStateVector(doc.stateVector),
    nodes: cloneCollection(doc.nodes),
    edges: cloneCollection(doc.edges),
    meta: cloneCollection(doc.meta),
  };
  const applied: CrdtOp[] = [];
  const rejected: CrdtOp[] = [];

  for (const rawOp of ops) {
    const checked = validateCrdtOp(rawOp);
    if (!checked.ok) {
      rejected.push(rawOp);
      continue;
    }
    const op = checked.op;
    const bucket = next[op.collection];
    const current = Object.hasOwn(bucket, op.key) ? bucket[op.key] : undefined;
    if (!current || compareCrdtStamp(op, current) > 0) {
      bucket[op.key] = {
        key: op.key,
        value: op.deleted ? null : cloneJsonSafe(op.value),
        deleted: op.deleted,
        clock: op.clock,
        actorId: op.actorId,
        opId: op.opId,
        ts: op.ts,
      };
      applied.push(op);
    }
    if (op.clock > next.clock) next.clock = op.clock;
    bumpVector(next.stateVector, op.actorId, op.clock);
  }

  return { doc: next, applied, rejected };
}

function mergeCollection(
  a: Record<string, CrdtRegister>,
  b: Record<string, CrdtRegister>,
): Record<string, CrdtRegister> {
  const out: Record<string, CrdtRegister> = {};
  for (const key of Object.keys(a)) {
    if (!isSafeCrdtKey(key)) continue;
    out[key] = cloneRegister(a[key]);
  }
  for (const key of Object.keys(b)) {
    if (!isSafeCrdtKey(key)) continue;
    const incoming = b[key];
    const existing = Object.hasOwn(out, key) ? out[key] : undefined;
    if (!existing || compareCrdtStamp(incoming, existing) > 0) {
      out[key] = cloneRegister(incoming);
    }
  }
  return out;
}

export function mergeCrdtDocs(a: CanvasCrdtDoc, b: CanvasCrdtDoc): CanvasCrdtDoc {
  if (a.projectId && b.projectId && a.projectId !== b.projectId) {
    throw new Error('Cannot merge CRDT docs from different projects');
  }
  if (a.canvasId && b.canvasId && a.canvasId !== b.canvasId) {
    throw new Error('Cannot merge CRDT docs from different canvases');
  }
  const stateVector = cloneStateVector(a.stateVector);
  for (const actorId of Object.keys(b.stateVector)) {
    if (!isSafeCrdtKey(actorId, MAX_CRDT_ACTOR_ID_LEN)) continue;
    const clock = b.stateVector[actorId];
    if (isSafeNonNegInt(clock)) bumpVector(stateVector, actorId, clock);
  }
  return {
    version: 1,
    projectId: a.projectId || b.projectId,
    canvasId: a.canvasId || b.canvasId,
    clock: Math.max(a.clock, b.clock),
    stateVector,
    nodes: mergeCollection(a.nodes, b.nodes),
    edges: mergeCollection(a.edges, b.edges),
    meta: mergeCollection(a.meta, b.meta),
  };
}

export function computeCrdtDelta(
  doc: CanvasCrdtDoc,
  sinceVector: CrdtStateVector,
): CrdtOp[] {
  const ops: CrdtOp[] = [];
  for (const collection of COLLECTIONS) {
    const bucket = doc[collection];
    for (const key of Object.keys(bucket)) {
      if (!isSafeCrdtKey(key)) continue;
      const reg = bucket[key];
      const known = Object.hasOwn(sinceVector, reg.actorId) ? sinceVector[reg.actorId] : undefined;
      if (known === undefined || reg.clock > known) {
        ops.push({
          opId: reg.opId,
          actorId: reg.actorId,
          clock: reg.clock,
          collection,
          key: reg.key,
          value: reg.deleted ? null : cloneJsonSafe(reg.value),
          deleted: reg.deleted,
          ts: reg.ts,
        });
      }
    }
  }
  ops.sort((a, b) => {
    const stampCmp = compareCrdtStamp(a, b);
    if (stampCmp !== 0) return stampCmp;
    const colCmp = compareLex(a.collection, b.collection);
    if (colCmp !== 0) return colCmp;
    return compareLex(a.key, b.key);
  });
  return ops;
}

export function materializeCanvasFromCrdt(
  doc: CanvasCrdtDoc,
  fallback?: {
    projectId?: string;
    canvasId?: string;
    name?: string;
    createdAt?: string;
    updatedAt?: string;
    revision?: string;
  },
): CanvasDocument {
  const nodes: CanvasNode[] = [];
  for (const key of Object.keys(doc.nodes).sort(compareLex)) {
    if (!Object.hasOwn(doc.nodes, key)) continue;
    const reg = doc.nodes[key];
    if (reg.deleted || !isPlainObject(reg.value)) continue;
    nodes.push(cloneJsonSafe(reg.value) as CanvasNode);
  }

  const edges: CanvasEdge[] = [];
  for (const key of Object.keys(doc.edges).sort(compareLex)) {
    if (!Object.hasOwn(doc.edges, key)) continue;
    const reg = doc.edges[key];
    if (reg.deleted || !isPlainObject(reg.value)) continue;
    edges.push(cloneJsonSafe(reg.value) as CanvasEdge);
  }

  const readMeta = (field: string): unknown => {
    if (!Object.hasOwn(doc.meta, field)) return undefined;
    const reg = doc.meta[field];
    return reg.deleted ? undefined : reg.value;
  };

  const rawName = readMeta('name');
  const rawCreatedAt = readMeta('createdAt');
  const rawUpdatedAt = readMeta('updatedAt');
  const rawRevision = readMeta('revision');
  const rawSchemaVersion = readMeta('schemaVersion');
  const rawViewport = readMeta('viewport');
  const rawConsistencyLock = readMeta('consistencyLock');

  const nowFallback = fallback?.updatedAt ?? fallback?.createdAt ?? new Date(0).toISOString();
  const canvas: CanvasDocument = {
    id: doc.canvasId || fallback?.canvasId || '',
    projectId: doc.projectId || fallback?.projectId || '',
    name: typeof rawName === 'string' && rawName.trim() ? rawName : (fallback?.name ?? 'Main'),
    nodes,
    edges,
    createdAt: typeof rawCreatedAt === 'string' && rawCreatedAt ? rawCreatedAt : (fallback?.createdAt ?? nowFallback),
    updatedAt: typeof rawUpdatedAt === 'string' && rawUpdatedAt ? rawUpdatedAt : nowFallback,
  };

  if (typeof rawSchemaVersion === 'number' && Number.isSafeInteger(rawSchemaVersion) && rawSchemaVersion > 0) {
    canvas.schemaVersion = rawSchemaVersion;
  }
  if (typeof fallback?.revision === 'string' && fallback.revision) {
    canvas.revision = fallback.revision;
  } else if (typeof rawRevision === 'string' && rawRevision) {
    canvas.revision = rawRevision;
  }
  if (isPlainObject(rawViewport)) {
    const x = rawViewport.x;
    const y = rawViewport.y;
    const zoom = rawViewport.zoom;
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) && typeof zoom === 'number' && Number.isFinite(zoom)) {
      canvas.viewport = { x, y, zoom } satisfies CanvasViewport;
    }
  }
  if (isPlainObject(rawConsistencyLock)) {
    canvas.consistencyLock = cloneJsonSafe(rawConsistencyLock) as ConsistencyLock;
  }

  return canvas;
}

function hashColor(actorId: string): string {
  let hash = 0;
  for (let i = 0; i < actorId.length; i += 1) {
    hash = ((hash << 5) - hash + actorId.charCodeAt(i)) | 0;
  }
  return PRESENCE_PALETTE[Math.abs(hash) % PRESENCE_PALETTE.length];
}

function clampCoord(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(-MAX_PRESENCE_COORD, Math.min(MAX_PRESENCE_COORD, Math.round(value * 100) / 100));
}

function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Collaborator';
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += raw[i];
  }
  cleaned = cleaned
    .replace(EMAIL_RE, '')
    .replace(FILE_URL_RE, '')
    .replace(HTTP_URL_RE, '')
    .replace(UNIX_PATH_RE, '')
    .replace(WIN_PATH_RE, '')
    .replace(SECRET_PREFIX_RE, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PRESENCE_NAME_LEN)
    .trim();
  return cleaned || 'Collaborator';
}

export function sanitizePresenceEntry(
  raw: unknown,
  options?: { actorId?: string; displayNameFallback?: string; nowMs?: number },
): PresenceEntry | undefined {
  const input = isPlainObject(raw) ? raw : {};
  const rawActorId = options?.actorId ?? input.actorId;
  if (
    typeof rawActorId !== 'string' ||
    !rawActorId ||
    rawActorId.length > MAX_CRDT_ACTOR_ID_LEN ||
    hasControlChar(rawActorId) ||
    rawActorId.includes('@') ||
    !SAFE_NODE_ID_RE.test(rawActorId)
  ) {
    return undefined;
  }

  const rawName = typeof input.displayName === 'string' && input.displayName.trim()
    ? input.displayName
    : options?.displayNameFallback;
  const displayName = sanitizeDisplayName(rawName);
  const color = typeof input.color === 'string' && HEX_COLOR_RE.test(input.color)
    ? input.color.toLowerCase()
    : hashColor(rawActorId);

  let cursor: { x: number; y: number } | null = null;
  if (isPlainObject(input.cursor)) {
    const x = clampCoord(input.cursor.x);
    const y = clampCoord(input.cursor.y);
    if (x !== undefined && y !== undefined) cursor = { x, y };
  }

  const selectedNodeIds: string[] = [];
  if (Array.isArray(input.selectedNodeIds)) {
    const seen = new Set<string>();
    for (const item of input.selectedNodeIds) {
      if (selectedNodeIds.length >= MAX_PRESENCE_SELECTED_NODES) break;
      if (typeof item !== 'string' || !SAFE_NODE_ID_RE.test(item) || seen.has(item)) continue;
      seen.add(item);
      selectedNodeIds.push(item);
    }
  }

  const entry: PresenceEntry = {
    actorId: rawActorId,
    displayName,
    color,
    cursor,
    selectedNodeIds,
    updatedAt: options?.nowMs !== undefined && isSafeNonNegInt(options.nowMs) ? options.nowMs : Date.now(),
  };

  if (typeof input.activeTool === 'string' && SAFE_TOOL_RE.test(input.activeTool)) {
    entry.activeTool = input.activeTool;
  }

  return entry;
}

export {
  applyCrdtOpsAndMaterialize,
  canonicalJson,
  chunkCrdtOps,
  createSseCollabTransport,
  diffCanvasToCrdtOps,
  type ApplyAndMaterializeOptions,
  type ApplyAndMaterializeResult,
  type DiffCanvasCrdtOptions,
  type DiffCanvasCrdtResult,
  type SseCollabTransportAdapter,
  type SseCollabTransportTarget,
} from './canvas-crdt-diff.ts';
