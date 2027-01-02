import {
  applyCrdtOps, cloneJsonSafe, compareLex, isPlainObject, isSafeCrdtKey, isSafeNonNegInt,
  MAX_CRDT_ACTOR_ID_LEN, MAX_CRDT_OP_ID_LEN, MAX_CRDT_OPS_BATCH, MAX_JSON_DEPTH,
  SAFE_ID_RE, UNSAFE_KEYS,
  type CanvasCrdtDoc, type CollabConnectOptions, type CollabPushResult, type CollabTransport,
  type CollabTransportHandlers, type CrdtCollection, type CrdtOp, type CrdtRegister,
  type PresenceEntry,
} from './canvas-crdt.ts';
import type { CanvasDocument, CanvasEdge, CanvasNode, CanvasViewport, ConsistencyLock } from './types.ts';

const EDITABLE_META_KEYS = ['name', 'viewport', 'consistencyLock'] as const;

export interface DiffCanvasCrdtOptions {
  actorId: string;
  clockBase?: number;
  ts?: number;
  opIdPrefix?: string;
}
export interface DiffCanvasCrdtResult { ops: CrdtOp[]; nextClock: number; }
export interface ApplyAndMaterializeOptions {
  projectId?: string;
  canvasId?: string;
  updatedAt?: string;
  fallbackName?: string;
}
export interface ApplyAndMaterializeResult {
  doc: CanvasCrdtDoc;
  canvas: CanvasDocument;
  changed: boolean;
  appliedOpIds: string[];
}
export interface SseCollabTransportTarget { projectId: string; canvasId: string; }
export interface SseCollabTransportAdapter {
  openStream: (
    options: CollabConnectOptions & { signal: AbortSignal },
    handlers: CollabTransportHandlers,
  ) => (() => void) | { close: () => void } | void;
  postOps: (target: SseCollabTransportTarget, ops: CrdtOp[]) => Promise<CollabPushResult>;
  sendPresence: (target: SseCollabTransportTarget, entry: PresenceEntry) => Promise<void>;
  leavePresence?: (target: SseCollabTransportTarget) => Promise<void>;
}

