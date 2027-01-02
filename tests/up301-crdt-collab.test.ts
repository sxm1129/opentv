import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCrdtOps,
  applyCrdtOpsAndMaterialize,
  canonicalJson,
  chunkCrdtOps,
  compareCrdtStamp,
  computeCrdtDelta,
  createEmptyCrdtDoc,
  createSseCollabTransport,
  diffCanvasToCrdtOps,
  hydrateCrdtDocFromCanvas,
  materializeCanvasFromCrdt,
  MAX_CRDT_CLOCK_JUMP,
  MAX_CRDT_OPS_BATCH,
  MAX_PRESENCE_COORD,
  MAX_PRESENCE_NAME_LEN,
  MAX_PRESENCE_SELECTED_NODES,
  mergeCrdtDocs,
  sanitizePresenceEntry,
  validateCrdtOp,
  type CollabTransportHandlers,
  type CrdtOp,
  type PresenceEntry,
} from '../shared/canvas-crdt.ts';
import type { CanvasDocument } from '../shared/types.ts';

function makeNode(id: string, x: number, y: number, prompt = 'test') {
  return {
    id,
    type: 'image' as const,
    position: { x, y },
    data: { nodeType: 'image' as const, label: id, prompt, status: 'idle' as const },
  };
}

function makeEdge(id: string, source: string, target: string) {
  return { id, source, target };
}

function op(partial: Partial<CrdtOp> & Pick<CrdtOp, 'opId' | 'actorId' | 'clock' | 'collection' | 'key'>): CrdtOp {
  return {
    value: null,
    deleted: false,
    ts: 1_700_000_000_000,
    ...partial,
  };
}

test('CRDT ops are commutative, associative, and idempotent across arrival permutations', () => {
  const ops: CrdtOp[] = [
    op({ opId: 'o1', actorId: 'actor-a', clock: 1, collection: 'nodes', key: 'n1', value: makeNode('n1', 10, 20, 'v1') }),
    op({ opId: 'o2', actorId: 'actor-b', clock: 1, collection: 'nodes', key: 'n1', value: makeNode('n1', 99, 88, 'v2') }),
    op({ opId: 'o3', actorId: 'actor-a', clock: 2, collection: 'edges', key: 'e1', value: makeEdge('e1', 'n1', 'n2') }),
    op({ opId: 'o4', actorId: 'actor-b', clock: 2, collection: 'nodes', key: 'n2', value: makeNode('n2', 300, 400, 'scene') }),
    op({ opId: 'o5', actorId: 'actor-a', clock: 3, collection: 'meta', key: 'name', value: 'Episode 1' }),
    op({ opId: 'o6', actorId: 'actor-b', clock: 3, collection: 'meta', key: 'name', value: 'Episode 1 Final' }),
  ];

  const base = createEmptyCrdtDoc('proj-1', 'canvas-1');
  const forward = applyCrdtOps(base, ops).doc;
  const reverse = applyCrdtOps(base, [...ops].reverse()).doc;
  const rotated = applyCrdtOps(base, [ops[3], ops[0], ops[5], ops[2], ops[1], ops[4]]).doc;
  const duplicated = applyCrdtOps(forward, [...ops, ops[0], ops[2], ops[5]]).doc;

  assert.deepEqual(forward, reverse);
  assert.deepEqual(forward, rotated);
  assert.deepEqual(forward, duplicated);

  // actor-b beats actor-a lexicographically on tied Lamport clocks.
  const materialized = materializeCanvasFromCrdt(forward);
  assert.equal(materialized.name, 'Episode 1 Final');
  const n1 = materialized.nodes.find((n) => n.id === 'n1');
  assert.equal(n1?.position.x, 99);
  assert.equal(materialized.edges.length, 1);

  // Associativity and commutativity of mergeCrdtDocs.
  const docA = applyCrdtOps(base, [ops[0], ops[2], ops[4]]).doc;
  const docB = applyCrdtOps(base, [ops[1], ops[3]]).doc;
  const docC = applyCrdtOps(base, [ops[5]]).doc;

  assert.deepEqual(mergeCrdtDocs(docA, docB), mergeCrdtDocs(docB, docA));
  assert.deepEqual(
    mergeCrdtDocs(mergeCrdtDocs(docA, docB), docC),
    mergeCrdtDocs(docA, mergeCrdtDocs(docB, docC)),
  );
  assert.deepEqual(mergeCrdtDocs(docA, docA), docA);
});

