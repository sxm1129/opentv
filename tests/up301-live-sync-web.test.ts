import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCrdtOps,
  hydrateCrdtDocFromCanvas,
  materializeCanvasFromCrdt,
  type CanvasCrdtDoc,
  type CrdtOp,
} from '../shared/canvas-crdt.ts';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import {
  CollabApiError,
  buildCollabPath,
  compactCollabCanvas,
  getCollabState,
  postCollabOps,
  type CollabCrdtOp,
  type CollabEventStreamHandlers,
  type CollabOpsResult,
  type CollabPresenceInput,
  type CollabPresencePeer,
  type CollabStateResponse,
} from '../web/src/api/cloud-collab.ts';
import { resetCloudAuthRedirectForTest, setCloudCsrfToken } from '../web/src/api/transport.ts';
import {
  createCollabSyncController,
  type CollabStoreLike,
  type CollabStoreSlice,
  type CollabSyncClient,
  type CollabSyncSnapshot,
  type StageElementLike,
} from '../web/src/components/canvas/collabSyncController.ts';

function makeNode(id: string, x: number, y: number, label = id): CanvasNode {
  return {
    id,
    type: 'text',
    position: { x, y },
    data: { nodeType: 'text', label, status: 'idle' },
  };
}

function makeCanvas(projectId: string, canvasId: string, nodes: CanvasNode[]): CanvasDocument {
  return {
    schemaVersion: 1,
    id: canvasId,
    projectId,
    name: 'Main',
    nodes,
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    revision: 'rev_1',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

function createFakeStore(initial: CollabStoreSlice): CollabStoreLike & {
  listenerCount(): number;
  setCanvas(key: string, canvas: CanvasDocument): void;
  setSelected(ids: string[]): void;
} {
  let state: CollabStoreSlice = initial;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of Array.from(listeners)) fn();
  };
  return {
    getState: () => state,
    setState(updater) {
      const patch = updater(state);
      if (patch && Object.keys(patch).length > 0) {
        state = { ...state, ...patch };
        notify();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
    setCanvas(key, canvas) {
      state = { ...state, canvases: { ...state.canvases, [key]: canvas } };
      notify();
    },
    setSelected(ids) {
      state = { ...state, selectedNodeIds: ids };
      notify();
    },
  };
}

function createFakeStage(): StageElementLike & {
  listenerCount(type: string): number;
  emitPointerMove(clientX: number, clientY: number): void;
} {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  return {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    getBoundingClientRect: () => ({ left: 100, top: 50 }),
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
    emitPointerMove(clientX, clientY) {
      const ev = { clientX, clientY } as unknown as Event;
      for (const fn of listeners.get('pointermove') ?? []) fn(ev);
    },
  };
}

function createFakeServer(initialCanvas?: CanvasDocument) {
  let seq = 0;
  let doc: CanvasCrdtDoc = initialCanvas
    ? hydrateCrdtDocFromCanvas(initialCanvas, { projectId: initialCanvas.projectId, canvasId: initialCanvas.id })
    : hydrateCrdtDocFromCanvas(makeCanvas('p1', 'c1', []), { projectId: 'p1', canvasId: 'c1' });
  const opLog = new Map<string, CrdtOp>();
  const streams = new Set<CollabEventStreamHandlers>();
  const peers = new Map<string, CollabPresencePeer>();

  const toState = (projectId: string, canvasId: string): CollabStateResponse => ({
    projectId,
    canvasId,
    serverSeq: seq,
    stateVector: { ...doc.stateVector },
    doc: structuredClone(doc) as unknown as Record<string, unknown>,
    canvas: materializeCanvasFromCrdt(doc, { projectId, canvasId }) as unknown as Record<string, unknown>,
    presence: [...peers.values()],
  });

  const makeClient = (opts?: {
    postOpsHook?: (batch: readonly CollabCrdtOp[]) => Promise<CollabOpsResult | undefined> | CollabOpsResult | undefined;
    getStateHook?: () => Promise<CollabStateResponse | undefined> | CollabStateResponse | undefined;
    onDeletePresence?: () => void;
    onUpsertPresence?: (input: CollabPresenceInput) => void;
  }) => {
    const postCalls: Array<CollabCrdtOp[]> = [];
    let getStateCalls = 0;
    let presenceUpserts = 0;
    let presenceDeletes = 0;
    let streamCloses = 0;
    let latestHandlers: CollabEventStreamHandlers | null = null;

    const client: CollabSyncClient = {
      async getState(projectId, canvasId) {
        getStateCalls += 1;
        const overridden = await opts?.getStateHook?.();
        if (overridden) return overridden;
        return toState(projectId, canvasId);
      },
      async postOps(_projectId, _canvasId, ops) {
        postCalls.push(ops.map((o) => ({ ...o })));
        const overridden = await opts?.postOpsHook?.(ops);
        if (overridden) return overridden;
        const fresh: CrdtOp[] = [];
        for (const raw of ops) {
          if (opLog.has(raw.opId)) continue;
          const normalized: CrdtOp = {
            opId: raw.opId,
            actorId: raw.actorId,
            clock: raw.clock,
            collection: raw.collection,
            key: raw.key,
            value: raw.deleted ? null : (raw.value ?? null),
            deleted: Boolean(raw.deleted),
            ts: raw.ts ?? 0,
          };
          opLog.set(normalized.opId, normalized);
          fresh.push(normalized);
        }
        if (fresh.length > 0) {
          doc = applyCrdtOps(doc, fresh).doc;
          seq += fresh.length;
          for (const h of streams) {
            h.onOps?.({ serverSeq: seq, ops: fresh });
          }
        }
        return {
          accepted: fresh.length,
          duplicated: ops.length - fresh.length,
          serverSeq: seq,
          stateVector: { ...doc.stateVector },
          presence: [...peers.values()],
        };
      },
      async upsertPresence(_projectId, _canvasId, input) {
        presenceUpserts += 1;
        opts?.onUpsertPresence?.(input);
        const actor = input.actorId ?? 'anon';
        peers.set(actor, {
          actorId: actor,
          displayName: input.displayName ?? actor,
          color: 'var(--otv-accent)',
          cursor: input.cursor ?? null,
          selectedNodeIds: input.selectedNodeIds ?? [],
        });
        return [...peers.values()];
      },
      async deletePresence() {
        presenceDeletes += 1;
        opts?.onDeletePresence?.();
      },
      openStream(_projectId, _canvasId, handlers) {
        latestHandlers = handlers;
        streams.add(handlers);
        return () => {
          streamCloses += 1;
          streams.delete(handlers);
        };
      },
    };

    return {
      client,
      postCalls,
      get getStateCalls() {
        return getStateCalls;
      },
      get presenceUpserts() {
        return presenceUpserts;
      },
      get presenceDeletes() {
        return presenceDeletes;
      },
      get streamCloses() {
        return streamCloses;
      },
      emitOpen: () => latestHandlers?.onOpen?.(),
      emitError: () => latestHandlers?.onError?.(new Error('stream lost')),
      emitOps: (ops: CollabCrdtOp[], serverSeq?: number) => latestHandlers?.onOps?.({ serverSeq, ops }),
    };
  };

  return { makeClient, getDoc: () => doc, getSeq: () => seq };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('outbound local edits debounce and chunk batches exceeding 200 ops', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('seed', 0, 0)]);
  const server = createFakeServer(base);
  const alice = server.makeClient();
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });

  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: alice.client,
    debounceMs: 15,
  });
  ctrl.start();
  await wait(20);

  const manyNodes = [makeNode('seed', 0, 0), ...Array.from({ length: 245 }, (_, i) => makeNode(`n${i}`, i, i * 2))];
  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', manyNodes));
  // Unrelated canvas edit must be ignored.
  store.setCanvas('other:canvas', makeCanvas('other', 'canvas', [makeNode('x', 1, 1)]));

  await wait(60);
  ctrl.stop();

  assert.equal(alice.postCalls.length, 2);
  assert.equal(alice.postCalls[0].length, 200);
  assert.equal(alice.postCalls[1].length, 45);
  assert.equal(ctrl.getSnapshot().pendingCount, 0);
});