/** Key-order-independent JSON serialization matching `cloneJsonSafe` filtering. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH || value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(rec).filter((k) => !UNSAFE_KEYS.has(k)).sort(compareLex)) {
    const item = rec[key];
    if (item !== undefined && typeof item !== 'function' && typeof item !== 'symbol') {
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item, depth + 1)}`);
    }
  }
  return `{${parts.join(',')}}`;
}

function diffCollection(
  collection: 'nodes' | 'edges',
  prevBucket: Record<string, CrdtRegister>,
  nextItems: readonly unknown[] | undefined,
  emit: (collection: CrdtCollection, key: string, value: unknown, deleted: boolean) => void,
): void {
  if (!Array.isArray(nextItems)) return;
  const nextMap = new Map<string, unknown>();
  for (const item of nextItems) {
    if (isPlainObject(item) && isSafeCrdtKey(item.id)) nextMap.set(item.id, cloneJsonSafe(item));
  }
  const allKeys = new Set<string>(Object.keys(prevBucket).filter((k) => isSafeCrdtKey(k)));
  for (const key of nextMap.keys()) allKeys.add(key);
  for (const key of [...allKeys].sort(compareLex)) {
    const prevReg = Object.hasOwn(prevBucket, key) ? prevBucket[key] : undefined;
    const isAlive = Boolean(prevReg && !prevReg.deleted);
    if (!nextMap.has(key)) {
      if (isAlive) emit(collection, key, null, true);
      continue;
    }
    const nextVal = nextMap.get(key);
    if (!isAlive || canonicalJson(prevReg?.value) !== canonicalJson(nextVal)) emit(collection, key, nextVal, false);
  }
}

export function diffCanvasToCrdtOps(
  prevDoc: CanvasCrdtDoc,
  nextCanvas: Partial<CanvasDocument>,
  options: DiffCanvasCrdtOptions,
): DiffCanvasCrdtResult {
  if (!isSafeCrdtKey(options.actorId, MAX_CRDT_ACTOR_ID_LEN) || !SAFE_ID_RE.test(options.actorId)) {
    throw new Error('Invalid CRDT actorId');
  }
  const prefix = options.opIdPrefix ?? 'op';
  if (!isSafeCrdtKey(prefix, 64) || !SAFE_ID_RE.test(prefix)) throw new Error('Invalid CRDT opIdPrefix');
  const clockBase = options.clockBase !== undefined && isSafeNonNegInt(options.clockBase) ? options.clockBase : 0;
  const ts = options.ts !== undefined && isSafeNonNegInt(options.ts) ? options.ts : Date.now();
  let nextClock = Math.max(isSafeNonNegInt(prevDoc.clock) ? prevDoc.clock : 0, clockBase);
  const ops: CrdtOp[] = [];
  const emit = (collection: CrdtCollection, key: string, value: unknown, deleted: boolean): void => {
    const seq = ops.length;
    nextClock += 1;
    const opId = `${prefix}:${options.actorId}:${nextClock}:${seq}`;
    if (opId.length > MAX_CRDT_OP_ID_LEN || !SAFE_ID_RE.test(opId)) throw new Error('Generated CRDT opId exceeds safety constraints');
    ops.push({ opId, actorId: options.actorId, clock: nextClock, collection, key, value: deleted ? null : cloneJsonSafe(value), deleted, ts });
  };
  diffCollection('nodes', prevDoc.nodes, nextCanvas.nodes, emit);
  diffCollection('edges', prevDoc.edges, nextCanvas.edges, emit);
  const rec = nextCanvas as Record<string, unknown>;
  for (const field of EDITABLE_META_KEYS) {
    const prevReg = Object.hasOwn(prevDoc.meta, field) ? prevDoc.meta[field] : undefined;
    const isAlive = Boolean(prevReg && !prevReg.deleted);
    const rawVal = rec[field];
    if (rawVal === undefined) {
      if (isAlive && (field !== 'name' || Object.hasOwn(rec, field))) emit('meta', field, null, true);
      continue;
    }
    const cloned = cloneJsonSafe(rawVal);
    if (!isAlive || canonicalJson(prevReg?.value) !== canonicalJson(cloned)) emit('meta', field, cloned, false);
  }
  return { ops, nextClock };
}

function materializeCollection<T extends { id: string }>(prevItems: readonly T[], bucket: Record<string, CrdtRegister>): T[] {
  const prevById = new Map<string, T>();
  for (const item of prevItems) {
    if (isPlainObject(item) && isSafeCrdtKey(item.id)) prevById.set(item.id, item);
  }
  const out: T[] = [];
  for (const key of Object.keys(bucket).sort(compareLex)) {
    if (!isSafeCrdtKey(key) || !Object.hasOwn(bucket, key)) continue;
    const reg = bucket[key];
    if (reg.deleted || !isPlainObject(reg.value)) continue;
    const prev = prevById.get(key);
    out.push(prev && canonicalJson(prev) === canonicalJson(reg.value) ? prev : (cloneJsonSafe(reg.value) as T));
  }
  return out;
}

function resolveViewport(value: unknown): CanvasViewport | undefined {
  if (!isPlainObject(value)) return undefined;
  const { x, y, zoom } = value;
  const valid = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) && typeof zoom === 'number' && Number.isFinite(zoom);
  return valid ? { x, y, zoom } : undefined;
}

function resolveOptionalMeta<T>(
  meta: Record<string, CrdtRegister>,
  key: 'viewport' | 'consistencyLock',
  baseValue: T | undefined,
  decode: (raw: unknown) => T | undefined,
): T | undefined {
  if (!Object.hasOwn(meta, key)) return baseValue;
  const reg = meta[key];
  if (reg.deleted) return undefined;
  const decoded = decode(reg.value);
  if (decoded === undefined) return undefined;
  return baseValue !== undefined && canonicalJson(baseValue) === canonicalJson(decoded) ? baseValue : decoded;
}

/**
 * Applies incoming CRDT ops and materializes a CanvasDocument while keeping
 * exact object references for untouched nodes, edges, viewport, and consistencyLock.
 */
