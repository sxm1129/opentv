import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CanvasDocument,
  CanvasNode,
  ScriptShot,
} from '../shared/types.ts';
import {
  canFastForwardRevisionFromLedger,
  classifyNodeStatusPatch,
  computeProtectedNodeIds,
  computeTopologicalLevels,
  extFromMime,
  extractJsonObject,
  hasNodeOutput,
  parseShotsFromLlm,
  preserveShotNodeBindings,
  removeDownstreamNodeIds,
  resolveEditorShots,
  settledIdleStatus,
  TRANSIENT_NODE_DATA_KEYS,
  type CanvasTransition,
} from '../server/workflows/dag-helpers.ts';

function makeNode(
  id: string,
  type: CanvasNode['type'] = 'image',
  data: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data: {
      label: id,
      nodeType: type,
      status: 'idle',
      ...data,
    },
  };
}

function makeCanvas(
  nodes: CanvasNode[],
  edges: Array<[string, string]> = [],
): CanvasDocument {
  return {
    id: 'canvas-1',
    projectId: 'proj-1',
    name: 'Test Canvas',
    nodes,
    edges: edges.map(([source, target], i) => ({
      id: `e-${i}`,
      source,
      target,
    })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeShot(index: number, overrides: Partial<ScriptShot> = {}): ScriptShot {
  return {
    id: `shot-${index}`,
    index,
    title: `Shot ${index}`,
    scene: `Scene ${index}`,
    visualPrompt: `Visual ${index}`,
    durationSec: 5,
    ...overrides,
  };
}

test('computeTopologicalLevels orders diamond DAG, disconnected nodes, and respects input order tie-breaking', () => {
  const canvas = makeCanvas(
    [makeNode('a', 'text'), makeNode('b'), makeNode('c'), makeNode('d', 'video'), makeNode('iso', 'audio')],
    [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']],
  );
  const levels = computeTopologicalLevels(canvas);
  assert.deepEqual(
    levels.map((level) => level.map((n) => n.id)),
    [['a', 'iso'], ['b', 'c'], ['d']],
  );
});

test('computeTopologicalLevels scopes targetIds, ignores missing upstream edges, and excludes completed workflow sources', () => {
  const sourceAsset = makeNode('src-img', 'image', {
    status: 'completed',
    outputAssets: [{
      id: 'asset-1',
      name: 'src.png',
      kind: 'image',
      relativePath: 'assets/images/src.png',
      mimeType: 'image/png',
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  });
  const canvas = makeCanvas(
    [sourceAsset, makeNode('mid', 'video'), makeNode('leaf', 'editor'), makeNode('unselected', 'text')],
    [['src-img', 'mid'], ['unselected', 'mid'], ['mid', 'leaf']],
  );
  const targetIds = new Set(['src-img', 'mid', 'leaf']);
  const levels = computeTopologicalLevels(canvas, targetIds);
  assert.deepEqual(
    levels.map((level) => level.map((n) => n.id)),
    [['mid'], ['leaf']],
  );
});

test('computeTopologicalLevels throws on self-loop and multi-node cycles', () => {
  const selfLoop = makeCanvas([makeNode('a')], [['a', 'a']]);
  assert.throws(
    () => computeTopologicalLevels(selfLoop),
    /Workflow graph contains a cycle; please remove circular edges/,
  );

  const cycle = makeCanvas(
    [makeNode('a'), makeNode('b'), makeNode('c')],
    [['a', 'b'], ['b', 'c'], ['c', 'a']],
  );
  assert.throws(
    () => computeTopologicalLevels(cycle),
    /Workflow graph contains a cycle; please remove circular edges/,
  );
});

test('computeProtectedNodeIds computes transitive upstream closure and terminates on cycles', () => {
  const canvas = makeCanvas(
    [makeNode('root'), makeNode('mid'), makeNode('target'), makeNode('child'), makeNode('other')],
    [['root', 'mid'], ['mid', 'target'], ['target', 'child'], ['target', 'root']],
  );
  const protectedIds = computeProtectedNodeIds(canvas, ['target']);
  assert.deepEqual([...protectedIds].sort(), ['mid', 'root', 'target']);
  assert.equal(computeProtectedNodeIds(canvas, []).size, 0);
});

test('removeDownstreamNodeIds removes only active downstream closure and handles missing start and cycles', () => {
  const canvas = makeCanvas(
    [makeNode('a'), makeNode('b'), makeNode('c'), makeNode('d'), makeNode('keep')],
    [['a', 'b'], ['b', 'c'], ['c', 'd'], ['c', 'a']],
  );
  const targets = new Set(['a', 'b', 'd', 'keep']);
  assert.equal(removeDownstreamNodeIds(canvas, targets, 'missing'), false);
  assert.deepEqual([...targets].sort(), ['a', 'b', 'd', 'keep']);

  assert.equal(removeDownstreamNodeIds(canvas, targets, 'a'), true);
  // Traversal stops at 'c' because 'c' is not in targets, so 'd' stays active.
  assert.deepEqual([...targets].sort(), ['d', 'keep']);
});

test('canFastForwardRevisionFromLedger enforces transition kinds, run scoping, cycles, and hop limit', () => {
  const scope = {
    runId: 'run-1',
    targetNodeIds: new Set(['t1']),
    protectedNodeIds: new Set(['u1', 't1']),
  };

  assert.equal(canFastForwardRevisionFromLedger(undefined, 'r1', 'r1', scope), true);
  assert.equal(canFastForwardRevisionFromLedger(undefined, 'r1', 'r2', scope), false);

  const ledger = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'reconcile', touchedNodeIds: new Set(['t1']), runId: 'other' }],
    ['r2', { toRevision: 'r3', kind: 'transient', touchedNodeIds: new Set(['unrelated']), runId: 'other' }],
    ['r3', { toRevision: 'r4', kind: 'node_output', touchedNodeIds: new Set(['unrelated']), runId: 'other' }],
    ['r4', { toRevision: 'r5', kind: 'node_output', touchedNodeIds: new Set(['t1']), runId: 'run-1' }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(ledger, 'r1', 'r5', scope), true);
  assert.equal(
    canFastForwardRevisionFromLedger(ledger, 'r1', 'r3', { ...scope, transientOnly: true }),
    true,
  );
  assert.equal(
    canFastForwardRevisionFromLedger(ledger, 'r1', 'r5', { ...scope, transientOnly: true }),
    false,
  );

  // Foreign node_output on protected upstream node blocks fast-forward.
  const blockedUpstream = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'node_output', touchedNodeIds: new Set(['u1']), runId: 'other' }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(blockedUpstream, 'r1', 'r2', scope), false);

  // Foreign transient on target node blocks fast-forward, while upstream transient passes.
  const blockedTarget = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'transient', touchedNodeIds: new Set(['t1']), runId: 'other' }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(blockedTarget, 'r1', 'r2', scope), false);

  const allowedUpstreamTransient = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'transient', touchedNodeIds: new Set(['u1']), runId: 'other' }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(allowedUpstreamTransient, 'r1', 'r2', scope), true);

  // Graph mutations always block.
  const mutation = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'graph_mutation', touchedNodeIds: new Set(), runId: 'run-1' }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(mutation, 'r1', 'r2', scope), false);

  // Cycles return false.
  const cyclic = new Map<string, CanvasTransition>([
    ['r1', { toRevision: 'r2', kind: 'reconcile', touchedNodeIds: new Set() }],
    ['r2', { toRevision: 'r1', kind: 'reconcile', touchedNodeIds: new Set() }],
  ]);
  assert.equal(canFastForwardRevisionFromLedger(cyclic, 'r1', 'r3', scope), false);

  // Chains longer than 64 hops return false.
  const longLedger = new Map<string, CanvasTransition>();
  for (let i = 0; i < 66; i++) {
    longLedger.set(`r${i}`, { toRevision: `r${i + 1}`, kind: 'reconcile', touchedNodeIds: new Set() });
  }
  assert.equal(canFastForwardRevisionFromLedger(longLedger, 'r0', 'r64', scope), true);
  assert.equal(canFastForwardRevisionFromLedger(longLedger, 'r0', 'r65', scope), false);
});