test('inbound SSE ops update store with rememberBase and emit zero echo postOps', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 10, 20)]);
  const server = createFakeServer(base);
  const peer = server.makeClient();
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const rememberCalls: Array<{ prev: CanvasDocument | undefined; next: CanvasDocument }> = [];

  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: peer.client,
    rememberBase: (prev, next) => {
      rememberCalls.push({ prev, next });
    },
    debounceMs: 15,
  });
  ctrl.start();
  await wait(20);

  peer.emitOps(
    [
      {
        opId: 'bob:1:0',
        actorId: 'bob',
        clock: 1,
        collection: 'nodes',
        key: 'a',
        value: makeNode('a', 99, 88, 'moved-by-bob'),
        deleted: false,
        ts: 100,
      },
    ],
    1,
  );
  await wait(50);
  ctrl.stop();

  assert.equal(peer.postCalls.length, 0);
  assert.equal(rememberCalls.length, 1);
  assert.equal(rememberCalls[0].prev, base);
  assert.deepEqual(store.getState().canvases['p1:c1'].nodes[0].position, { x: 99, y: 88 });
  assert.equal(store.getState().canvases['p1:c1'].revision, 'rev_1');
});

test('two concurrent controllers converge to identical canvas state', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0), makeNode('b', 10, 10), makeNode('c', 20, 20)]);
  const server = createFakeServer(base);
  const aliceNet = server.makeClient();
  const bobNet = server.makeClient();
  const aliceStore = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const bobStore = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });

  const aliceCtrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store: aliceStore,
    client: aliceNet.client,
    debounceMs: 10,
  });
  const bobCtrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'bob',
    isViewer: false,
    store: bobStore,
    client: bobNet.client,
    debounceMs: 10,
  });
  aliceCtrl.start();
  bobCtrl.start();
  await wait(20);

  // Alice moves node A while Bob edits node B and deletes node C.
  aliceStore.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 200, 300), makeNode('b', 10, 10), makeNode('c', 20, 20)]));
  bobStore.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 0, 0), makeNode('b', 10, 10, 'edited-b')]));

  await wait(80);
  aliceCtrl.stop();
  bobCtrl.stop();

  const aliceNodes = aliceStore.getState().canvases['p1:c1'].nodes;
  const bobNodes = bobStore.getState().canvases['p1:c1'].nodes;
  assert.deepEqual(aliceNodes, bobNodes);
  assert.deepEqual(
    aliceNodes.map((n) => n.id),
    ['a', 'b'],
  );
  assert.deepEqual(aliceNodes[0].position, { x: 200, y: 300 });
  assert.equal(aliceNodes[1].data.label, 'edited-b');
  assert.equal(aliceCtrl.getSnapshot().pendingCount, 0);
  assert.equal(bobCtrl.getSnapshot().pendingCount, 0);
});