test('Lamport clock, actorId, opId, and tombstone tie-breaks form a strict total order', () => {
  const s1 = { clock: 2, actorId: 'a', opId: '1', deleted: false };
  const s2 = { clock: 2, actorId: 'b', opId: '0', deleted: false };
  const s3 = { clock: 2, actorId: 'b', opId: '9', deleted: false };
  const s4 = { clock: 2, actorId: 'b', opId: '9', deleted: true };
  const s5 = { clock: 3, actorId: 'a', opId: '0', deleted: false };

  assert.ok(compareCrdtStamp(s1, s2) < 0);
  assert.ok(compareCrdtStamp(s2, s3) < 0);
  assert.ok(compareCrdtStamp(s3, s4) < 0);
  assert.ok(compareCrdtStamp(s4, s5) < 0);
  assert.equal(compareCrdtStamp(s4, s4), 0);

  // Tombstone delete beats older upsert even if upsert arrives later.
  const base = createEmptyCrdtDoc('p', 'c');
  const olderUpsert = op({ opId: 'up1', actorId: 'actor-z', clock: 2, collection: 'nodes', key: 'n1', value: makeNode('n1', 1, 2) });
  const newerDelete = op({ opId: 'del1', actorId: 'actor-a', clock: 3, collection: 'nodes', key: 'n1', deleted: true });

  const deleteThenUpsert = applyCrdtOps(applyCrdtOps(base, [newerDelete]).doc, [olderUpsert]).doc;
  const upsertThenDelete = applyCrdtOps(applyCrdtOps(base, [olderUpsert]).doc, [newerDelete]).doc;

  assert.deepEqual(deleteThenUpsert, upsertThenDelete);
  assert.equal(deleteThenUpsert.nodes.n1.deleted, true);
  assert.equal(materializeCanvasFromCrdt(deleteThenUpsert).nodes.length, 0);

  // A strictly newer upsert resurrects the node.
  const resurrect = op({ opId: 'up2', actorId: 'actor-a', clock: 4, collection: 'nodes', key: 'n1', value: makeNode('n1', 50, 60) });
  const resurrected = applyCrdtOps(deleteThenUpsert, [resurrect]).doc;
  assert.equal(resurrected.nodes.n1.deleted, false);
  assert.equal(materializeCanvasFromCrdt(resurrected).nodes[0]?.position.x, 50);
});

