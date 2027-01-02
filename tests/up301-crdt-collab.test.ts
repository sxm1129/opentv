import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCrdtOps,
  compareCrdtStamp,
  computeCrdtDelta,
  createEmptyCrdtDoc,
  hydrateCrdtDocFromCanvas,
  materializeCanvasFromCrdt,
  MAX_PRESENCE_COORD,
  MAX_PRESENCE_NAME_LEN,
  MAX_PRESENCE_SELECTED_NODES,
  mergeCrdtDocs,
  sanitizePresenceEntry,
  validateCrdtOp,
  type CrdtOp,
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