test('viewer never posts ops and 403 role_forbidden demotes editor to read-only', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0)]);
  const server = createFakeServer(base);
  const viewerNet = server.makeClient();
  const viewerStore = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });

  const viewerCtrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'viewer-1',
    isViewer: true,
    store: viewerStore,
    client: viewerNet.client,
    debounceMs: 10,
  });
  viewerCtrl.start();
  await wait(15);
  viewerStore.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 55, 66)]));
  await wait(40);
  viewerCtrl.stop();
  assert.equal(viewerNet.postCalls.length, 0);

  let forbidCalls = 0;
  const demotedNet = server.makeClient({
    postOpsHook: () => {
      forbidCalls += 1;
      throw new CollabApiError('Editor required', 403, 'role_forbidden');
    },
  });
  const demotedStore = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const snapshots: CollabSyncSnapshot[] = [];
  const demotedCtrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'editor-1',
    isViewer: false,
    store: demotedStore,
    client: demotedNet.client,
    debounceMs: 10,
    onSnapshot: (snap) => snapshots.push(snap),
  });
  demotedCtrl.start();
  await wait(15);
  demotedStore.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 11, 22)]));
  await wait(40);
  demotedStore.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 33, 44)]));
  await wait(40);
  await demotedCtrl.flushNow();
  demotedCtrl.stop();

  assert.equal(forbidCalls, 1);
  assert.equal(demotedCtrl.getSnapshot().readOnly, true);
  assert.equal(demotedCtrl.getSnapshot().pendingCount, 0);
  assert.ok(snapshots.some((s) => s.readOnly === true && s.pendingCount === 0));
});