test('Concurrent two-actor node and edge edits converge cleanly and delta sync works via stateVector', () => {
  const replicaA = createEmptyCrdtDoc('proj-x', 'canvas-1');
  const replicaB = createEmptyCrdtDoc('proj-x', 'canvas-1');

  const opsA = [
    op({ opId: 'a1', actorId: 'actor-a', clock: 1, collection: 'nodes', key: 'n-a', value: makeNode('n-a', 10, 10, 'hook') }),
    op({ opId: 'a2', actorId: 'actor-a', clock: 2, collection: 'edges', key: 'e-1', value: makeEdge('e-1', 'n-a', 'n-b') }),
  ];
  const opsB = [
    op({ opId: 'b1', actorId: 'actor-b', clock: 1, collection: 'nodes', key: 'n-b', value: makeNode('n-b', 200, 10, 'payoff') }),
    op({ opId: 'b2', actorId: 'actor-b', clock: 2, collection: 'meta', key: 'viewport', value: { x: 40, y: 20, zoom: 1.5 } }),
  ];

  const docA = applyCrdtOps(replicaA, opsA).doc;
  const docB = applyCrdtOps(replicaB, opsB).doc;

  const deltaForA = computeCrdtDelta(docB, docA.stateVector);
  const deltaForB = computeCrdtDelta(docA, docB.stateVector);
  assert.equal(deltaForA.length, 2);
  assert.equal(deltaForB.length, 2);

  const syncedA = applyCrdtOps(docA, deltaForA).doc;
  const syncedB = applyCrdtOps(docB, deltaForB).doc;
  assert.deepEqual(syncedA, syncedB);
  assert.deepEqual(computeCrdtDelta(syncedA, syncedB.stateVector), []);

  const canvas = materializeCanvasFromCrdt(syncedA);
  assert.deepEqual(canvas.nodes.map((n) => n.id), ['n-a', 'n-b']);
  assert.deepEqual(canvas.edges.map((e) => e.id), ['e-1']);
  assert.deepEqual(canvas.viewport, { x: 40, y: 20, zoom: 1.5 });
});

test('hydrateCrdtDocFromCanvas and materializeCanvasFromCrdt roundtrip deterministically', () => {
  const original: CanvasDocument = {
    schemaVersion: 1,
    id: 'canvas-main',
    projectId: 'proj-rt',
    name: 'Act I',
    nodes: [makeNode('n2', 200, 50, 'shot 2'), makeNode('n1', 10, 50, 'shot 1')],
    edges: [makeEdge('e1', 'n1', 'n2')],
    viewport: { x: -12, y: 34, zoom: 0.8 },
    consistencyLock: { locked: true, characterIds: ['char-1'], styleId: 'anime' },
    revision: 'rev_7',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const doc = hydrateCrdtDocFromCanvas(original);
  // Seed operations at clock=0 are emitted when remote vector lacks __seed__.
  assert.ok(computeCrdtDelta(doc, {}).length > 0);
  assert.equal(computeCrdtDelta(doc, doc.stateVector).length, 0);

  const roundtripped = materializeCanvasFromCrdt(doc);
  assert.equal(roundtripped.id, original.id);
  assert.equal(roundtripped.projectId, original.projectId);
  assert.equal(roundtripped.name, original.name);
  assert.equal(roundtripped.schemaVersion, 1);
  assert.equal(roundtripped.revision, 'rev_7');
  assert.deepEqual(roundtripped.viewport, original.viewport);
  assert.deepEqual(roundtripped.consistencyLock, original.consistencyLock);
  assert.deepEqual(roundtripped.nodes.map((n) => n.id), ['n1', 'n2']);
  assert.deepEqual(roundtripped.edges, original.edges);
  assert.equal(roundtripped.createdAt, original.createdAt);
  assert.equal(roundtripped.updatedAt, original.updatedAt);

  // Cross-project or cross-canvas merge fails loudly.
  const otherProject = createEmptyCrdtDoc('proj-other', 'canvas-main');
  assert.throws(() => mergeCrdtDocs(doc, otherProject), /different projects/);
  const otherCanvas = createEmptyCrdtDoc('proj-rt', 'canvas-other');
  assert.throws(() => mergeCrdtDocs(doc, otherCanvas), /different canvases/);
});

test('validateCrdtOp blocks prototype pollution and malformed fields', () => {
  assert.equal(
    validateCrdtOp({ opId: 'o1', actorId: 'a1', clock: 1, collection: 'nodes', key: '__proto__', value: {}, deleted: false }).ok,
    false,
  );
  assert.equal(
    validateCrdtOp({ opId: 'o1', actorId: 'a1', clock: -1, collection: 'nodes', key: 'n1', value: {}, deleted: false }).ok,
    false,
  );
  assert.equal(
    validateCrdtOp({ opId: 'o1', actorId: 'a1', clock: 1, collection: 'secrets', key: 'k1', value: {}, deleted: false }).ok,
    false,
  );
  const polluted = JSON.parse('{"opId":"o2","actorId":"a1","clock":1,"collection":"nodes","key":"n1","deleted":false,"value":{"id":"n1","__proto__":{"polluted":true},"constructor":{"bad":1},"ok":true}}');
  const validated = validateCrdtOp(polluted);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    const val = validated.op.value as Record<string, unknown>;
    assert.equal(Object.hasOwn(val, '__proto__'), false);
    assert.equal(Object.hasOwn(val, 'constructor'), false);
    assert.equal(val.ok, true);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  }
});

