import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  computeAlignedPositions,
  computeCompactAutoLayout,
  computeNonOverlappingPosition,
  ensureNonOverlappingLayout,
  findDownstreamNodeIds,
  getDefaultNodeDimensions,
  getStaleNodeIds,
  hasOverlappingNodes,
  markDownstreamStale,
} from '../shared/canvas-graph.ts';
import {
  NODE_CONNECTION_WHITELIST,
  canConnectPorts,
  canNodesConnect,
  getEdgeSemanticBadge,
  getNodeInputPorts,
  getNodeOutputPorts,
  reconcileEdgesForNodeMode,
  resolveConnectionPlan,
} from '../shared/canvas-ports.ts';
import { getQuickSpawnOptions } from '../shared/canvas-quick-spawn.ts';
import {
  computeVisiblePromptLength,
  formatSlotLabel,
  parsePromptMentions,
  type PromptMentionRef,
} from '../shared/prompt-mentions.ts';
import type { CanvasEdge, CanvasNode, NodeStatus, NodeType, WorkflowTemplate } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { BUILTIN_WORKFLOW_TEMPLATES, TemplateStore } from '../server/projects/templates.ts';
import { makeValidPng, VALID_MP3_BUFFER, VALID_MP4_BUFFER } from './fixtures/media.ts';
import {
  type ProviderGatewayLike,
  WorkflowExecutor,
} from '../server/workflows/executor.ts';

function makeNode(
  id: string,
  type: NodeType,
  opts: {
    x?: number;
    y?: number;
    status?: NodeStatus;
    mode?: string;
    stale?: boolean;
    staleReason?: string;
    staleSince?: string;
    label?: string;
  } = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: opts.x ?? 0, y: opts.y ?? 0 },
    data: {
      label: opts.label ?? id,
      nodeType: type,
      status: opts.status ?? 'idle',
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.stale !== undefined ? { stale: opts.stale } : {}),
      ...(opts.staleReason !== undefined ? { staleReason: opts.staleReason } : {}),
      ...(opts.staleSince !== undefined ? { staleSince: opts.staleSince } : {}),
    },
  };
}

function makeEdge(
  id: string,
  source: string,
  target: string,
  sourceHandle?: string | null,
  targetHandle?: string | null,
): CanvasEdge {
  return {
    id,
    source,
    target,
    ...(sourceHandle !== undefined ? { sourceHandle } : {}),
    ...(targetHandle !== undefined ? { targetHandle } : {}),
  };
}