test('offline buffer retains ops with same opIds and flushes idempotently on reconnect', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0)]);
  const server = createFakeServer(base);
  let offline = true;
  const net = server.makeClient({
    postOpsHook: () => {
      if (offline) throw new Error('network down');
      return undefined;
    },
  });
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });

  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: net.client,
    debounceMs: 10,
  });
  ctrl.start();
  await wait(15);

  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 40, 50)]));
  await wait(40);

  assert.equal(ctrl.getSnapshot().syncStatus, 'offline');
  assert.equal(ctrl.getSnapshot().pendingCount, 1);
  const firstOpId = net.postCalls[0][0].opId;

  // Server receives a concurrent remote edit on node B while Alice is offline.
  const remoteOnly = server.makeClient();
  await remoteOnly.client.postOps('p1', 'c1', [
    {
      opId: 'bob:1:0',
      actorId: 'bob',
      clock: 1,
      collection: 'nodes',
      key: 'b',
      value: makeNode('b', 77, 88),
      deleted: false,
      ts: 50,
    },
  ]);

  offline = false;
  net.emitError();
  net.emitOpen();
  await wait(60);
  ctrl.stop();

  assert.equal(net.postCalls.length, 2);
  assert.equal(net.postCalls[1][0].opId, firstOpId);
  assert.equal(ctrl.getSnapshot().pendingCount, 0);
  assert.equal(ctrl.getSnapshot().syncStatus, 'connected');
  assert.deepEqual(
    store.getState().canvases['p1:c1'].nodes.map((n) => n.id),
    ['a', 'b'],
  );
  assert.deepEqual(store.getState().canvases['p1:c1'].nodes[0].position, { x: 40, y: 50 });
});

test('cursor throttling, selection broadcast, and unmount cleanup guard DELETE /presence', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0)]);
  const server = createFakeServer(base);
  const stage = createFakeStage();
  const seenPresence: CollabPresenceInput[] = [];
  const net = server.makeClient({
    onUpsertPresence: (input) => seenPresence.push(input),
  });
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });

  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    displayName: 'Alice',
    isViewer: false,
    store,
    client: net.client,
    stageElement: stage,
    cursorThrottleMs: 80,
    selectionDebounceMs: 25,
  });
  ctrl.start();
  await wait(20);
  assert.equal(stage.listenerCount('pointermove'), 1);
  assert.equal(store.listenerCount(), 1);
  assert.equal(net.presenceUpserts, 1);

  // Rapid burst should throttle to leading + trailing cursor frames.
  stage.emitPointerMove(120, 90);
  stage.emitPointerMove(130, 100);
  stage.emitPointerMove(140, 110);
  assert.equal(net.presenceUpserts, 2);
  assert.deepEqual(seenPresence[1].cursor, { x: 20, y: 40 });

  await wait(110);
  assert.equal(net.presenceUpserts, 3);
  assert.deepEqual(seenPresence[2].cursor, { x: 40, y: 60 });

  store.setSelected(['a']);
  await wait(50);
  assert.deepEqual(seenPresence[seenPresence.length - 1].selectedNodeIds, ['a']);

  ctrl.stop();
  ctrl.stop();
  assert.equal(stage.listenerCount('pointermove'), 0);
  assert.equal(store.listenerCount(), 0);
  assert.equal(net.streamCloses, 1);
  assert.equal(net.presenceDeletes, 1);

  // Aborting before initial GET /state resolves must never call DELETE /presence.
  const slowServer = createFakeServer(base);
  const deferred = { resolve: () => {} };
  const unannounced = slowServer.makeClient({
    getStateHook: () =>
      new Promise<CollabStateResponse>((resolve) => {
        deferred.resolve = () =>
          resolve({
            projectId: 'p1',
            canvasId: 'c1',
            serverSeq: 0,
            stateVector: {},
            presence: [],
          });
      }),
  });
  const unannouncedCtrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'bob',
    isViewer: false,
    store: createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] }),
    client: unannounced.client,
    stageElement: createFakeStage(),
  });
  unannouncedCtrl.start();
  unannouncedCtrl.stop();
  deferred.resolve();
  await wait(15);
  assert.equal(unannounced.presenceDeletes, 0);
});