test('sanitizePresenceEntry clamps bounds and strips emails, paths, URLs, secrets, and extra fields', () => {
  const dirtyIds = Array.from({ length: 80 }, (_, idx) => (idx < 2 ? 'dup-node' : `node-${idx}`));
  dirtyIds.push('/Users/alice/secret', 'alice@example.com', 'ok_node:1');

  const entry = sanitizePresenceEntry(
    {
      actorId: 'ignored-spoof',
      displayName: 'Alice alice@example.com /Users/alice/film C:\\Users\\alice\\a.mp4 file:///etc/passwd sk-1234567890abcdef <script>',
      color: 'not-a-color',
      cursor: { x: MAX_PRESENCE_COORD * 5, y: -MAX_PRESENCE_COORD * 9 },
      selectedNodeIds: dirtyIds,
      activeTool: 'select-tool',
      email: 'should-not-leak@example.com',
      localPath: '/private/var/secret',
    },
    { actorId: 'usr_123', nowMs: 1_700_000_001_000 },
  );

  assert.ok(entry);
  assert.equal(entry.actorId, 'usr_123');
  assert.match(entry.color, /^#[0-9a-f]{6}$/);
  assert.deepEqual(entry.cursor, { x: MAX_PRESENCE_COORD, y: -MAX_PRESENCE_COORD });
  assert.equal(entry.selectedNodeIds.length, MAX_PRESENCE_SELECTED_NODES);
  assert.equal(entry.selectedNodeIds[0], 'dup-node');
  assert.equal(entry.selectedNodeIds.includes('/Users/alice/secret'), false);
  assert.equal(entry.selectedNodeIds.includes('alice@example.com'), false);
  assert.equal(entry.activeTool, 'select-tool');
  assert.equal(entry.updatedAt, 1_700_000_001_000);
  assert.ok(entry.displayName.length <= MAX_PRESENCE_NAME_LEN);
  assert.doesNotMatch(entry.displayName, /@|\/Users|C:\\|file:|sk-|</);
  assert.equal('email' in entry, false);
  assert.equal('localPath' in entry, false);

  // Email-only display name falls back cleanly; NaN cursor becomes null; actorId with '@' is rejected.
  const fallback = sanitizePresenceEntry(
    { displayName: 'bob@example.com', cursor: { x: Number.NaN, y: Number.POSITIVE_INFINITY }, activeTool: 'bad tool!' },
    { actorId: 'usr_456', nowMs: 1_700_000_002_000 },
  );
  assert.ok(fallback);
  assert.equal(fallback.displayName, 'Collaborator');
  assert.equal(fallback.cursor, null);
  assert.equal(fallback.activeTool, undefined);

  // Punctuation-adjacent Unix paths are stripped too (matches client sanitizer).
  const parenPath = sanitizePresenceEntry(
    { displayName: 'Alice(/Users/alice/secret.mp4)' },
    { actorId: 'u1', nowMs: 1_700_000_003_000 },
  );
  assert.ok(parenPath);
  assert.doesNotMatch(parenPath.displayName, /\/Users|secret\.mp4/);
  const slashPath = sanitizePresenceEntry(
    { displayName: 'path=/private/var/secret.txt' },
    { actorId: 'u2', nowMs: 1_700_000_003_000 },
  );
  assert.ok(slashPath);
  assert.doesNotMatch(slashPath.displayName, /\/private|secret\.txt/);

  assert.equal(sanitizePresenceEntry({ displayName: 'Bad Actor' }, { actorId: 'alice@example.com' }), undefined);
});

function makeCanvas(overrides?: Partial<CanvasDocument>): CanvasDocument {
  return {
    schemaVersion: 1,
    id: 'canvas-1',
    projectId: 'proj-1',
    name: 'Episode 1',
    nodes: [makeNode('n1', 10, 20, 'open'), makeNode('n2', 200, 40, 'cut')],
    edges: [makeEdge('e1', 'n1', 'n2')],
    viewport: { x: 0, y: 0, zoom: 1 },
    consistencyLock: { locked: true, characterIds: ['c1'], styleId: 'film' },
    revision: 'rev_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

test('diffCanvasToCrdtOps detects add, update, delete, meta changes, key-order no-ops, and resurrection', () => {
  const base = makeCanvas();
  const seeded = hydrateCrdtDocFromCanvas(base, { actorId: '__seed__', clock: 0, ts: 100 });

  // No-op & non-CRDT metadata changes emit zero ops and leave clock unchanged.
  assert.deepEqual(
    diffCanvasToCrdtOps(seeded, { ...base, revision: 'rev_99', updatedAt: '2027-01-01T00:00:00.000Z' }, { actorId: 'alice', clockBase: 5, ts: 200 }),
    { ops: [], nextClock: 5 },
  );

  // Reordered keys and undefined properties produce identical canonicalJson and zero ops.
  const reordered = {
    ...base,
    nodes: [
      {
        data: { status: 'idle', prompt: 'open', label: 'n1', nodeType: 'image', extra: undefined },
        position: { y: 20, x: 10 },
        type: 'image',
        id: 'n1',
      } as unknown as CanvasDocument['nodes'][number],
      base.nodes[1],
    ],
    viewport: { zoom: 1, y: 0, x: 0 },
  };
  assert.equal(canonicalJson(base.nodes[0]), canonicalJson(reordered.nodes[0]));
  assert.equal(diffCanvasToCrdtOps(seeded, reordered, { actorId: 'alice' }).ops.length, 0);

  // Sparse partial update omitting `name` must not delete `name`.
  assert.equal(
    diffCanvasToCrdtOps(seeded, { nodes: base.nodes, edges: base.edges }, { actorId: 'alice' }).ops.some(
      (entry) => entry.collection === 'meta' && entry.key === 'name',
    ),
    false,
  );

  // Add n3, update n1, delete n2, delete e1, update name/viewport, clear consistencyLock, ignore unsafe node id.
  const mutated: CanvasDocument = {
    ...base,
    name: 'Episode 1 Revised',
    nodes: [
      makeNode('n1', 50, 20, 'open'),
      makeNode('n3', 400, 60, 'finale'),
      makeNode('__proto__', 0, 0, 'bad'),
    ],
    edges: [],
    viewport: { x: 15, y: -5, zoom: 1.25 },
  };
  delete mutated.consistencyLock;

  const diff1 = diffCanvasToCrdtOps(seeded, mutated, {
    actorId: 'alice',
    clockBase: 10,
    ts: 1_700_000_000_123,
    opIdPrefix: 'edit',
  });
  assert.equal(diff1.nextClock, 17);
  assert.equal(diff1.ops.length, 7);
  assert.deepEqual(
    diff1.ops.map((entry) => `${entry.collection}:${entry.key}:${entry.deleted ? 'del' : 'set'}`),
    [
      'nodes:n1:set',
      'nodes:n2:del',
      'nodes:n3:set',
      'edges:e1:del',
      'meta:name:set',
      'meta:viewport:set',
      'meta:consistencyLock:del',
    ],
  );
  assert.equal(diff1.ops[0]?.opId, 'edit:alice:11:0');
  assert.equal(diff1.ops[1]?.value, null);
  assert.equal(diff1.ops[6]?.value, null);
  assert.equal(diff1.ops.every((entry) => validateCrdtOp(entry).ok), true);

  // Apply delete, then resurrect n2 with a strictly higher clock.
  const afterDelete = applyCrdtOps(seeded, diff1.ops).doc;
  assert.equal(afterDelete.nodes.n2.deleted, true);
  assert.equal(afterDelete.clock, 17);
  const resurrectedCanvas = { ...mutated, nodes: [...mutated.nodes.slice(0, 2), makeNode('n2', 90, 90, 'back')] };
  const diff2 = diffCanvasToCrdtOps(afterDelete, resurrectedCanvas, { actorId: 'alice', ts: 1_700_000_000_200 });
  assert.equal(diff2.ops.length, 1);
  assert.equal(diff2.ops[0]?.collection, 'nodes');
  assert.equal(diff2.ops[0]?.key, 'n2');
  assert.equal(diff2.ops[0]?.deleted, false);
  assert.ok((diff2.ops[0]?.clock ?? 0) > afterDelete.nodes.n2.clock);
  const afterResurrect = applyCrdtOps(afterDelete, diff2.ops).doc;
  assert.equal(afterResurrect.nodes.n2.deleted, false);
  assert.equal(materializeCanvasFromCrdt(afterResurrect).nodes.find((n) => n.id === 'n2')?.position.x, 90);

  // Invalid actorId or opIdPrefix fail loudly.
  assert.throws(() => diffCanvasToCrdtOps(seeded, base, { actorId: 'bad actor!' }), /Invalid CRDT actorId/);
  assert.throws(() => diffCanvasToCrdtOps(seeded, base, { actorId: 'alice', opIdPrefix: 'bad prefix!' }), /Invalid CRDT opIdPrefix/);
});

test('two-actor concurrent edits via diffCanvasToCrdtOps converge to byte-identical canvases', () => {
  const base = makeCanvas();
  const docStart = hydrateCrdtDocFromCanvas(base);

  const aliceCanvas: CanvasDocument = {
    ...base,
    name: 'Alice Cut',
    nodes: [makeNode('n1', 111, 222, 'alice edit'), base.nodes[1]],
    edges: [...base.edges, makeEdge('e-a', 'n1', 'n-a')],
  };
  aliceCanvas.nodes.push(makeNode('n-a', 300, 10, 'alice added'));

  const bobCanvas: CanvasDocument = {
    ...base,
    nodes: [base.nodes[0], makeNode('n2', 555, 666, 'bob edit'), makeNode('n-b', 400, 20, 'bob added')],
    edges: [makeEdge('e-b', 'n2', 'n-b')],
    viewport: { x: 42, y: 24, zoom: 1.5 },
  };

  const aliceOps = diffCanvasToCrdtOps(docStart, aliceCanvas, { actorId: 'actor-alice', ts: 100 }).ops;
  const bobOps = diffCanvasToCrdtOps(docStart, bobCanvas, { actorId: 'actor-bob', ts: 100 }).ops;

  const docAB = applyCrdtOps(applyCrdtOps(docStart, aliceOps).doc, bobOps).doc;
  const docBA = applyCrdtOps(applyCrdtOps(docStart, bobOps).doc, aliceOps).doc;

  const matAB = materializeCanvasFromCrdt(docAB);
  const matBA = materializeCanvasFromCrdt(docBA);
  assert.equal(JSON.stringify(matAB), JSON.stringify(matBA));
  assert.deepEqual(matAB.nodes.map((n) => n.id), ['n-a', 'n-b', 'n1', 'n2']);
});

test('applyCrdtOpsAndMaterialize preserves object references for untouched entities and skips duplicate replay', () => {
  const base = makeCanvas();
  const doc = hydrateCrdtDocFromCanvas(base);
  const updateN2 = op({
    opId: 'u-n2',
    actorId: 'bob',
    clock: 5,
    collection: 'nodes',
    key: 'n2',
    value: makeNode('n2', 777, 888, 'moved'),
  });

  const first = applyCrdtOpsAndMaterialize(base, doc, [updateN2], { updatedAt: '2026-06-01T00:00:00.000Z' });
  assert.equal(first.changed, true);
  assert.deepEqual(first.appliedOpIds, ['u-n2']);
  assert.equal(first.canvas.id, base.id);
  assert.equal(first.canvas.projectId, base.projectId);
  assert.equal(first.canvas.revision, base.revision);
  assert.equal(first.canvas.schemaVersion, base.schemaVersion);
  assert.equal(first.canvas.createdAt, base.createdAt);
  assert.equal(first.canvas.updatedAt, '2026-06-01T00:00:00.000Z');
  assert.equal(first.canvas.nodes[0], base.nodes[0]);
  assert.notEqual(first.canvas.nodes[1], base.nodes[1]);
  assert.equal(first.canvas.edges[0], base.edges[0]);
  assert.equal(first.canvas.viewport, base.viewport);
  assert.equal(first.canvas.consistencyLock, base.consistencyLock);

  // Duplicate replay returns changed: false and exact baseCanvas reference.
  const replay = applyCrdtOpsAndMaterialize(first.canvas, first.doc, [updateN2]);
  assert.equal(replay.changed, false);
  assert.deepEqual(replay.appliedOpIds, []);
  assert.equal(replay.canvas, first.canvas);

  // Invalid op is rejected without mutating canvas.
  const invalid = { opId: 'bad', actorId: 'bob', clock: -1, collection: 'nodes', key: 'n1', value: {}, deleted: false } as unknown as CrdtOp;
  const rejected = applyCrdtOpsAndMaterialize(first.canvas, first.doc, [invalid]);
  assert.equal(rejected.changed, false);
  assert.equal(rejected.canvas, first.canvas);

  // Tombstone on viewport removes viewport instead of reviving baseCanvas.viewport.
  const clearVp = op({ opId: 'del-vp', actorId: 'bob', clock: 6, collection: 'meta', key: 'viewport', deleted: true });
  const cleared = applyCrdtOpsAndMaterialize(first.canvas, first.doc, [clearVp]);
  assert.equal(cleared.changed, true);
  assert.equal('viewport' in cleared.canvas, false);
  assert.equal(cleared.canvas.nodes[0], base.nodes[0]);
});

test('chunkCrdtOps handles boundary sizes and exports MAX_CRDT_CLOCK_JUMP', () => {
  assert.equal(MAX_CRDT_OPS_BATCH, 200);
  assert.equal(MAX_CRDT_CLOCK_JUMP, 1_000_000);
  const mk = (count: number) => Array.from({ length: count }, (_, idx) =>
    op({ opId: `c-${idx}`, actorId: 'a', clock: idx + 1, collection: 'nodes', key: `n-${idx}`, value: makeNode(`n-${idx}`, idx, 0) }),
  );
  assert.deepEqual(chunkCrdtOps([]), []);
  assert.deepEqual(chunkCrdtOps(mk(1)).map((c) => c.length), [1]);
  assert.deepEqual(chunkCrdtOps(mk(200)).map((c) => c.length), [200]);
  assert.deepEqual(chunkCrdtOps(mk(201)).map((c) => c.length), [200, 1]);
  assert.deepEqual(chunkCrdtOps(mk(450)).map((c) => c.length), [200, 200, 50]);
});

test('createSseCollabTransport manages connect, chunked push, presence, abort, and error lifecycle', async () => {
  const states: string[] = [];
  const errors: string[] = [];
  const pushedSizes: number[] = [];
  const presenceCalls: Array<{ kind: 'send' | 'leave'; projectId: string; canvasId: string }> = [];
  let cleanupCalls = 0;
  let openCalls = 0;
  let lastSignal: AbortSignal | undefined;
  let useCloseObject = false;
  let shouldThrow = false;

  const transport = createSseCollabTransport({
    openStream(options, streamHandlers) {
      openCalls += 1;
      lastSignal = options.signal;
      if (shouldThrow) throw new Error('stream boom');
      streamHandlers.onStateChange?.('open');
      if (useCloseObject) return { close: () => { cleanupCalls += 1; } };
      return () => { cleanupCalls += 1; };
    },
    async postOps(_target, batch) {
      pushedSizes.push(batch.length);
      return { serverSeq: pushedSizes.length * 10, accepted: batch.length, duplicated: 0 };
    },
    async sendPresence(target, _entry) {
      presenceCalls.push({ kind: 'send', ...target });
    },
    async leavePresence(target) {
      presenceCalls.push({ kind: 'leave', ...target });
    },
  });

  assert.equal(transport.kind, 'sse');
  const handlers: CollabTransportHandlers = {
    onOps() { /* noop */ },
    onPresence() { /* noop */ },
    onStateChange(state) { states.push(state); },
    onError(err) { errors.push(err.message); },
  };
  const presence: PresenceEntry = {
    actorId: 'u1',
    displayName: 'Alice',
    color: '#2563eb',
    cursor: { x: 1, y: 2 },
    selectedNodeIds: [],
    updatedAt: 1,
  };

  // Pre-connect calls fail cleanly.
  await assert.rejects(() => transport.pushOps([]), /not connected/);
  await assert.rejects(() => transport.sendPresence(presence), /not connected/);

  // Connect, empty push, chunked >200 push, presence send/leave, idempotent disconnect.
  const external = new AbortController();
  await transport.connect({ projectId: 'p1', canvasId: 'c1', signal: external.signal }, handlers);
  assert.equal(openCalls, 1);
  assert.equal(lastSignal?.aborted, false);
  assert.deepEqual(await transport.pushOps([]), { serverSeq: 0, accepted: 0, duplicated: 0 });
  assert.deepEqual(pushedSizes, []);

  const manyOps = Array.from({ length: 205 }, (_, i) =>
    op({ opId: `t-${i}`, actorId: 'a', clock: i + 1, collection: 'nodes', key: `n-${i}`, value: makeNode(`n-${i}`, i, 0) }),
  );
  assert.deepEqual(await transport.pushOps(manyOps), { serverSeq: 20, accepted: 205, duplicated: 0 });
  assert.deepEqual(pushedSizes, [200, 5]);
  await transport.sendPresence(presence);
  await transport.leavePresence?.();
  assert.equal(presenceCalls.length, 2);

  // External abort triggers cleanup & closed once; follow-up disconnect is idempotent.
  external.abort();
  assert.equal(lastSignal?.aborted, true);
  assert.equal(cleanupCalls, 1);
  transport.disconnect();
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(states, ['connecting', 'open', 'closed']);

  // Already-aborted signal skips openStream completely.
  await transport.connect({ projectId: 'p1', canvasId: 'c1', signal: external.signal }, handlers);
  assert.equal(openCalls, 1);

  // `{ close() }` handle style cleans up on disconnect.
  useCloseObject = true;
  await transport.connect({ projectId: 'p1', canvasId: 'c2' }, handlers);
  transport.disconnect();
  assert.equal(cleanupCalls, 2);

  // Synchronous throw reports error state and rethrows.
  shouldThrow = true;
  assert.throws(() => transport.connect({ projectId: 'p1', canvasId: 'c3' }, handlers), /stream boom/);
  assert.deepEqual(errors, ['stream boom']);
  assert.equal(states.at(-1), 'error');
});