describe('shared/canvas-ports', () => {
  it('returns expected input ports across node types and modes', () => {
    assert.deepEqual(
      getNodeInputPorts('text').map((p) => [p.id, p.channel]),
      [
        ['prompt', 'text'],
        ['ref_image', 'image'],
        ['video', 'video'],
      ],
    );
    assert.deepEqual(
      getNodeInputPorts('script').map((p) => [p.id, p.channel]),
      [
        ['prompt', 'text'],
        ['ref_image', 'image'],
        ['video', 'video'],
      ],
    );
    assert.deepEqual(
      getNodeInputPorts('director').map((p) => [p.id, p.channel]),
      [
        ['prompt', 'text'],
        ['ref_image', 'image'],
      ],
    );

    // Image default vs image-to-image/edit/upscale/multi_ref_i2i
    assert.deepEqual(
      getNodeInputPorts('image').map((p) => p.id),
      ['prompt', 'ref_image'],
    );
    for (const mode of ['image-to-image', 'edit', 'upscale', 'multi_ref_i2i']) {
      assert.deepEqual(
        getNodeInputPorts('image', mode).map((p) => p.id),
        ['ref_image', 'prompt'],
      );
    }

    // Video modes
    assert.deepEqual(
      getNodeInputPorts('video', 'first-last-frame').map((p) => [p.id, p.channel]),
      [
        ['first_frame', 'image'],
        ['last_frame', 'image'],
        ['prompt', 'text'],
      ],
    );
    assert.deepEqual(
      getNodeInputPorts('video', 'first_last_frame').map((p) => p.id),
      ['first_frame', 'last_frame', 'prompt'],
    );
    assert.deepEqual(
      getNodeInputPorts('video', 'lipsync').map((p) => [p.id, p.channel]),
      [
        ['video', 'video'],
        ['audio', 'audio'],
        ['prompt', 'text'],
      ],
    );
    assert.deepEqual(
      getNodeInputPorts('video', 'lip-sync').map((p) => p.id),
      ['video', 'audio', 'prompt'],
    );
    for (const mode of ['upscale', 'video-extend', 'extend', 'video_extend']) {
      assert.deepEqual(
        getNodeInputPorts('video', mode).map((p) => [p.id, p.channel]),
        [
          ['video', 'video'],
          ['prompt', 'text'],
        ],
      );
    }
    for (const mode of ['reference-to-video', 'reference_to_video', 'ref2v']) {
      const ports = getNodeInputPorts('video', mode);
      assert.deepEqual(
        ports.map((p) => [p.id, p.channel]),
        [
          ['ref_image', 'image'],
          ['prompt', 'text'],
        ],
      );
      assert.equal(ports[0].multiple, true);
    }
    for (const mode of ['image-to-video', 'text-to-video', undefined]) {
      assert.deepEqual(
        getNodeInputPorts('video', mode).map((p) => [p.id, p.channel]),
        [
          ['first_frame', 'image'],
          ['ref_image', 'image'],
          ['prompt', 'text'],
        ],
      );
    }

    // Audio & Editor
    assert.deepEqual(
      getNodeInputPorts('audio').map((p) => [p.id, p.channel]),
      [
        ['prompt', 'text'],
        ['audio', 'audio'],
        ['video', 'video'],
      ],
    );
    assert.deepEqual(
      getNodeInputPorts('editor').map((p) => [p.id, p.channel]),
      [
        ['video', 'video'],
        ['audio', 'audio'],
        ['ref_image', 'image'],
      ],
    );
  });

  it('returns expected output ports for all node types', () => {
    assert.equal(getNodeOutputPorts('text')[0].id, 'out_text');
    assert.equal(getNodeOutputPorts('script')[0].id, 'out_text');
    assert.equal(getNodeOutputPorts('director')[0].id, 'out_text');
    assert.equal(getNodeOutputPorts('image')[0].id, 'out_image');
    assert.equal(getNodeOutputPorts('video')[0].id, 'out_video');
    assert.equal(getNodeOutputPorts('editor')[0].id, 'out_video');
    assert.equal(getNodeOutputPorts('audio')[0].id, 'out_audio');
  });

  it('validates compatible, incompatible, and legacy handle connections', () => {
    // Explicit valid handles
    const flfLast = canConnectPorts('image', 'out_image', 'video', 'last_frame', 'first-last-frame');
    assert.equal(flfLast.valid, true);
    assert.equal(flfLast.channel, 'image');
    assert.equal(flfLast.resolvedSourceHandle, 'out_image');
    assert.equal(flfLast.resolvedTargetHandle, 'last_frame');
    assert.equal(flfLast.labelZh, '尾帧');
    assert.equal(flfLast.labelEn, 'Last Frame');

    const lipsyncAudio = canConnectPorts('audio', 'out_audio', 'video', 'audio', 'lipsync');
    assert.equal(lipsyncAudio.valid, true);
    assert.equal(lipsyncAudio.channel, 'audio');
    assert.equal(lipsyncAudio.resolvedTargetHandle, 'audio');

    // Stage3D -> blocking video -> HappyWan video-to-video (+ optional style ref image)
    const v2vVideo = canConnectPorts('video', undefined, 'video', undefined, 'video-to-video');
    assert.equal(v2vVideo.valid, true);
    assert.equal(v2vVideo.channel, 'video');
    assert.equal(v2vVideo.resolvedSourceHandle, 'out_video');
    assert.equal(v2vVideo.resolvedTargetHandle, 'video');
    const v2vStyleImg = canConnectPorts('image', 'out_image', 'video', undefined, 'video-to-video');
    assert.equal(v2vStyleImg.valid, true);
    assert.equal(v2vStyleImg.resolvedTargetHandle, 'ref_image');

    // Legacy 'out'/'in'/null/undefined auto-resolution
    const legacyImgToVid = canConnectPorts('image', 'out', 'video', 'in', 'image-to-video');
    assert.equal(legacyImgToVid.valid, true);
    assert.equal(legacyImgToVid.resolvedSourceHandle, 'out_image');
    assert.equal(legacyImgToVid.resolvedTargetHandle, 'first_frame');

    const legacyNullToEditor = canConnectPorts('audio', null, 'editor', undefined);
    assert.equal(legacyNullToEditor.valid, true);
    assert.equal(legacyNullToEditor.channel, 'audio');
    assert.equal(legacyNullToEditor.resolvedSourceHandle, 'out_audio');
    assert.equal(legacyNullToEditor.resolvedTargetHandle, 'audio');
    assert.equal(legacyNullToEditor.labelZh, '音轨');

    // Incompatible channel pairs
    const audioToImage = canConnectPorts('audio', 'out_audio', 'image', null);
    assert.equal(audioToImage.valid, false);
    assert.ok(audioToImage.reasonZh);
    assert.ok(audioToImage.reasonEn);

    const imgToPrompt = canConnectPorts('image', 'out_image', 'video', 'prompt', 'image-to-video');
    assert.equal(imgToPrompt.valid, false);
    assert.ok(imgToPrompt.reasonZh);
    assert.ok(imgToPrompt.reasonEn);

    const textToEditor = canConnectPorts('text', null, 'editor', 'in');
    assert.equal(textToEditor.valid, false);

    // Port unavailable in target mode
    const lastFrameInI2V = canConnectPorts('image', 'out_image', 'video', 'last_frame', 'image-to-video');
    assert.equal(lastFrameInI2V.valid, false);
  });

  it('deduplicates legacy null/"out"/"in" handles and avoids auto-assigning a second slot for the same source', () => {
    const txt = makeNode('txt-1', 'text');
    const img1 = makeNode('img-1', 'image');
    const img2 = makeNode('img-2', 'image');
    const vid = makeNode('vid-1', 'video', { mode: 'first-last-frame' });
    const nodesById = new Map<string, CanvasNode>([
      [txt.id, txt],
      [img1.id, img1],
      [img2.id, img2],
      [vid.id, vid],
    ]);

    // Legacy text -> video edge with sourceHandle 'out' / null must count as already connected
    const legacyTextOut = resolveConnectionPlan(
      [makeEdge('e-txt-legacy-out', txt.id, vid.id, 'out', 'in')],
      txt,
      vid,
      undefined,
      undefined,
      nodesById,
    );
    assert.equal(legacyTextOut.status, 'duplicate');

    const legacyTextNull = resolveConnectionPlan(
      [makeEdge('e-txt-legacy-null', txt.id, vid.id, null, null)],
      txt,
      vid,
      undefined,
      undefined,
      nodesById,
    );
    assert.equal(legacyTextNull.status, 'duplicate');

    // Re-picking an already-connected image (even with legacy 'out'/'in' or semantic first_frame)
    // without an explicit targetHandle must NOT silently auto-assign last_frame
    const legacyImgDup = resolveConnectionPlan(
      [makeEdge('e-img1-legacy', img1.id, vid.id, 'out', 'in')],
      img1,
      vid,
      undefined,
      undefined,
      nodesById,
    );
    assert.equal(legacyImgDup.status, 'duplicate');

    const semanticImgDup = resolveConnectionPlan(
      [makeEdge('e-img1-first', img1.id, vid.id, 'out_image', 'first_frame')],
      img1,
      vid,
      undefined,
      undefined,
      nodesById,
    );
    assert.equal(semanticImgDup.status, 'duplicate');

    // A DIFFERENT image connected without an explicit targetHandle auto-assigns free last_frame
    // even when first_frame is occupied by a legacy 'out'/'in' edge
    const secondImgAutoSlot = resolveConnectionPlan(
      [makeEdge('e-img1-legacy', img1.id, vid.id, 'out', 'in')],
      img2,
      vid,
      undefined,
      undefined,
      nodesById,
    );
    assert.equal(secondImgAutoSlot.status, 'connect');
    assert.equal(secondImgAutoSlot.resolvedSourceHandle, 'out_image');
    assert.equal(secondImgAutoSlot.resolvedTargetHandle, 'last_frame');
    assert.deepEqual(secondImgAutoSlot.replaceEdgeIds, []);

    // Explicit targetHandle='last_frame' from the same image still succeeds when user intentionally wires it
    const explicitLastFrame = resolveConnectionPlan(
      [makeEdge('e-img1-first', img1.id, vid.id, 'out_image', 'first_frame')],
      img1,
      vid,
      'out_image',
      'last_frame',
      nodesById,
    );
    assert.equal(explicitLastFrame.status, 'connect');
    assert.equal(explicitLastFrame.resolvedTargetHandle, 'last_frame');

    // Replacing a single-slot target occupied by a legacy 'in' edge reports it in replaceEdgeIds
    const replaceLegacyFirst = resolveConnectionPlan(
      [makeEdge('e-img1-legacy', img1.id, vid.id, 'out', 'in')],
      img2,
      vid,
      'out_image',
      'first_frame',
      nodesById,
    );
    assert.equal(replaceLegacyFirst.status, 'connect');
    assert.deepEqual(replaceLegacyFirst.replaceEdgeIds, ['e-img1-legacy']);
  });

  it('produces curated quick-spawn options that are always port-compatible', () => {
    const allTypes: NodeType[] = ['text', 'script', 'director', 'image', 'video', 'audio', 'editor', 'stage3d'];

    for (const anchorType of allTypes) {
      const downstream = getQuickSpawnOptions(anchorType, 'downstream');
      assert.ok(downstream.length > 0, `${anchorType} should have downstream options`);
      for (const opt of downstream) {
        const check = canConnectPorts(
          anchorType,
          opt.sourceHandle,
          opt.nodeType,
          opt.targetHandle,
          opt.mode,
        );
        assert.equal(
          check.valid,
          true,
          `Downstream option ${opt.id} from ${anchorType} should be valid: ${check.reasonEn ?? ''}`,
        );
      }

      const upstream = getQuickSpawnOptions(anchorType, 'upstream');
      assert.ok(upstream.length > 0, `${anchorType} should have upstream options`);
      for (const opt of upstream) {
        const check = canConnectPorts(
          opt.nodeType,
          opt.sourceHandle,
          anchorType,
          opt.targetHandle,
        );
        assert.equal(
          check.valid,
          true,
          `Upstream option ${opt.id} into ${anchorType} should be valid: ${check.reasonEn ?? ''}`,
        );
      }
    }

    // Director skips recommending director downstream
    const directorDown = getQuickSpawnOptions('director', 'downstream');
    assert.equal(directorDown.some((o) => o.nodeType === 'director'), false);

    // Specific upstream handle filtering
    const lastFrameUp = getQuickSpawnOptions('video', 'upstream', 'last_frame', 'first-last-frame');
    assert.equal(lastFrameUp.length, 1);
    assert.equal(lastFrameUp[0].nodeType, 'image');
    assert.equal(lastFrameUp[0].targetHandle, 'last_frame');
    assert.equal(lastFrameUp[0].sourceHandle, 'out_image');

    const audioUp = getQuickSpawnOptions('video', 'upstream', 'audio', 'lipsync');
    assert.deepEqual(
      audioUp.map((o) => o.mode),
      ['text-to-speech', 'text-to-music', 'text-to-sfx'],
    );
    assert.ok(audioUp.every((o) => o.targetHandle === 'audio' && o.sourceHandle === 'out_audio'));
  });

  it('enforces explicit NODE_CONNECTION_WHITELIST across video->video and reference workflows', () => {
    assert.equal(canNodesConnect('video', 'video'), true);
    assert.equal(canNodesConnect('audio', 'video'), true);
    assert.equal(canNodesConnect('image', 'text'), true);
    assert.equal(canNodesConnect('video', 'image'), false);
    assert.equal(canNodesConnect('audio', 'image'), false);
    assert.equal(NODE_CONNECTION_WHITELIST.video.includes('video'), true);
    assert.equal(NODE_CONNECTION_WHITELIST.audio.includes('video'), true);
    assert.equal(NODE_CONNECTION_WHITELIST.audio.includes('image'), false);
  });

  it('computes localized semantic edge badges', () => {
    const img = makeNode('img-1', 'image');
    const vid = makeNode('vid-1', 'video', { mode: 'first-last-frame' });
    const ed = makeNode('ed-1', 'editor');
    const nodesById = new Map<string, CanvasNode>([
      [img.id, img],
      [vid.id, vid],
      [ed.id, ed],
    ]);

    const eLast = makeEdge('e1', img.id, vid.id, 'out_image', 'last_frame');
    assert.deepEqual(getEdgeSemanticBadge(eLast, nodesById, true), {
      label: '尾帧',
      channel: 'image',
    });
    assert.deepEqual(getEdgeSemanticBadge(eLast, nodesById, false), {
      label: 'Last Frame',
      channel: 'image',
    });

    const eLegacy = makeEdge('e2', vid.id, ed.id, null, null);
    assert.deepEqual(getEdgeSemanticBadge(eLegacy, nodesById, true), {
      label: '视频轨',
      channel: 'video',
    });
  });

  it('reconciles incoming edges on node mode switch (remap, prune incompatible, dedup single-slot)', () => {
    const imgA = makeNode('img-a', 'image');
    const imgB = makeNode('img-b', 'image');
    const txt = makeNode('txt-1', 'text');
    const vidRef = makeNode('vid-1', 'video', { mode: 'reference-to-video' });
    const nodesById = new Map<string, CanvasNode>([
      [imgA.id, imgA],
      [imgB.id, imgB],
      [txt.id, txt],
      [vidRef.id, vidRef],
    ]);

    // Switching from first-last-frame to reference-to-video remaps first_frame & last_frame -> ref_image (multiple)
    const edgesFlf: CanvasEdge[] = [
      makeEdge('e-first', imgA.id, vidRef.id, 'out_image', 'first_frame'),
      makeEdge('e-last', imgB.id, vidRef.id, 'out_image', 'last_frame'),
      makeEdge('e-prompt', txt.id, vidRef.id, 'out_text', 'prompt'),
    ];
    const toRef = reconcileEdgesForNodeMode(vidRef, edgesFlf, nodesById);
    assert.equal(toRef.remappedCount, 2);
    assert.equal(toRef.removedCount, 0);
    assert.equal(toRef.edges.length, 3);
    assert.equal(toRef.edges.find((e) => e.id === 'e-first')?.targetHandle, 'ref_image');
    assert.equal(toRef.edges.find((e) => e.id === 'e-last')?.targetHandle, 'ref_image');
    assert.equal(toRef.edges.find((e) => e.id === 'e-prompt')?.targetHandle, 'prompt');

    // Switching to lipsync drops incompatible image edges while retaining compatible prompt edge
    const vidLipsync = makeNode('vid-1', 'video', { mode: 'lipsync' });
    nodesById.set(vidLipsync.id, vidLipsync);
    const toLipsync = reconcileEdgesForNodeMode(vidLipsync, toRef.edges, nodesById);
    assert.equal(toLipsync.remappedCount, 0);
    assert.equal(toLipsync.removedCount, 2);
    assert.deepEqual(
      toLipsync.edges.map((e) => e.id),
      ['e-prompt'],
    );

    // Deduplicates single-slot collision when two image edges target first_frame
    const vidI2v = makeNode('vid-1', 'video', { mode: 'image-to-video' });
    nodesById.set(vidI2v.id, vidI2v);
    const dupSingleSlotEdges: CanvasEdge[] = [
      makeEdge('e-dup-1', imgA.id, vidI2v.id, 'out_image', 'first_frame'),
      makeEdge('e-dup-2', imgB.id, vidI2v.id, 'out_image', 'first_frame'),
    ];
    const deduped = reconcileEdgesForNodeMode(vidI2v, dupSingleSlotEdges, nodesById);
    assert.equal(deduped.removedCount, 1);
    assert.deepEqual(
      deduped.edges.map((e) => e.id),
      ['e-dup-1'],
    );

    // Switching from reference-to-video to image-to-video promotes the first ref_image edge to first_frame
    const refOnlyEdges: CanvasEdge[] = [
      makeEdge('e-ref-only', imgA.id, vidI2v.id, 'out_image', 'ref_image'),
      makeEdge('e-prompt-2', txt.id, vidI2v.id, 'out_text', 'prompt'),
    ];
    const promoted = reconcileEdgesForNodeMode(vidI2v, refOnlyEdges, nodesById);
    assert.equal(promoted.remappedCount, 1);
    assert.equal(promoted.removedCount, 0);
    assert.equal(promoted.edges.find((e) => e.id === 'e-ref-only')?.targetHandle, 'first_frame');
    assert.equal(promoted.edges.find((e) => e.id === 'e-prompt-2')?.targetHandle, 'prompt');

    // Keeps ref_image intact when first_frame is already occupied by another edge
    const withFirstAndRef: CanvasEdge[] = [
      makeEdge('e-ff', imgA.id, vidI2v.id, 'out_image', 'first_frame'),
      makeEdge('e-ref', imgB.id, vidI2v.id, 'out_image', 'ref_image'),
    ];
    const preserved = reconcileEdgesForNodeMode(vidI2v, withFirstAndRef, nodesById);
    assert.equal(preserved.remappedCount, 0);
    assert.equal(preserved.edges.find((e) => e.id === 'e-ff')?.targetHandle, 'first_frame');
    assert.equal(preserved.edges.find((e) => e.id === 'e-ref')?.targetHandle, 'ref_image');
  });
});