export function applyCrdtOpsAndMaterialize(
  baseCanvas: CanvasDocument,
  doc: CanvasCrdtDoc,
  ops: readonly CrdtOp[],
  options?: ApplyAndMaterializeOptions,
): ApplyAndMaterializeResult {
  const res = applyCrdtOps(doc, ops);
  if (res.applied.length === 0) return { doc: res.doc, canvas: baseCanvas, changed: false, appliedOpIds: [] };
  const nextDoc = res.doc;
  const nameReg = Object.hasOwn(nextDoc.meta, 'name') ? nextDoc.meta.name : undefined;
  const name = nameReg && !nameReg.deleted && typeof nameReg.value === 'string' && nameReg.value.trim()
    ? nameReg.value
    : (baseCanvas.name || options?.fallbackName || 'Main');
  const canvas: CanvasDocument = {
    id: baseCanvas.id || nextDoc.canvasId || options?.canvasId || '',
    projectId: baseCanvas.projectId || nextDoc.projectId || options?.projectId || '',
    name,
    nodes: materializeCollection<CanvasNode>(baseCanvas.nodes, nextDoc.nodes),
    edges: materializeCollection<CanvasEdge>(baseCanvas.edges, nextDoc.edges),
    createdAt: baseCanvas.createdAt,
    updatedAt: options?.updatedAt ?? baseCanvas.updatedAt,
  };
  if (baseCanvas.schemaVersion !== undefined) canvas.schemaVersion = baseCanvas.schemaVersion;
  if (baseCanvas.revision !== undefined) canvas.revision = baseCanvas.revision;
  const viewport = resolveOptionalMeta(nextDoc.meta, 'viewport', baseCanvas.viewport, resolveViewport);
  if (viewport !== undefined) canvas.viewport = viewport;
  const lock = resolveOptionalMeta(nextDoc.meta, 'consistencyLock', baseCanvas.consistencyLock, (raw) =>
    isPlainObject(raw) ? (cloneJsonSafe(raw) as ConsistencyLock) : undefined,
  );
  if (lock !== undefined) canvas.consistencyLock = lock;
  return { doc: nextDoc, canvas, changed: true, appliedOpIds: res.applied.map((entry) => entry.opId) };
}

export function chunkCrdtOps(ops: readonly CrdtOp[], maxBatch = MAX_CRDT_OPS_BATCH): CrdtOp[][] {
  const size = Number.isSafeInteger(maxBatch) && maxBatch > 0 ? maxBatch : MAX_CRDT_OPS_BATCH;
  const chunks: CrdtOp[][] = [];
  for (let i = 0; i < ops.length; i += size) chunks.push(ops.slice(i, i + size));
  return chunks;
}

export function createSseCollabTransport(adapter: SseCollabTransportAdapter): CollabTransport {
  let activeAbort: AbortController | null = null;
  let activeCleanup: (() => void) | null = null;
  let target: SseCollabTransportTarget | null = null;
  let currentHandlers: CollabTransportHandlers | null = null;
  let externalSignal: AbortSignal | null = null;
  let onExternalAbort: (() => void) | null = null;

  const cleanup = (emitClosed: boolean): void => {
    const [handlers, abortCtrl, streamStop, extSig, extCb] = [currentHandlers, activeAbort, activeCleanup, externalSignal, onExternalAbort];
    activeAbort = null; activeCleanup = null; currentHandlers = null; externalSignal = null; onExternalAbort = null; target = null;
    if (extSig && extCb) extSig.removeEventListener('abort', extCb);
    abortCtrl?.abort();
    streamStop?.();
    if (emitClosed && handlers) handlers.onStateChange?.('closed');
  };

  return {
    kind: 'sse',
    connect(options: CollabConnectOptions, handlers: CollabTransportHandlers): void {
      cleanup(false);
      if (options.signal?.aborted) { handlers.onStateChange?.('closed'); return; }
      const controller = new AbortController();
      activeAbort = controller;
      target = { projectId: options.projectId, canvasId: options.canvasId };
      currentHandlers = handlers;
      if (options.signal) {
        externalSignal = options.signal;
        onExternalAbort = () => cleanup(true);
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      handlers.onStateChange?.('connecting');
      let handle: (() => void) | { close: () => void } | void;
      try {
        handle = adapter.openStream({ ...options, signal: controller.signal }, handlers);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        cleanup(false);
        handlers.onStateChange?.('error');
        handlers.onError?.(error);
        throw error;
      }
      const stop = typeof handle === 'function' ? handle : handle && typeof handle.close === 'function' ? () => handle.close() : null;
      if (activeAbort !== controller) { stop?.(); return; }
      activeCleanup = stop;
    },
    disconnect(): void { cleanup(true); },
    async pushOps(ops: CrdtOp[]): Promise<CollabPushResult> {
      if (!target) throw new Error('Collab transport is not connected');
      if (ops.length === 0) return { serverSeq: 0, accepted: 0, duplicated: 0 };
      const activeTarget = target;
      let serverSeq = 0; let accepted = 0; let duplicated = 0;
      for (const batch of chunkCrdtOps(ops, MAX_CRDT_OPS_BATCH)) {
        const res = await adapter.postOps(activeTarget, batch);
        if (res.serverSeq > serverSeq) serverSeq = res.serverSeq;
        accepted += res.accepted;
        duplicated += res.duplicated;
      }
      return { serverSeq, accepted, duplicated };
    },
    sendPresence(entry: PresenceEntry): Promise<void> {
      return target ? adapter.sendPresence(target, entry) : Promise.reject(new Error('Collab transport is not connected'));
    },
    leavePresence(): Promise<void> {
      return !target || !adapter.leavePresence ? Promise.resolve() : adapter.leavePresence(target);
    },
  };
}