test('local edit made while reconnect getState is in flight is preserved and flushed', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('n1', 0, 0)]);
  const server = createFakeServer(base);
  let blockReconnect = false;
  const reconnectDeferred = { resolve: () => {} };
  const net = server.makeClient({
    getStateHook: () => {
      if (!blockReconnect) return undefined;
      return new Promise<CollabStateResponse>((resolve) => {
        reconnectDeferred.resolve = () =>
          resolve({
            projectId: 'p1',
            canvasId: 'c1',
            serverSeq: 1,
            stateVector: { bob: 1 },
            doc: hydrateCrdtDocFromCanvas(
              makeCanvas('p1', 'c1', [makeNode('n1', 5, 5, 'bob-moved')]),
              { projectId: 'p1', canvasId: 'c1', actorId: 'bob', clock: 1 },
            ) as unknown as Record<string, unknown>,
            presence: [],
          });
      });
    },
  });
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: net.client,
    debounceMs: 80,
  });
  ctrl.start();
  await wait(15);

  // Trigger reconnect catch-up, then edit n2 while GET /state is awaiting (debounce still armed).
  blockReconnect = true;
  net.emitError();
  net.emitOpen();
  await wait(5);
  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('n1', 0, 0), makeNode('n2', 42, 24)]));
  reconnectDeferred.resolve();
  await wait(50);
  ctrl.stop();

  const ids = store.getState().canvases['p1:c1'].nodes.map((n) => n.id);
  assert.deepEqual(ids, ['n1', 'n2']);
  assert.equal(ctrl.getSnapshot().pendingCount, 0);
  assert.equal(net.postCalls.length, 1);
  assert.equal(net.postCalls[0][0].key, 'n2');
});

test('transient postOps recovery clears offline status via catch-up even when SSE stays open', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0)]);
  const server = createFakeServer(base);
  let failOnce = true;
  const net = server.makeClient({
    postOpsHook: () => {
      if (!failOnce) return undefined;
      failOnce = false;
      throw new CollabApiError('Temporary gateway error', 503, 'unavailable');
    },
  });
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: net.client,
    debounceMs: 10,
  });
  ctrl.start();
  await wait(15);
  const initialGetStateCalls = net.getStateCalls;

  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 10, 10)]));
  await wait(35);
  assert.equal(ctrl.getSnapshot().syncStatus, 'offline');
  assert.equal(ctrl.getSnapshot().pendingCount, 1);

  // Next edit drains successfully while SSE never fires onOpen again.
  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 20, 20)]));
  await wait(60);
  ctrl.stop();

  assert.equal(ctrl.getSnapshot().pendingCount, 0);
  assert.equal(ctrl.getSnapshot().syncStatus, 'connected');
  assert.ok(net.getStateCalls > initialGetStateCalls);
});