test('status and output helpers stay consistent', () => {
  assert.equal(TRANSIENT_NODE_DATA_KEYS.has('status'), true);
  assert.equal(classifyNodeStatusPatch('running', {}), 'transient');
  assert.equal(classifyNodeStatusPatch('error', { errorMessage: 'boom', stale: true }), 'transient');
  assert.equal(classifyNodeStatusPatch('completed', { outputText: 'hello' }), 'node_output');

  const emptyNode = makeNode('n1');
  const assetNode = makeNode('n2', 'image', {
    outputAssets: [{
      id: 'a1',
      name: 'a.png',
      kind: 'image',
      relativePath: 'assets/images/a.png',
      mimeType: 'image/png',
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  });
  const textNode = makeNode('n3', 'text', { outputText: 'done' });
  const blankOutputNode = makeNode('n4', 'text', { outputAssets: [], outputText: '' });

  assert.equal(hasNodeOutput(emptyNode), false);
  assert.equal(settledIdleStatus(emptyNode), 'idle');
  assert.equal(hasNodeOutput(blankOutputNode), false);
  assert.equal(settledIdleStatus(blankOutputNode), 'idle');
  assert.equal(hasNodeOutput(assetNode), true);
  assert.equal(settledIdleStatus(assetNode), 'completed');
  assert.equal(hasNodeOutput(textNode), true);
  assert.equal(settledIdleStatus(textNode), 'completed');
});

test('extFromMime maps known media types and falls back safely', () => {
  assert.equal(extFromMime(undefined, '.bin'), '.bin');
  assert.equal(extFromMime('image/PNG; charset=utf-8', '.bin'), '.png');
  assert.equal(extFromMime('image/jpeg', '.bin'), '.jpg');
  assert.equal(extFromMime('image/webp', '.bin'), '.webp');
  assert.equal(extFromMime('image/gif', '.bin'), '.gif');
  assert.equal(extFromMime('image/bmp', '.bin'), '.bmp');
  assert.equal(extFromMime('image/avif', '.bin'), '.avif');
  assert.equal(extFromMime('video/mp4', '.bin'), '.mp4');
  assert.equal(extFromMime('video/webm', '.bin'), '.webm');
  assert.equal(extFromMime('audio/mpeg', '.bin'), '.mp3');
  assert.equal(extFromMime('audio/wav', '.bin'), '.wav');
  assert.equal(extFromMime('audio/ogg', '.bin'), '.ogg');
  assert.equal(extFromMime('application/octet-stream', '.bin'), '.bin');
});

test('extractJsonObject and parseShotsFromLlm handle fenced JSON, prose wrappers, clamping, and errors', () => {
  assert.deepEqual(extractJsonObject('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(extractJsonObject('Result:\n[1, 2, 3]\nThanks!'), [1, 2, 3]);
  assert.deepEqual(extractJsonObject('Prefix {"nested":{"a":1}} Suffix'), { nested: { a: 1 } });
  assert.throws(() => extractJsonObject('no json here'), /did not contain valid JSON/);

  const parsed = parseShotsFromLlm(JSON.stringify({
    title: 'Episode 1',
    shots: [
      {
        visual_prompt: 'Opening shot',
        motion_prompt: 'Pan left',
        sfx_prompt: 'Wind',
        duration: 1,
      },
      {
        id: 's-2',
        index: 2,
        title: 'Peak',
        scene: 'Rainy street',
        characters: ['Hero'],
        camera: 'Close-up',
        lighting: 'Neon',
        dialogue: 'Stay back',
        durationSec: 99,
      },
      {
        scene: 'Default duration',
        durationSec: 0,
      },
    ],
  }));
  assert.equal(parsed.title, 'Episode 1');
  assert.equal(parsed.shots.length, 3);
  assert.equal(parsed.shots[0].durationSec, 2);
  assert.equal(parsed.shots[0].motionPrompt, 'Pan left');
  assert.equal(parsed.shots[0].sfxPrompt, 'Wind');
  assert.equal(parsed.shots[1].durationSec, 12);
  assert.deepEqual(parsed.shots[1].characters, ['Hero']);
  assert.equal(parsed.shots[2].durationSec, 5);

  const arrayRoot = parseShotsFromLlm('[{"scene":"Only shot"}]');
  assert.equal(arrayRoot.title, undefined);
  assert.equal(arrayRoot.shots[0].id, 'shot-1');
  assert.equal(arrayRoot.shots[0].title, 'Shot 1');

  const customPrefix = parseShotsFromLlm('[{"scene":"Only shot"}]', 'Clip');
  assert.equal(customPrefix.shots[0].title, 'Clip 1');

  assert.throws(() => parseShotsFromLlm('{"shots":[]}'), /No shots returned in director JSON/);
});

test('preserveShotNodeBindings preserves valid bindings, falls back by position, and drops stale audio on dialogue removal', () => {
  const nodes = [makeNode('img-1'), makeNode('vid-1', 'video'), makeNode('aud-1', 'audio')];
  const prevShots = [
    makeShot(1, { imageNodeId: 'img-1', videoNodeId: 'vid-1', audioNodeId: 'aud-1', dialogue: 'Hello' }),
    makeShot(2, { imageNodeId: 'missing-img', audioNodeId: 'aud-1' }),
  ];
  const nextShots = [
    makeShot(1, { dialogue: '' }),
    makeShot(99, { dialogue: '' }),
  ];

  const unchanged = preserveShotNodeBindings(undefined, nextShots, nodes);
  assert.equal(unchanged, nextShots);

  const preserved = preserveShotNodeBindings(prevShots, nextShots, nodes);
  assert.equal(preserved[0].imageNodeId, 'img-1');
  assert.equal(preserved[0].videoNodeId, 'vid-1');
  assert.equal(preserved[0].audioNodeId, undefined);
  // Falls back by position when counts match and index differs.
  assert.equal(preserved[1].imageNodeId, undefined);
  assert.equal(preserved[1].audioNodeId, 'aud-1');
});

test('resolveEditorShots resolves direct bindings, inferred template chains, and refuses ambiguous scripts', () => {
  const s1 = makeShot(1, { videoNodeId: 'v1' });
  const s2 = makeShot(2, { imageNodeId: 'i2' });
  const canvas = makeCanvas(
    [
      makeNode('dir-1', 'director', { scriptShots: [makeShot(10), makeShot(11)] }),
      makeNode('dir-ambig', 'script', { scriptShots: [makeShot(20)] }),
      makeNode('i1', 'image'),
      makeNode('v1', 'video'),
      makeNode('i2', 'image'),
      makeNode('v-unbound', 'video'),
    ],
    [['dir-1', 'i1'], ['i1', 'v1'], ['dir-1', 'i2'], ['dir-ambig', 'v1']],
  );

  // Explicit connectedShots match by videoNodeId / imageNodeId with empty slots for unbound clips.
  const direct = resolveEditorShots(canvas, [s1, s2], ['v1', 'v-unbound', 'i2']);
  assert.deepEqual(direct.map((s) => s.index), [1, undefined, 2]);

  // Without connectedShots: v1 is fed by both dir-1 and dir-ambig (ambiguous -> empty slot),
  // while i2 is unambiguously fed by dir-1's second shot (index 11).
  const inferred = resolveEditorShots(canvas, [], ['v1', 'i2', 'v-unbound']);
  assert.deepEqual(inferred.map((s) => s.index), [undefined, 11, undefined]);

  // Returns empty array when nothing matches.
  assert.deepEqual(resolveEditorShots(makeCanvas([makeNode('v1', 'video')]), [], ['v1']), []);
});
