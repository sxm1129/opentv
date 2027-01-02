import {
  MAX_CRDT_OPS_BATCH, applyCrdtOps, applyCrdtOpsAndMaterialize, chunkCrdtOps, compareCrdtStamp,
  createEmptyCrdtDoc, diffCanvasToCrdtOps, hydrateCrdtDocFromCanvas, materializeCanvasFromCrdt,
  type CanvasCrdtDoc, type CrdtOp,
} from '../../../../shared/canvas-crdt.ts';
import type { CanvasDocument } from '../../../../shared/types.ts';
import {
  CollabApiError, type CollabCrdtOp, type CollabEventStreamHandlers, type CollabOpsResult,
  type CollabPresenceInput, type CollabPresencePeer, type CollabStateResponse, type CollabSyncStatus,
} from '../../api/cloud-collab.ts';

export interface CollabStoreSlice { canvases: Record<string, CanvasDocument>; selectedNodeIds: string[]; }
export interface CollabStoreLike {
  getState(): CollabStoreSlice;
  setState(updater: (state: CollabStoreSlice) => Partial<CollabStoreSlice>): void;
  subscribe(listener: () => void): () => void;
}
export interface CollabSyncClient {
  getState(projectId: string, canvasId: string, signal?: AbortSignal): Promise<CollabStateResponse>;
  postOps(projectId: string, canvasId: string, ops: readonly CollabCrdtOp[], signal?: AbortSignal): Promise<CollabOpsResult>;
  upsertPresence(projectId: string, canvasId: string, input: CollabPresenceInput, signal?: AbortSignal): Promise<CollabPresencePeer[]>;
  deletePresence(projectId: string, canvasId: string, signal?: AbortSignal): Promise<void>;
  openStream(projectId: string, canvasId: string, handlers: CollabEventStreamHandlers): () => void;
}
export interface StageElementLike {
  addEventListener(type: string, listener: (ev: Event) => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
  getBoundingClientRect(): { left: number; top: number };
}
export interface CollabSyncSnapshot {
  syncStatus: CollabSyncStatus; peers: CollabPresencePeer[]; pendingCount: number;
  readOnly: boolean; unavailable: boolean; lastSeq: number;
}
export interface CollabSyncControllerOptions {
  projectId: string; canvasId: string; actorId?: string; displayName?: string; isViewer: boolean;
  store: CollabStoreLike; client: CollabSyncClient;
  rememberBase?: (previous: CanvasDocument | undefined, current: CanvasDocument) => void;
  stageElement?: StageElementLike | null;
  debounceMs?: number; cursorThrottleMs?: number; selectionDebounceMs?: number;
  maxPendingOps?: number; maxSeenOpIds?: number; maxBatchSize?: number;
  onSnapshot?: (snapshot: CollabSyncSnapshot) => void;
}
export interface CollabSyncController {
  start(): void; stop(): void; retry(): void; flushNow(): Promise<void>; getSnapshot(): CollabSyncSnapshot;
}

const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_CURSOR_THROTTLE_MS = 120;
const DEFAULT_SELECTION_DEBOUNCE_MS = 300;
const DEFAULT_MAX_PENDING_OPS = 1_000;
const DEFAULT_MAX_SEEN_OP_IDS = 2_000;
const MAX_CURSOR_COORD = 100_000;
const MAX_SELECTED_IDS = 50;

class BoundedOpIdSet {
  private readonly set = new Set<string>();
  private readonly queue: string[] = [];
  private head = 0;
  private readonly limit: number;
  constructor(limit: number) { this.limit = Math.max(16, Math.floor(limit)); }
  has(opId: string): boolean { return this.set.has(opId); }
  add(opId: string): void {
    if (this.set.has(opId)) return;
    this.set.add(opId);
    this.queue.push(opId);
    while (this.set.size > this.limit && this.head < this.queue.length) {
      const oldest = this.queue[this.head++];
      if (oldest !== undefined) this.set.delete(oldest);
    }
    if (this.head > this.limit) { this.queue.splice(0, this.head); this.head = 0; }
  }
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isCanvasCrdtDoc = (raw: unknown): raw is CanvasCrdtDoc =>
  isPlainRecord(raw) && raw.version === 1 && isPlainRecord(raw.nodes) && isPlainRecord(raw.edges) &&
  isPlainRecord(raw.meta) && isPlainRecord(raw.stateVector) && typeof raw.clock === 'number' && Number.isFinite(raw.clock);
const isUnavailableError = (err: unknown): boolean =>
  err instanceof CollabApiError && (err.status === 404 || err.status === 403 || err.status === 501);
const isRoleForbiddenError = (err: unknown): boolean =>
  err instanceof CollabApiError && err.status === 403 && err.code === 'role_forbidden';
const isNonTransientClientError = (err: unknown): boolean =>
  err instanceof CollabApiError && err.status >= 400 && err.status < 500 &&
  err.status !== 408 && err.status !== 429 && !isRoleForbiddenError(err);
const clampCursorCoord = (raw: number): number | null =>
  Number.isFinite(raw) ? Math.max(-MAX_CURSOR_COORD, Math.min(MAX_CURSOR_COORD, Math.round(raw * 10) / 10)) : null;

function toCrdtOp(raw: CollabCrdtOp): CrdtOp {
  return {
    opId: raw.opId, actorId: raw.actorId, clock: raw.clock, collection: raw.collection, key: raw.key,
    value: raw.deleted ? null : (raw.value ?? null), deleted: Boolean(raw.deleted),
    ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : 0,
  };
}

function resolveRemoteDoc(state: CollabStateResponse, projectId: string, canvasId: string): CanvasCrdtDoc {
  if (isCanvasCrdtDoc(state.doc)) return state.doc;
  if (state.canvas && isPlainRecord(state.canvas)) {
    return hydrateCrdtDocFromCanvas(state.canvas as Partial<CanvasDocument>, { projectId, canvasId });
  }
  return createEmptyCrdtDoc(projectId, canvasId);
}

function compactPendingOps(ops: CrdtOp[], maxPendingOps: number): CrdtOp[] {
  if (ops.length <= maxPendingOps) return ops;
  const winners = new Map<string, CrdtOp>();
  for (const op of ops) {
    const id = `${op.collection}\0${op.key}`;
    const prev = winners.get(id);
    if (!prev || compareCrdtStamp(op, prev) >= 0) winners.set(id, op);
  }
  const deduped = ops.filter((op) => winners.get(`${op.collection}\0${op.key}`)?.opId === op.opId);
  return deduped.length <= maxPendingOps ? deduped : deduped.slice(deduped.length - maxPendingOps);
}

function materializeWithBase(
  doc: CanvasCrdtDoc, projectId: string, canvasId: string,
  baseCanvas: CanvasDocument | undefined, stateCanvas: Record<string, unknown> | undefined,
): CanvasDocument {
  const next = materializeCanvasFromCrdt(doc, {
    projectId, canvasId,
    name: baseCanvas?.name ?? (typeof stateCanvas?.name === 'string' ? stateCanvas.name : 'Main'),
    createdAt: baseCanvas?.createdAt ?? (typeof stateCanvas?.createdAt === 'string' ? stateCanvas.createdAt : undefined),
    updatedAt: baseCanvas?.updatedAt ?? (typeof stateCanvas?.updatedAt === 'string' ? stateCanvas.updatedAt : undefined),
    revision: baseCanvas?.revision,
  });
  if (baseCanvas?.schemaVersion !== undefined) next.schemaVersion = baseCanvas.schemaVersion;
  return next;
}

export function createCollabSyncController(options: CollabSyncControllerOptions): CollabSyncController {
  const { projectId, canvasId, actorId = '', displayName, store, client, rememberBase, stageElement = null, onSnapshot } = options;
  const key = `${projectId}:${canvasId}`;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const cursorThrottleMs = Math.max(16, options.cursorThrottleMs ?? DEFAULT_CURSOR_THROTTLE_MS);
  const selectionDebounceMs = Math.max(0, options.selectionDebounceMs ?? DEFAULT_SELECTION_DEBOUNCE_MS);
  const maxPendingOps = Math.max(1, options.maxPendingOps ?? DEFAULT_MAX_PENDING_OPS);
  const maxBatchSize = Math.max(1, Math.min(MAX_CRDT_OPS_BATCH, options.maxBatchSize ?? MAX_CRDT_OPS_BATCH));
  const seenOpIds = new BoundedOpIdSet(options.maxSeenOpIds ?? DEFAULT_MAX_SEEN_OP_IDS);

  let started = false, stopped = false, hydrated = false, applyingRemote = false, needsCatchUp = false, announced = false;
  let readOnly = options.isViewer || !actorId;
  let unavailable = false;
  let syncStatus: CollabSyncStatus = 'syncing';
  let peers: CollabPresencePeer[] = [];
  let lastSeq = 0, clockRef = 0, lastCursorSentAt = 0;
  let docRef: CanvasCrdtDoc | null = null;
  let lastObservedCanvas: CanvasDocument | undefined;
  let pendingOps: CrdtOp[] = [];
  let latestCursor: { x: number; y: number } | null = null;
  let lastSelectionKey = '';
  let runCtrl: AbortController | null = null;
  let closeStream: (() => void) | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let pointerListener: ((ev: Event) => void) | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let cursorTimer: ReturnType<typeof setTimeout> | null = null;
  let selectionTimer: ReturnType<typeof setTimeout> | null = null;
  let drainPromise: Promise<void> | null = null;
  let catchUpPromise: Promise<void> | null = null;

  const getSnapshot = (): CollabSyncSnapshot => ({ syncStatus, peers, pendingCount: pendingOps.length, readOnly, unavailable, lastSeq });
  const emitSnapshot = () => { if (!stopped) onSnapshot?.(getSnapshot()); };

  const clearTimers = (mask: 'all' | 'debounce' | 'cursor' | 'selection') => {
    if ((mask === 'all' || mask === 'debounce') && debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    if ((mask === 'all' || mask === 'cursor') && cursorTimer !== null) { clearTimeout(cursorTimer); cursorTimer = null; }
    if ((mask === 'all' || mask === 'selection') && selectionTimer !== null) { clearTimeout(selectionTimer); selectionTimer = null; }
  };

  const handleStateError = (err: unknown, closeOnUnavailable: boolean) => {
    if (isUnavailableError(err)) {
      if (closeOnUnavailable) { closeStream?.(); closeStream = null; }
      unavailable = true;
    } else {
      unavailable = false;
      needsCatchUp = true;
    }
    syncStatus = 'offline';
    emitSnapshot();
  };

  const applyCanvasToStore = (current: CanvasDocument | undefined, next: CanvasDocument) => {
    applyingRemote = true;
    try {
      rememberBase?.(current, next);
      lastObservedCanvas = next;
      store.setState((state) => (current !== undefined && state.canvases[key] !== current ? {} : { canvases: { ...state.canvases, [key]: next } }));
    } finally {
      applyingRemote = false;
    }
  };

  const queueOps = (ops: readonly CrdtOp[]) => {
    if (ops.length === 0) return;
    for (const op of ops) seenOpIds.add(op.opId);
    pendingOps = compactPendingOps([...pendingOps, ...ops], maxPendingOps);
    emitSnapshot();
  };

  const collectLocalOps = (): boolean => {
    if (stopped || readOnly || !hydrated || !docRef || !actorId) return false;
    const currentCanvas = store.getState().canvases[key];
    if (!currentCanvas) return false;
    const { ops, nextClock } = diffCanvasToCrdtOps(docRef, currentCanvas, { actorId, clockBase: clockRef });
    if (ops.length === 0) return false;
    clockRef = Math.max(clockRef, nextClock);
    docRef = applyCrdtOps(docRef, ops).doc;
    queueOps(ops);
    return true;
  };

  const captureInFlightLocalEdits = (initialLocal: CanvasDocument | undefined, currentCanvas: CanvasDocument | undefined) => {
    if (readOnly || !actorId || !initialLocal || !currentCanvas || currentCanvas === initialLocal) return;
    const { ops, nextClock } = diffCanvasToCrdtOps(
      hydrateCrdtDocFromCanvas(initialLocal, { projectId, canvasId }), currentCanvas, { actorId, clockBase: clockRef },
    );
    if (ops.length > 0) {
      clockRef = Math.max(clockRef, nextClock);
      queueOps(ops);
    }
  };

  const drainPendingOps = (): Promise<void> => {
    if (stopped || readOnly || pendingOps.length === 0) return Promise.resolve();
    if (drainPromise) return drainPromise;
    const signal = runCtrl?.signal;
    let activeChunkIds: Set<string> | null = null;
    let shouldCatchUp = false;
    drainPromise = (async () => {
      try {
        while (!stopped && !readOnly && pendingOps.length > 0 && !signal?.aborted) {
          for (const chunk of chunkCrdtOps(pendingOps.slice(), maxBatchSize)) {
            if (stopped || readOnly || signal?.aborted) return;
            const sentIds = new Set(chunk.map((op) => op.opId));
            activeChunkIds = sentIds;
            const res = await client.postOps(projectId, canvasId, chunk, signal);
            activeChunkIds = null;
            if (stopped || signal?.aborted) return;
            if (res.serverSeq > lastSeq) lastSeq = res.serverSeq;
            if (res.presence) peers = res.presence;
            pendingOps = pendingOps.filter((op) => !sentIds.has(op.opId));
            emitSnapshot();
          }
        }
        if (!stopped && !readOnly && pendingOps.length === 0) {
          if (needsCatchUp) shouldCatchUp = true;
          else if (syncStatus !== 'connected') { syncStatus = 'connected'; emitSnapshot(); }
        }
      } catch (err) {
        if (stopped || signal?.aborted) return;
        if (isRoleForbiddenError(err)) {
          clearTimers('debounce');
          readOnly = true; pendingOps = []; syncStatus = 'connected';
          emitSnapshot();
          return;
        }
        if (isNonTransientClientError(err)) {
          if (activeChunkIds) { const dropped = activeChunkIds; pendingOps = pendingOps.filter((op) => !dropped.has(op.opId)); }
          needsCatchUp = true; shouldCatchUp = true;
          emitSnapshot();
          return;
        }
        needsCatchUp = true; syncStatus = 'offline';
        emitSnapshot();
      } finally {
        drainPromise = null;
        if (shouldCatchUp && !stopped && runCtrl && !runCtrl.signal.aborted) void catchUpFromServer(runCtrl);
      }
    })();
    return drainPromise;
  };

  const sendPresence = (includeCursor: boolean) => {
    if (stopped || !actorId || !hydrated) return;
    const signal = runCtrl?.signal;
    if (!signal || signal.aborted) return;
    announced = true;
    const payload: CollabPresenceInput = {
      actorId,
      ...(displayName ? { displayName } : {}),
      ...(includeCursor && latestCursor ? { cursor: latestCursor } : {}),
      selectedNodeIds: store.getState().selectedNodeIds.slice(0, MAX_SELECTED_IDS),
    };
    void client.upsertPresence(projectId, canvasId, payload, signal)
      .then((nextPresence) => {
        if (!stopped && !signal.aborted) { peers = nextPresence; emitSnapshot(); }
      })
      .catch(() => { /* fail-open: presence heartbeats are ephemeral and refreshed on next activity. */ });
  };

  const attachPointerListener = () => {
    if (!stageElement || !actorId || pointerListener) return;
    pointerListener = (ev: Event) => {
      if (stopped || !hydrated) return;
      const pe = ev as PointerEvent;
      if (typeof pe.clientX !== 'number' || typeof pe.clientY !== 'number') return;
      const rect = stageElement.getBoundingClientRect();
      const x = clampCursorCoord(pe.clientX - rect.left);
      const y = clampCursorCoord(pe.clientY - rect.top);
      if (x === null || y === null) return;
      latestCursor = { x, y };
      const elapsed = Date.now() - lastCursorSentAt;
      if (elapsed >= cursorThrottleMs && cursorTimer === null) {
        lastCursorSentAt = Date.now();
        sendPresence(true);
        return;
      }
      if (cursorTimer === null) {
        cursorTimer = setTimeout(() => { cursorTimer = null; lastCursorSentAt = Date.now(); sendPresence(true); }, Math.max(0, cursorThrottleMs - elapsed));
      }
    };
    stageElement.addEventListener('pointermove', pointerListener, { passive: true });
  };

  const handleIncomingOps = (serverSeq: number | undefined, rawOps: readonly CollabCrdtOp[]) => {
    if (stopped) return;
    if (typeof serverSeq === 'number' && Number.isFinite(serverSeq) && serverSeq > lastSeq) lastSeq = serverSeq;
    const freshOps: CrdtOp[] = [];
    for (const raw of rawOps) {
      if (!raw || typeof raw.opId !== 'string' || seenOpIds.has(raw.opId)) continue;
      const op = toCrdtOp(raw);
      seenOpIds.add(op.opId);
      if (op.clock > clockRef) clockRef = op.clock;
      freshOps.push(op);
    }
    if (freshOps.length === 0) return;
    let flushedLocal = false;
    if (!readOnly && debounceTimer !== null) { clearTimers('debounce'); flushedLocal = collectLocalOps(); }
    const baseDoc = docRef ?? createEmptyCrdtDoc(projectId, canvasId);
    const currentCanvas = store.getState().canvases[key];
    const applied = applyCrdtOpsAndMaterialize(
      currentCanvas ?? materializeCanvasFromCrdt(baseDoc, { projectId, canvasId }),
      baseDoc,
      freshOps,
      currentCanvas?.name ? { fallbackName: currentCanvas.name } : undefined,
    );
    docRef = applied.doc;
    if (applied.changed && currentCanvas !== undefined) applyCanvasToStore(currentCanvas, applied.canvas);
    emitSnapshot();
    if (flushedLocal && !readOnly && !needsCatchUp && syncStatus === 'connected') void drainPendingOps();
  };

  const mergeRemoteState = (state: CollabStateResponse, initialLocal: CanvasDocument | undefined, isReconnect: boolean) => {
    if (state.serverSeq > lastSeq) lastSeq = state.serverSeq;
    peers = state.presence;
    const currentCanvas = store.getState().canvases[key];
    if (state.serverSeq === 0) {
      const seed = !isReconnect ? initialLocal : currentCanvas;
      if (!isReconnect || !docRef) docRef = seed ? hydrateCrdtDocFromCanvas(seed, { projectId, canvasId }) : createEmptyCrdtDoc(projectId, canvasId);
      if (!isReconnect) captureInFlightLocalEdits(initialLocal, currentCanvas);
      if (pendingOps.length > 0) docRef = applyCrdtOps(docRef, pendingOps).doc;
      if (!isReconnect) lastObservedCanvas = currentCanvas;
      return;
    }

    let merged = resolveRemoteDoc(state, projectId, canvasId);
    clockRef = Math.max(clockRef, merged.clock);
    if (!isReconnect) captureInFlightLocalEdits(initialLocal, currentCanvas);
    if (pendingOps.length > 0) merged = applyCrdtOps(merged, pendingOps).doc;
    docRef = merged;

    if (currentCanvas !== undefined || state.canvas) {
      const nextCanvas = materializeWithBase(merged, projectId, canvasId, currentCanvas, state.canvas);
      const changed = currentCanvas === undefined || diffCanvasToCrdtOps(
        hydrateCrdtDocFromCanvas(currentCanvas, { projectId, canvasId }), nextCanvas, { actorId: '__cmp__' },
      ).ops.length > 0;
      if (changed) applyCanvasToStore(currentCanvas, nextCanvas);
      else lastObservedCanvas = currentCanvas;
    }
  };

  const catchUpFromServer = (ctrl: AbortController): Promise<void> => {
    if (catchUpPromise) return catchUpPromise;
    catchUpPromise = (async () => {
      try {
        const state = await client.getState(projectId, canvasId, ctrl.signal);
        if (stopped || ctrl.signal.aborted) return;
        if (!readOnly && debounceTimer !== null) { clearTimers('debounce'); collectLocalOps(); }
        mergeRemoteState(state, undefined, true);
        needsCatchUp = false;
        emitSnapshot();
        if (pendingOps.length > 0 && !readOnly) await drainPendingOps();
        else if (!stopped && !ctrl.signal.aborted) { syncStatus = 'connected'; emitSnapshot(); }
      } catch (err) {
        if (!stopped && !ctrl.signal.aborted) handleStateError(err, true);
      } finally {
        catchUpPromise = null;
      }
    })();
    return catchUpPromise;
  };

  const connect = () => {
    if (stopped) return;
    closeStream?.();
    closeStream = null;
    runCtrl?.abort();
    const ctrl = new AbortController();
    runCtrl = ctrl;
    const initialLocal = store.getState().canvases[key];
    const isReconnect = hydrated;

    void (async () => {
      try {
        const state = await client.getState(projectId, canvasId, ctrl.signal);
        if (stopped || ctrl.signal.aborted) return;
        if (isReconnect && !readOnly && debounceTimer !== null) { clearTimers('debounce'); collectLocalOps(); }
        mergeRemoteState(state, initialLocal, isReconnect);
        hydrated = true;
        unavailable = false;
        needsCatchUp = false;
        syncStatus = 'connected';
        emitSnapshot();
        if (actorId) {
          lastSelectionKey = store.getState().selectedNodeIds.slice(0, MAX_SELECTED_IDS).join('\0');
          attachPointerListener();
          sendPresence(latestCursor !== null);
        }
        closeStream = client.openStream(projectId, canvasId, {
          sinceSeq: lastSeq,
          signal: ctrl.signal,
          onOpen: () => {
            if (stopped || ctrl.signal.aborted) return;
            if (needsCatchUp) { void catchUpFromServer(ctrl); return; }
            if (syncStatus !== 'connected') { syncStatus = 'connected'; emitSnapshot(); }
            if (pendingOps.length > 0 && !readOnly) void drainPendingOps();
          },
          onOps: ({ serverSeq, ops }) => { if (!ctrl.signal.aborted) handleIncomingOps(serverSeq, ops); },
          onPresence: (nextPresence) => { if (!stopped && !ctrl.signal.aborted) { peers = nextPresence; emitSnapshot(); } },
          onError: () => { if (!stopped && !ctrl.signal.aborted) { needsCatchUp = true; syncStatus = 'offline'; emitSnapshot(); } },
        });
        if (pendingOps.length > 0 && !readOnly) void drainPendingOps();
      } catch (err) {
        if (!stopped && !ctrl.signal.aborted) handleStateError(err, false);
      }
    })();
  };

  const handleStoreChange = () => {
    if (stopped || applyingRemote) return;
    const state = store.getState();
    if (actorId && hydrated) {
      const nextSelectionKey = state.selectedNodeIds.slice(0, MAX_SELECTED_IDS).join('\0');
      if (nextSelectionKey !== lastSelectionKey) {
        lastSelectionKey = nextSelectionKey;
        clearTimers('selection');
        selectionTimer = setTimeout(() => { selectionTimer = null; sendPresence(latestCursor !== null); }, selectionDebounceMs);
      }
    }
    const nextCanvas = state.canvases[key];
    if (!nextCanvas || nextCanvas === lastObservedCanvas || !hydrated) return;
    lastObservedCanvas = nextCanvas;
    if (readOnly) return;
    clearTimers('debounce');
    debounceTimer = setTimeout(() => { debounceTimer = null; if (collectLocalOps()) void drainPendingOps(); }, debounceMs);
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      lastObservedCanvas = store.getState().canvases[key];
      unsubscribeStore = store.subscribe(handleStoreChange);
      syncStatus = 'syncing';
      emitSnapshot();
      connect();
    },
    retry() {
      if (stopped) return;
      unavailable = false;
      syncStatus = 'syncing';
      emitSnapshot();
      connect();
    },
    async flushNow() {
      if (stopped || readOnly) return;
      clearTimers('debounce');
      collectLocalOps();
      await drainPendingOps();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimers('all');
      if (pointerListener && stageElement) { stageElement.removeEventListener('pointermove', pointerListener); pointerListener = null; }
      unsubscribeStore?.(); unsubscribeStore = null;
      closeStream?.(); closeStream = null;
      runCtrl?.abort(); runCtrl = null;
      if (actorId && announced) {
        announced = false;
        void client.deletePresence(projectId, canvasId).catch(() => {
          // fail-open: presence TTL prunes stale actors on unmount.
        });
      }
    },
    getSnapshot,
  };
}