test('non-transient 4xx postOps rejection drops poison chunk and re-aligns via catch-up', async () => {
  const base = makeCanvas('p1', 'c1', [makeNode('a', 0, 0)]);
  const server = createFakeServer(base);
  let rejectPoison = true;
  const net = server.makeClient({
    postOpsHook: () => {
      if (!rejectPoison) return undefined;
      rejectPoison = false;
      throw new CollabApiError('Clock jump too large', 400, 'clock_out_of_range');
    },
  });
  const store = createFakeStore({ canvases: { 'p1:c1': base }, selectedNodeIds: [] });
  const ctrl = createCollabSyncController({
    projectId: 'p1',
    canvasId: 'c1',
    actorId: 'alice',
    isViewer: false,
    store,
    client: net.client,
    debounceMs: 10,
  });
  ctrl.start();
  await wait(15);
  const initialGetStateCalls = net.getStateCalls;

  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 999, 999)]));
  await wait(50);

  assert.equal(net.postCalls.length, 1);
  assert.equal(ctrl.getSnapshot().pendingCount, 0);
  assert.equal(ctrl.getSnapshot().syncStatus, 'connected');
  assert.ok(net.getStateCalls > initialGetStateCalls);

  // Subsequent valid edit syncs cleanly without retrying the rejected chunk.
  store.setCanvas('p1:c1', makeCanvas('p1', 'c1', [makeNode('a', 30, 40)]));
  await wait(50);
  ctrl.stop();

  assert.equal(net.postCalls.length, 2);
  assert.equal(ctrl.getSnapshot().pendingCount, 0);
  assert.equal(ctrl.getSnapshot().syncStatus, 'connected');
});

test('cloud-collab compactCollabCanvas and metadata fields parse cleanly', async () => {
  const prevFetch = globalThis.fetch;
  setCloudCsrfToken('csrf-compact');
  assert.equal(buildCollabPath('p/1', 'c 1', 'compact'), '/cloud/collab/p%2F1/c%201/compact');

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/state')) {
      return new Response(
        JSON.stringify({
          projectId: 'p1',
          canvasId: 'c1',
          serverSeq: 10,
          stateVector: { alice: 10 },
          lastCompactedSeq: 8,
          opsReplayed: 2,
          presence: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/ops') && method === 'POST') {
      return new Response(
        JSON.stringify({
          accepted: 1,
          duplicated: 0,
          acceptedOpIds: ['alice:1:0'],
          serverSeq: 11,
          stateVector: { alice: 11 },
          lastCompactedSeq: 11,
          opsReplayed: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/compact') && method === 'POST') {
      return new Response(
        JSON.stringify({
          projectId: 'p1',
          canvasId: 'c1',
          compacted: true,
          lastSeq: 11,
          opsReplayed: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    const state = await getCollabState('p1', 'c1');
    assert.equal(state.lastCompactedSeq, 8);
    assert.equal(state.opsReplayed, 2);

    const opsRes = await postCollabOps('p1', 'c1', [
      { opId: 'alice:1:0', actorId: 'alice', clock: 1, collection: 'nodes', key: 'a', value: {}, deleted: false, ts: 1 },
    ]);
    assert.equal(opsRes.duplicated, 0);
    assert.deepEqual(opsRes.acceptedOpIds, ['alice:1:0']);
    assert.equal(opsRes.lastCompactedSeq, 11);
    assert.equal(opsRes.opsReplayed, 0);

    const compact = await compactCollabCanvas('p1', 'c1');
    assert.deepEqual(compact, {
      projectId: 'p1',
      canvasId: 'c1',
      compacted: true,
      lastSeq: 11,
      opsReplayed: 0,
    });
  } finally {
    globalThis.fetch = prevFetch;
    resetCloudAuthRedirectForTest();
  }
});