describe('shared/canvas-graph', () => {
  it('finds downstream nodes transitively and safely handles cycles', () => {
    const edges: CanvasEdge[] = [
      makeEdge('e1', 'A', 'B'),
      makeEdge('e2', 'B', 'C'),
      makeEdge('e3', 'A', 'D'),
      makeEdge('e4', 'D', 'C'),
      // Cycle back to start node and internal cycle
      makeEdge('e5', 'C', 'A'),
      makeEdge('e6', 'C', 'B'),
    ];

    const downstream = findDownstreamNodeIds(edges, ['A']);
    assert.deepEqual(new Set(downstream), new Set(['B', 'C', 'D']));
    assert.equal(downstream.length, 3);
    assert.equal(downstream.includes('A'), false);
  });

  it('marks only completed downstream nodes stale and preserves reference when unchanged', () => {
    const nodes: CanvasNode[] = [
      makeNode('src', 'image', { status: 'completed' }),
      makeNode('downCompleted', 'video', { status: 'completed' }),
      makeNode('downIdle', 'video', { status: 'idle' }),
      makeNode('downDeepCompleted', 'editor', { status: 'completed' }),
      makeNode('unrelatedCompleted', 'video', { status: 'completed' }),
    ];
    const edges: CanvasEdge[] = [
      makeEdge('e1', 'src', 'downCompleted'),
      makeEdge('e2', 'src', 'downIdle'),
      makeEdge('e3', 'downCompleted', 'downDeepCompleted'),
    ];

    const iso = '2026-12-15T10:00:00.000Z';
    const marked = markDownstreamStale(nodes, edges, ['src'], '上游图片已更新', iso);
    assert.deepEqual(marked.staleIds, ['downCompleted', 'downDeepCompleted']);
    assert.notEqual(marked.nodes, nodes);
    assert.deepEqual(getStaleNodeIds(marked.nodes), ['downCompleted', 'downDeepCompleted']);

    const srcAfter = marked.nodes.find((n) => n.id === 'src')!;
    assert.equal(srcAfter.data.stale, undefined);
    const idleAfter = marked.nodes.find((n) => n.id === 'downIdle')!;
    assert.equal(idleAfter.data.stale, undefined);
    const deepAfter = marked.nodes.find((n) => n.id === 'downDeepCompleted')!;
    assert.equal(deepAfter.data.stale, true);
    assert.equal(deepAfter.data.staleReason, '上游图片已更新');
    assert.equal(deepAfter.data.staleSince, iso);

    // Calling again with identical reason (even with a newer timestamp) preserves referential identity & staleSince
    const laterIso = '2026-12-15T10:05:00.000Z';
    const idempotent = markDownstreamStale(marked.nodes, edges, ['src'], '上游图片已更新', laterIso);
    assert.equal(idempotent.nodes, marked.nodes);
    assert.equal(idempotent.nodes.find((n) => n.id === 'downDeepCompleted')?.data.staleSince, iso);

    // getStaleNodeIds only counts completed nodes with stale === true (ignores idle/running/error)
    const mixedStaleNodes: CanvasNode[] = [
      makeNode('n-completed-stale', 'video', { status: 'completed', stale: true }),
      makeNode('n-idle-stale', 'video', { status: 'idle', stale: true }),
      makeNode('n-running-stale', 'video', { status: 'running', stale: true }),
      makeNode('n-error-stale', 'video', { status: 'error', stale: true }),
      makeNode('n-completed-fresh', 'video', { status: 'completed', stale: false }),
    ];
    assert.deepEqual(getStaleNodeIds(mixedStaleNodes), ['n-completed-stale']);

    // No completed downstream nodes preserves referential identity
    const noChange = markDownstreamStale(nodes, edges, ['downIdle'], 'noop', iso);
    assert.equal(noChange.nodes, nodes);
    assert.deepEqual(noChange.staleIds, []);
  });

  it('computes aligned positions for left, top, center-y, and distribute-x', () => {
    const nodes = [
      makeNode('n1', 'image', { x: 100, y: 50 }),
      makeNode('n2', 'video', { x: 400, y: 200 }),
      makeNode('n3', 'editor', { x: 1100, y: 120 }),
    ];
    const measured = {
      n1: { width: 280, height: 200 },
      n2: { width: 280, height: 400 },
      n3: { width: 320, height: 200 },
    };

    const left = computeAlignedPositions(nodes, ['n1', 'n2', 'n3'], measured, 'left');
    assert.equal(left.get('n1')?.x, 100);
    assert.equal(left.get('n2')?.x, 100);
    assert.equal(left.get('n3')?.x, 100);

    const top = computeAlignedPositions(nodes, ['n1', 'n2', 'n3'], measured, 'top');
    assert.equal(top.get('n1')?.y, 50);
    assert.equal(top.get('n2')?.y, 50);
    assert.equal(top.get('n3')?.y, 50);

    const centerY = computeAlignedPositions(nodes, ['n1', 'n2', 'n3'], measured, 'center-y');
    const cy1 = centerY.get('n1')!.y + 100;
    const cy2 = centerY.get('n2')!.y + 200;
    const cy3 = centerY.get('n3')!.y + 100;
    assert.equal(cy1, cy2);
    assert.equal(cy2, cy3);

    // Wide span: leftmost & rightmost anchored
    const distWide = computeAlignedPositions(nodes, ['n1', 'n2', 'n3'], measured, 'distribute-x');
    assert.equal(distWide.get('n1')?.x, 100);
    assert.equal(distWide.get('n3')?.x, 1100);
    const gap1 = distWide.get('n2')!.x - (distWide.get('n1')!.x + 280);
    const gap2 = distWide.get('n3')!.x - (distWide.get('n2')!.x + 280);
    assert.equal(Math.round(gap1), Math.round(gap2));

    // Cramped overlapping nodes: enforces minimum 36px gap
    const cramped = [
      makeNode('c1', 'image', { x: 100, y: 0 }),
      makeNode('c2', 'image', { x: 120, y: 0 }),
      makeNode('c3', 'image', { x: 140, y: 0 }),
    ];
    const distCramped = computeAlignedPositions(cramped, ['c1', 'c2', 'c3'], {}, 'distribute-x');
    const defaultImgW = 500;
    assert.equal(distCramped.get('c1')?.x, 100);
    assert.equal(distCramped.get('c2')?.x, 100 + defaultImgW + 36);
    assert.equal(distCramped.get('c3')?.x, 100 + defaultImgW + 36 + defaultImgW + 36);
  });

  it('lays out DAG without overlaps for tall measured nodes and handles cycles', () => {
    const nodes = [
      makeNode('dir', 'director', { x: 0, y: 0 }),
      makeNode('img1', 'image', { x: 0, y: 10 }),
      makeNode('img2', 'image', { x: 0, y: 400 }),
      makeNode('vid1', 'video', { x: 0, y: 500 }),
      makeNode('vid2', 'video', { x: 0, y: 20 }),
      makeNode('ed', 'editor', { x: 0, y: 0 }),
    ];
    const edges = [
      makeEdge('e1', 'dir', 'img1'),
      makeEdge('e2', 'dir', 'img2'),
      // vid1 connects to upper img1, vid2 connects to lower img2 (initially crossed Y)
      makeEdge('e3', 'img1', 'vid1'),
      makeEdge('e4', 'img2', 'vid2'),
      makeEdge('e5', 'vid1', 'ed'),
      makeEdge('e6', 'vid2', 'ed'),
    ];
    const measured: Record<string, { width?: number; height?: number }> = {
      dir: { width: 340, height: 420 },
      img1: { width: 300, height: 520 },
      img2: { width: 300, height: 460 },
      vid1: { width: 310, height: 480 },
      vid2: { width: 310, height: 440 },
      ed: { width: 360, height: 360 },
    };

    const laidOut = computeCompactAutoLayout(nodes, edges, measured);
    const byId = new Map(laidOut.map((n) => [n.id, n]));

    // Column ordering strictly left-to-right
    assert.ok(byId.get('dir')!.position.x < byId.get('img1')!.position.x);
    assert.ok(byId.get('img1')!.position.x < byId.get('vid1')!.position.x);
    assert.ok(byId.get('vid1')!.position.x < byId.get('ed')!.position.x);

    // Column X gap respects prevColumn maxWidth + 96
    assert.equal(byId.get('img1')!.position.x - byId.get('dir')!.position.x, 340 + 96);
    assert.equal(byId.get('vid1')!.position.x - byId.get('img1')!.position.x, 300 + 96);

    // Barycenter uncrosses vid1 above vid2
    assert.ok(byId.get('vid1')!.position.y < byId.get('vid2')!.position.y);

    // Row Y gap respects tall measured height + 48
    assert.equal(byId.get('img2')!.position.y - byId.get('img1')!.position.y, 520 + 48);

    // Verify pairwise zero overlap across all laid-out bounding boxes
    for (let i = 0; i < laidOut.length; i++) {
      for (let j = i + 1; j < laidOut.length; j++) {
        const a = laidOut[i];
        const b = laidOut[j];
        const wa = measured[a.id].width!;
        const ha = measured[a.id].height!;
        const wb = measured[b.id].width!;
        const hb = measured[b.id].height!;
        const overlapX = a.position.x < b.position.x + wb && b.position.x < a.position.x + wa;
        const overlapY = a.position.y < b.position.y + hb && b.position.y < a.position.y + ha;
        assert.equal(overlapX && overlapY, false, `Nodes ${a.id} and ${b.id} overlap`);
      }
    }

    // Cycle-safe fallback does not throw and separates nodes vertically in column 0
    const cyclicNodes = [
      makeNode('x1', 'text', { x: 0, y: 0 }),
      makeNode('x2', 'text', { x: 0, y: 10 }),
    ];
    const cyclicEdges = [
      makeEdge('ce1', 'x1', 'x2'),
      makeEdge('ce2', 'x2', 'x1'),
    ];
    const cyclicLayout = computeCompactAutoLayout(cyclicNodes, cyclicEdges, {});
    assert.equal(cyclicLayout.length, 2);
    assert.equal(cyclicLayout[0].position.x, cyclicLayout[1].position.x);
    assert.ok(cyclicLayout[1].position.y >= cyclicLayout[0].position.y + 220 + 48);
  });

  it('detects overlapping node boxes (including eyebrow/handle margin) and auto-layouts only when needed', () => {
    const cleanNodes = [
      makeNode('n1', 'text', { x: 80, y: 120 }),
      makeNode('n2', 'director', { x: 560, y: 120 }),
    ];
    const cleanEdges = [makeEdge('e1', 'n1', 'n2')];
    assert.equal(hasOverlappingNodes(cleanNodes), false);
    const untouched = ensureNonOverlappingLayout(cleanNodes, cleanEdges);
    assert.equal(untouched.relaidOut, false);
    assert.strictEqual(untouched.nodes, cleanNodes);

    // Vertically overlapping 9:16 video + audio (classic template overlap)
    const verticalOverlap = [
      {
        ...makeNode('clip', 'video', { x: 1080, y: 80 }),
        data: { label: 'clip', nodeType: 'video' as const, status: 'idle' as const, aspectRatio: '9:16' as const },
      },
      makeNode('tts', 'audio', { x: 1080, y: 310 }),
    ];
    assert.equal(hasOverlappingNodes(verticalOverlap), true);
    const fixedVertical = ensureNonOverlappingLayout(verticalOverlap, []);
    assert.equal(fixedVertical.relaidOut, true);
    assert.equal(hasOverlappingNodes(fixedVertical.nodes), false);

    // Clean under default widths, but overlapping when real rendered DOM cards are wider
    const wideMeasured = {
      n1: { width: 520, height: 248 },
      n2: { width: 520, height: 280 },
    };
    assert.equal(hasOverlappingNodes(cleanNodes, wideMeasured), true);
    const fixedWide = ensureNonOverlappingLayout(cleanNodes, cleanEdges, wideMeasured);
    assert.equal(fixedWide.relaidOut, true);
    assert.equal(hasOverlappingNodes(fixedWide.nodes, wideMeasured), false);
  });

  it('offsets consecutive manually added nodes so they never stack on top of each other', () => {
    const center = { x: 240, y: 120 };
    const firstPos = computeNonOverlappingPosition([], center, 'image', {}, '9:16');
    assert.deepEqual(firstPos, center);

    const firstNode: CanvasNode = {
      ...makeNode('img-1', 'image', firstPos),
      data: { label: 'Image 1', nodeType: 'image', status: 'idle', aspectRatio: '9:16' },
    };

    // Simulate consecutive click near the same viewport center (38x66px drift)
    const secondPos = computeNonOverlappingPosition(
      [firstNode],
      { x: center.x + 38, y: center.y + 66 },
      'video',
      {},
      '9:16',
    );
    const firstDim = getDefaultNodeDimensions('image', '9:16');
    assert.ok(
      secondPos.x >= firstPos.x + firstDim.width + 64,
      `Expected second node x (${secondPos.x}) to clear first node right edge (${firstPos.x + firstDim.width})`,
    );

    const secondNode: CanvasNode = {
      ...makeNode('vid-1', 'video', secondPos),
      data: { label: 'Video 1', nodeType: 'video', status: 'idle', aspectRatio: '9:16' },
    };
    const thirdPos = computeNonOverlappingPosition([firstNode, secondNode], secondPos, 'audio');
    const thirdNode = makeNode('aud-1', 'audio', thirdPos);

    assert.equal(hasOverlappingNodes([firstNode, secondNode, thirdNode]), false);
  });

  it('reserves >= 480px width for director nodes and prevents overlap with downstream script nodes', () => {
    const directorDim = getDefaultNodeDimensions('director');
    assert.ok(directorDim.width >= 480, `Expected director default width >= 480, got ${directorDim.width}`);

    // Simulate Agent placing script only 380px to the right of director
    const cramped = [
      makeNode('dir-1', 'director', { x: 100, y: 100 }),
      makeNode('scr-1', 'script', { x: 480, y: 100 }),
    ];
    const edges = [makeEdge('e-dir-scr', 'dir-1', 'scr-1')];
    assert.equal(hasOverlappingNodes(cramped), true);

    const { nodes: laidOut, relaidOut } = ensureNonOverlappingLayout(cramped, edges);
    assert.equal(relaidOut, true);
    const dir = laidOut.find((n) => n.id === 'dir-1')!;
    const scr = laidOut.find((n) => n.id === 'scr-1')!;
    assert.ok(
      scr.position.x - dir.position.x >= directorDim.width + 80,
      `Expected gap >= 80px after director (${directorDim.width}px), got ${scr.position.x - dir.position.x}`,
    );
    assert.equal(hasOverlappingNodes(laidOut), false);
  });

  it('ships built-in and repository workflow templates without overlapping node positions and auto-fixes cramped custom templates on instantiate', async () => {
    const renderedWidthMeasured = (nodes: CanvasNode[]): Record<string, { width?: number; height?: number }> => {
      const measured: Record<string, { width?: number; height?: number }> = {};
      for (const node of nodes) {
        if (node.type === 'text') {
          measured[node.id] = { width: 380, height: 248 };
        } else if (node.type === 'audio') {
          measured[node.id] = { width: 400, height: 320 };
        } else if (node.type === 'director' || node.type === 'script') {
          measured[node.id] = { width: 440, height: 280 };
        } else if (node.type === 'editor' && node.data.aspectRatio === '9:16') {
          measured[node.id] = { width: 400, height: 555 };
        }
      }
      return measured;
    };

    for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
      assert.equal(
        hasOverlappingNodes(tpl.nodes),
        false,
        `Built-in template ${tpl.id} has overlapping default node positions`,
      );
      assert.equal(
        hasOverlappingNodes(tpl.nodes, renderedWidthMeasured(tpl.nodes)),
        false,
        `Built-in template ${tpl.id} overlaps at rendered node dimensions`,
      );
    }

    const repoWorkflowsDir = path.resolve(process.cwd(), 'templates', 'workflows');
    const dirs = await readdir(repoWorkflowsDir, { withFileTypes: true });
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const raw = await readFile(path.join(repoWorkflowsDir, entry.name, 'template.json'), 'utf8');
      const tpl = JSON.parse(raw) as WorkflowTemplate;
      assert.equal(
        hasOverlappingNodes(tpl.nodes),
        false,
        `Repository template ${tpl.id} has overlapping default node positions`,
      );
      assert.equal(
        hasOverlappingNodes(tpl.nodes, renderedWidthMeasured(tpl.nodes)),
        false,
        `Repository template ${tpl.id} overlaps at rendered node dimensions`,
      );
    }

    // Instantiating a cramped/overlapping custom template automatically resolves overlaps
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-tpl-overlap-'));
    try {
      const projectStore = new ProjectStore(path.join(root, 'projects'));
      const templateStore = new TemplateStore(path.join(root, 'templates.json'));
      const saved = await templateStore.saveTemplate({
        name: 'Cramped Template',
        aspectRatio: '9:16',
        nodes: [
          makeNode('a', 'text', { x: 80, y: 100 }),
          makeNode('b', 'director', { x: 160, y: 120 }),
          {
            ...makeNode('c', 'video', { x: 240, y: 80 }),
            data: { label: 'c', nodeType: 'video', status: 'idle', aspectRatio: '9:16' },
          },
          makeNode('d', 'audio', { x: 240, y: 200 }),
        ],
        edges: [
          makeEdge('e1', 'a', 'b'),
          makeEdge('e2', 'b', 'c'),
          makeEdge('e3', 'b', 'd'),
        ],
      });
      const { canvas } = await templateStore.instantiateProject(projectStore, saved.id);
      assert.equal(hasOverlappingNodes(canvas.nodes), false);
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('WorkflowExecutor handle routing & stale propagation', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('routes first_frame and last_frame by targetHandle regardless of node Y order and propagates stale on rerun & take switch', async () => {
    const root = await makeTempDir('opentv-exec-ports-');
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({
      name: 'Port Handle & Stale Test',
      kind: 'video',
      aspectRatio: '16:9',
    });

    const videoCalls: Array<{
      firstFramePath?: string;
      lastFramePath?: string;
      referenceImagePaths?: string[];
    }> = [];
    let imageCounter = 0;

    const mockProvider: ProviderGatewayLike = {
      async generateText(input) {
        return { text: `text:${input.prompt}`, model: input.model ?? 'mock-text', costUsd: 0.001 };
      },
      async generateImage(input) {
        imageCounter += 1;
        return {
          outputs: [
            {
              buffer: makeValidPng(imageCounter, 10, 20),
              filename: `gen-${imageCounter}.png`,
              mimeType: 'image/png',
            },
          ],
          model: input.model ?? 'mock-img',
          costUsd: 0.01,
        };
      },
      async generateVideo(input) {
        videoCalls.push({
          firstFramePath: input.firstFramePath,
          lastFramePath: input.lastFramePath,
          referenceImagePaths: input.referenceImagePaths,
        });
        return {
          outputs: [
            {
              buffer: VALID_MP4_BUFFER,
              filename: 'clip.mp4',
              mimeType: 'video/mp4',
            },
          ],
          model: input.model ?? 'mock-vid',
          costUsd: 0.05,
        };
      },
      async generateAudio(input) {
        return {
          outputs: [
            {
              buffer: VALID_MP3_BUFFER,
              filename: 'voice.mp3',
              mimeType: 'audio/mpeg',
            },
          ],
          model: input.model ?? 'mock-aud',
          costUsd: 0.005,
        };
      },
    };

    const executor = new WorkflowExecutor(store, mockProvider);

    // imgTop has SMALLER y (50), wired to last_frame; imgBottom has LARGER y (600), wired to first_frame
    const { node: imgTop } = await store.addNode(project.id, canvas.id, {
      id: 'img-top',
      type: 'image',
      position: { x: 100, y: 50 },
      data: { label: '尾帧图', prompt: 'ending frame' },
    });
    const { node: imgBottom } = await store.addNode(project.id, canvas.id, {
      id: 'img-bottom',
      type: 'image',
      position: { x: 100, y: 600 },
      data: { label: '首帧图', prompt: 'starting frame' },
    });
    const { node: imgRef } = await store.addNode(project.id, canvas.id, {
      id: 'img-ref',
      type: 'image',
      position: { x: 100, y: 300 },
      data: { label: '参考图', prompt: 'character reference' },
    });
    const { node: vidNode } = await store.addNode(project.id, canvas.id, {
      id: 'vid-flf',
      type: 'video',
      position: { x: 520, y: 240 },
      data: { label: '首尾帧视频', mode: 'first-last-frame', prompt: 'smooth transition' },
    });
    const { node: vidIdle } = await store.addNode(project.id, canvas.id, {
      id: 'vid-idle',
      type: 'video',
      position: { x: 520, y: 560 },
      data: { label: '未运行视频', mode: 'image-to-video', prompt: 'idle downstream' },
    });

    await store.connectNodes(project.id, canvas.id, {
      source: imgTop.id,
      target: vidNode.id,
      sourceHandle: 'out_image',
      targetHandle: 'last_frame',
    });
    await store.connectNodes(project.id, canvas.id, {
      source: imgBottom.id,
      target: vidNode.id,
      sourceHandle: 'out_image',
      targetHandle: 'first_frame',
    });
    await store.connectNodes(project.id, canvas.id, {
      source: imgRef.id,
      target: vidNode.id,
      sourceHandle: 'out_image',
      targetHandle: 'ref_image',
    });
    await store.connectNodes(project.id, canvas.id, {
      source: imgBottom.id,
      target: vidIdle.id,
      sourceHandle: 'out_image',
      targetHandle: 'first_frame',
    });

    const topRes = await executor.runNode(project.id, canvas.id, imgTop.id);
    const bottomRes = await executor.runNode(project.id, canvas.id, imgBottom.id);
    const refRes = await executor.runNode(project.id, canvas.id, imgRef.id);

    const expectedLastPath = await store.resolveAssetAbsolutePath(
      project.id,
      topRes.node.data.outputAssets![0].relativePath,
    );
    const expectedFirstPath = await store.resolveAssetAbsolutePath(
      project.id,
      bottomRes.node.data.outputAssets![0].relativePath,
    );
    const expectedRefPath = await store.resolveAssetAbsolutePath(
      project.id,
      refRes.node.data.outputAssets![0].relativePath,
    );

    const vidRes = await executor.runNode(project.id, canvas.id, vidNode.id);
    assert.equal(vidRes.node.data.status, 'completed');
    assert.equal(vidRes.node.data.stale, false);
    assert.equal(videoCalls.length, 1);
    assert.equal(videoCalls[0].firstFramePath, expectedFirstPath);
    assert.equal(videoCalls[0].lastFramePath, expectedLastPath);
    assert.ok(videoCalls[0].referenceImagePaths?.includes(expectedRefPath));

    // Re-running upstream imgBottom marks completed downstream vidNode stale, NOT idle vidIdle
    const rerunBottom = await executor.runNode(project.id, canvas.id, imgBottom.id);
    assert.equal(rerunBottom.node.data.stale, false);
    assert.equal(rerunBottom.node.data.takeHistory?.length, 2);
    const images = rerunBottom.node.data.takeHistory!;
    assert.ok(images[0].outputDigest);
    assert.notEqual(images[0].outputDigest, images[1].outputDigest);

    const afterRerunCanvas = await store.getCanvas(project.id, canvas.id);
    const vidAfterRerun = afterRerunCanvas.nodes.find((n) => n.id === vidNode.id)!;
    const idleAfterRerun = afterRerunCanvas.nodes.find((n) => n.id === vidIdle.id)!;
    assert.equal(vidAfterRerun.data.stale, true);
    assert.ok(vidAfterRerun.data.staleReason);
    assert.ok(vidAfterRerun.data.staleSince);
    assert.notEqual(idleAfterRerun.data.stale, true);

    // Re-running vidNode clears its own stale state
    const vidRefresh = await executor.runNode(project.id, canvas.id, vidNode.id);
    assert.equal(vidRefresh.node.data.stale, false);
    const clips = vidRefresh.node.data.takeHistory!;
    assert.ok(clips[0].outputDigest);
    assert.equal(clips[0].outputDigest, clips[1].outputDigest, 'identical bytes across different takes');
    assert.equal(vidRefresh.node.data.staleReason, undefined);
    assert.equal(vidRefresh.node.data.staleSince, undefined);

    // Switching take on upstream imgBottom marks completed downstream vidNode stale again
    const takeSwitch = await executor.selectNodeTake(project.id, canvas.id, imgBottom.id, 0);
    assert.equal(takeSwitch.node.data.activeTakeIndex, 0);
    const vidAfterTakeSwitch = takeSwitch.canvas.nodes.find((n) => n.id === vidNode.id)!;
    const idleAfterTakeSwitch = takeSwitch.canvas.nodes.find((n) => n.id === vidIdle.id)!;
    assert.equal(vidAfterTakeSwitch.data.stale, true);
    assert.ok(vidAfterTakeSwitch.data.staleReason?.includes('v1'));
    assert.notEqual(idleAfterTakeSwitch.data.stale, true);

    // Verify persisted on disk
    const persisted = await store.getCanvas(project.id, canvas.id);
    assert.equal(persisted.nodes.find((n) => n.id === vidNode.id)?.data.stale, true);
  });

  it('preserves legacy positional fallback when targetHandle is absent or "in"', async () => {
    const root = await makeTempDir('opentv-exec-legacy-');
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({
      name: 'Legacy Fallback Test',
      kind: 'video',
      aspectRatio: '16:9',
    });

    const videoCalls: Array<{ firstFramePath?: string; lastFramePath?: string }> = [];
    let counter = 0;

    const mockProvider: ProviderGatewayLike = {
      async generateText(input) {
        return { text: input.prompt, model: 'mock-text' };
      },
      async generateImage() {
        counter += 1;
        return {
          outputs: [{ buffer: makeValidPng(counter, 40, 50), filename: `legacy-${counter}.png`, mimeType: 'image/png' }],
          model: 'mock-img',
        };
      },
      async generateVideo(input) {
        videoCalls.push({ firstFramePath: input.firstFramePath, lastFramePath: input.lastFramePath });
        return {
          outputs: [{ buffer: VALID_MP4_BUFFER, filename: 'legacy.mp4', mimeType: 'video/mp4' }],
          model: 'mock-vid',
        };
      },
      async generateAudio() {
        return { outputs: [], model: 'mock-aud' };
      },
    };

    const executor = new WorkflowExecutor(store, mockProvider);
    const { node: imgA } = await store.addNode(project.id, canvas.id, {
      id: 'legacy-a',
      type: 'image',
      position: { x: 100, y: 100 },
      data: { label: 'A', prompt: 'legacy start frame' },
    });
    const { node: imgB } = await store.addNode(project.id, canvas.id, {
      id: 'legacy-b',
      type: 'image',
      position: { x: 100, y: 400 },
      data: { label: 'B', prompt: 'legacy end frame' },
    });
    const { node: vid } = await store.addNode(project.id, canvas.id, {
      id: 'legacy-vid',
      type: 'video',
      position: { x: 480, y: 200 },
      data: { label: 'V', mode: 'first-last-frame' },
    });

    await store.connectNodes(project.id, canvas.id, { source: imgA.id, target: vid.id });
    await store.connectNodes(project.id, canvas.id, {
      source: imgB.id,
      target: vid.id,
      sourceHandle: 'out',
      targetHandle: 'in',
    });

    const resA = await executor.runNode(project.id, canvas.id, imgA.id);
    const resB = await executor.runNode(project.id, canvas.id, imgB.id);
    await executor.runNode(project.id, canvas.id, vid.id);

    const pathA = await store.resolveAssetAbsolutePath(project.id, resA.node.data.outputAssets![0].relativePath);
    const pathB = await store.resolveAssetAbsolutePath(project.id, resB.node.data.outputAssets![0].relativePath);
    assert.equal(videoCalls.length, 1);
    assert.equal(videoCalls[0].firstFramePath, pathA);
    assert.equal(videoCalls[0].lastFramePath, pathB);
  });

  it('picks distinct legacy lastFrame when lower image has role "first_frame" and upper has role "reference"', async () => {
    const root = await makeTempDir('opentv-exec-legacy-role-');
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({
      name: 'Legacy Role Order Test',
      kind: 'video',
      aspectRatio: '16:9',
    });

    const videoCalls: Array<{ firstFramePath?: string; lastFramePath?: string }> = [];
    let counter = 0;
    const mockProvider: ProviderGatewayLike = {
      async generateText(input) {
        return { text: input.prompt, model: 'mock-text' };
      },
      async generateImage() {
        counter += 1;
        return {
          outputs: [{ buffer: makeValidPng(counter, 60, 70), filename: `role-${counter}.png`, mimeType: 'image/png' }],
          model: 'mock-img',
        };
      },
      async generateVideo(input) {
        videoCalls.push({ firstFramePath: input.firstFramePath, lastFramePath: input.lastFramePath });
        return {
          outputs: [{ buffer: VALID_MP4_BUFFER, filename: 'role.mp4', mimeType: 'video/mp4' }],
          model: 'mock-vid',
        };
      },
      async generateAudio() {
        return { outputs: [], model: 'mock-aud' };
      },
    };

    const executor = new WorkflowExecutor(store, mockProvider);
    const { node: imgUpper } = await store.addNode(project.id, canvas.id, {
      id: 'role-upper',
      type: 'image',
      position: { x: 100, y: 80 },
      data: { label: 'Upper Ref', prompt: 'upper reference frame' },
    });
    const { node: imgLower } = await store.addNode(project.id, canvas.id, {
      id: 'role-lower',
      type: 'image',
      position: { x: 100, y: 420 },
      data: { label: 'Lower First', prompt: 'lower first frame' },
    });
    const { node: vid } = await store.addNode(project.id, canvas.id, {
      id: 'role-vid',
      type: 'video',
      position: { x: 480, y: 200 },
      data: { label: 'V', mode: 'first-last-frame' },
    });

    await store.connectNodes(project.id, canvas.id, { source: imgUpper.id, target: vid.id });
    await store.connectNodes(project.id, canvas.id, { source: imgLower.id, target: vid.id });

    const resUpper = await executor.runNode(project.id, canvas.id, imgUpper.id);
    const resLower = await executor.runNode(project.id, canvas.id, imgLower.id);

    await store.updateNode(project.id, canvas.id, imgUpper.id, {
      data: {
        outputAssets: resUpper.node.data.outputAssets!.map((a) => ({ ...a, role: 'reference' })),
      },
    });
    await store.updateNode(project.id, canvas.id, imgLower.id, {
      data: {
        outputAssets: resLower.node.data.outputAssets!.map((a) => ({ ...a, role: 'first_frame' })),
      },
    });

    await executor.runNode(project.id, canvas.id, vid.id);

    const upperPath = await store.resolveAssetAbsolutePath(project.id, resUpper.node.data.outputAssets![0].relativePath);
    const lowerPath = await store.resolveAssetAbsolutePath(project.id, resLower.node.data.outputAssets![0].relativePath);
    assert.equal(videoCalls.length, 1);
    assert.equal(videoCalls[0].firstFramePath, lowerPath);
    assert.equal(videoCalls[0].lastFramePath, upperPath);
  });
});

describe('shared/prompt-mentions', () => {
  it('counts Unicode code points and visible mention labels', () => {
    assert.equal(computeVisiblePromptLength('🎬雨@[0123456789abcdef.png]', [], false), 2 + 'Reference Image'.length);
  });

  it('resolves hash asset filenames into LibTV-style numbered thumbnail chips and computes visible length', () => {
    const imageName = '14c4eb66d754e9ee70c306e56ef3ff8.jpg';
    const refs: PromptMentionRef[] = [
      {
        token: imageName,
        aliases: ['图片 1', 'Image 1', `assets/${imageName}`],
        displayLabel: formatSlotLabel('image', 1, true),
        fullTitle: `图片 1 · ${imageName}`,
        kind: 'image',
        thumbUrl: '/api/projects/p1/assets/14c4eb66.jpg',
        slotIndex: 1,
      },
      {
        token: '剧本分镜',
        displayLabel: '剧本分镜',
        fullTitle: '剧本分镜',
        kind: 'script',
      },
    ];

    const prompt = `让 @[${imageName}] 沿着 @[剧本分镜] 走进 @[99887766554433221100aabbccddeeff.png] 场景`;
    const segs = parsePromptMentions(prompt, refs, true);

    assert.equal(segs.length, 7);
    assert.equal(segs[0].type, 'text');
    assert.equal(segs[1].type, 'mention');
    if (segs[1].type === 'mention') {
      assert.equal(segs[1].displayLabel, '图片 1');
      assert.equal(segs[1].thumbUrl, '/api/projects/p1/assets/14c4eb66.jpg');
      assert.equal(segs[1].slotIndex, 1);
    }
    assert.equal(segs[3].type, 'mention');
    if (segs[3].type === 'mention') {
      assert.equal(segs[3].displayLabel, '剧本分镜');
      assert.equal(segs[3].kind, 'script');
    }
    // Unresolved long hash image falls back to clean label instead of raw 32-char hash
    assert.equal(segs[5].type, 'mention');
    if (segs[5].type === 'mention') {
      assert.equal(segs[5].displayLabel, '参考图');
      assert.equal(segs[5].kind, 'image');
      assert.equal(segs[5].fullTitle, '99887766554433221100aabbccddeeff.png');
    }

    // Visible length counts short chip labels ("图片 1" + "剧本分镜" + "参考图"), not raw hashes
    assert.equal(
      computeVisiblePromptLength(prompt, refs, true),
      '让 '.length + '图片 1'.length + ' 沿着 '.length + '剧本分镜'.length + ' 走进 '.length + '参考图'.length + ' 场景'.length,
    );
  });
});

describe('canvas handle & semantic edge anchoring', () => {
  it('positions handles outside node cards with hover bridge and routes SemanticEdge from card border through handle centers', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const [workspaceCss, enhancementsCss, edgeSource, frameSource] = await Promise.all([
      readFile(path.join(repoRoot, 'web/src/components/canvas/workspace-panels.css'), 'utf8'),
      readFile(path.join(repoRoot, 'web/src/components/canvas/canvas-enhancements.css'), 'utf8'),
      readFile(path.join(repoRoot, 'web/src/components/canvas/edges/SemanticEdge.tsx'), 'utf8'),
      readFile(path.join(repoRoot, 'web/src/components/canvas/nodes/NodeFrame.tsx'), 'utf8'),
    ]);

    assert.match(
      workspaceCss,
      /\.otv-handle-left\.react-flow__handle\s*\{[^}]*left:\s*-13px;[^}]*transform:\s*translate\(-50%,\s*-50%\);/s,
    );
    assert.match(
      workspaceCss,
      /\.otv-handle-right\.react-flow__handle\s*\{[^}]*right:\s*-13px;[^}]*transform:\s*translate\(50%,\s*-50%\);/s,
    );
    assert.match(workspaceCss, /\.otv-handle-left\.react-flow__handle::before/);
    assert.match(workspaceCss, /\.otv-handle-right\.react-flow__handle::before/);

    assert.match(
      enhancementsCss,
      /\.otv-node\s+\.otv-handle-port\.react-flow__handle\s*\{[^}]*z-index:\s*\d+;/s,
    );
    assert.doesNotMatch(enhancementsCss, /\.otv-handle-connected/);

    assert.doesNotMatch(frameSource, /otv-handle-connected/);
    assert.match(frameSource, /updateNodeInternals\(id\)/);

    assert.match(edgeSource, /export function anchorToHandleCenter/);
    assert.match(edgeSource, /export function computeEdgeAnchors/);
    assert.match(edgeSource, /export function buildStemmedBezierPath/);
    assert.match(edgeSource, /cardSource/);
    assert.match(edgeSource, /bezierSource/);
    assert.match(edgeSource, /bezierTarget/);
    assert.match(edgeSource, /cardTarget/);
  });
});
