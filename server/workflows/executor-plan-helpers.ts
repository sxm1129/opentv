import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getDefaultNodeDimensions } from '../../shared/canvas-graph.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { normalizeAudioMode, normalizeImageMode } from '../../shared/node-validation.ts';
import type {
  CanvasDocument,
  CanvasEdge,
  CanvasNode,
  NodeStatus,
  ProjectMetadata,
  ScriptShot,
  WorkflowJob,
} from '../../shared/types.ts';
import type { MediaInputCheckItem } from '../media/validate-media.ts';
import type { NodeModelBindingResult } from '../providers/store.ts';
import { settledIdleStatus } from './dag-helpers.ts';
import type { CollectedUpstreamInputs, NodeModelValidationContext } from './executor-media-helpers.ts';

export function buildModelValidationContext(
  node: CanvasNode,
  upstream: CollectedUpstreamInputs,
  project: ProjectMetadata,
  videoMode?: string,
  firstFramePath?: string,
  lastFramePath?: string,
): NodeModelValidationContext {
  if (node.type === 'image') {
    const imageMode = normalizeImageMode(node.data.mode, node.data.model);
    // Optional lock images must not force an edit model or mask a missing direct input.
    const direct = new Set(upstream.directImagePaths);
    const imagePaths = imageMode === 'upscale' ? upstream.directImagePaths : [...direct];
    const consistencyImagePaths = imageMode === 'upscale'
      ? []
      : upstream.referenceImagePaths.filter((refPath) => !direct.has(refPath));
    return {
      mode: node.data.mode || imageMode,
      hasReferenceImages: imagePaths.length > 0,
      imagePaths,
      consistencyImagePaths,
      missingImageInput: upstream.missingImageInput,
      aspectRatio: node.data.aspectRatio ?? project.aspectRatio ?? '9:16',
    };
  }
  if (node.type === 'video') {
    const isTextToVideo = videoMode === 'text-to-video';
    const isLipsync = videoMode === 'lipsync';
    const isUpscale = videoMode === 'upscale';
    const isExtend = videoMode === 'video-extend';
    const usesVideoInput =
      isLipsync || isUpscale || isExtend || videoMode === 'video-to-video';
    return {
      mode: isExtend && canonicalizeVideoMode(node.data.mode) !== 'video-extend' ? 'video-to-video' : videoMode,
      hasFirstFrame: Boolean(firstFramePath),
      hasLastFrame: Boolean(lastFramePath),
      hasReferenceImages:
        !(isTextToVideo || isLipsync || isUpscale || isExtend) &&
        upstream.referenceImagePaths.length > 0,
      hasVideoInput: usesVideoInput && upstream.videoClipPaths.length > 0,
      hasAudioInput: isLipsync && upstream.audioTracks.length > 0,
    };
  }
  if (node.type === 'audio') {
    const audioMode = normalizeAudioMode(
      node.data.mode,
      node.data.audioTrackKind,
      node.data.model,
    );
    return {
      mode: node.data.mode || audioMode,
      audioTrackKind: node.data.audioTrackKind,
    };
  }
  return { mode: node.data.mode };
}

export function collectConsumedMediaItemsForValidation(
  node: CanvasNode,
  upstream: CollectedUpstreamInputs,
  videoMode?: string,
  firstFramePath?: string,
  lastFramePath?: string,
): MediaInputCheckItem[] {
  const items: MediaInputCheckItem[] = [];
  const push = (kind: MediaInputCheckItem['kind'], filePath?: string) => {
    if (!filePath || filePath.startsWith('__planned_') || /^(?:https?:|data:)/i.test(filePath)) {
      return;
    }
    const meta = upstream.pathMeta.get(filePath);
    items.push({
      absPath: filePath,
      kind,
      label: meta?.label || path.basename(filePath),
      relativePath: meta?.relativePath || path.basename(filePath),
    });
  };

  if (node.type === 'image') {
    const imageMode = normalizeImageMode(node.data.mode, node.data.model);
    const imagePaths = imageMode === 'upscale' ? upstream.directImagePaths : upstream.referenceImagePaths;
    for (const p of imagePaths) push('image', p);
    items.push(...upstream.missingDirectImages);
    if (imageMode !== 'upscale') {
      items.push(...upstream.missingConsistencyImages);
    }
    return items;
  }

  if (node.type === 'video') {
    if (videoMode === 'text-to-video') return items;
    const isLipsync = videoMode === 'lipsync';
    const isUpscale = videoMode === 'upscale';
    const isExtend = videoMode === 'video-extend';
    const usesVideoInput = isLipsync || isUpscale || isExtend || videoMode === 'video-to-video';
    if (usesVideoInput) {
      if (!(isUpscale && upstream.videoClipPaths[0]?.schemeCEligible)) {
        push('video', upstream.videoClipPaths[0]?.path);
      }
      items.push(...upstream.missingVideos);
    }
    if (isLipsync) {
      push('audio', upstream.audioTracks[0]?.path);
      items.push(...upstream.missingAudios);
      return items;
    }
    if (isUpscale || isExtend) {
      return items;
    }
    push('image', firstFramePath);
    push('image', lastFramePath);
    for (const p of upstream.referenceImagePaths) push('image', p);
    items.push(...upstream.missingDirectImages, ...upstream.missingConsistencyImages);
    return items;
  }

  if (node.type === 'editor') {
    for (const clip of upstream.videoClipPaths) push('video', clip.path);
    for (const imgPath of upstream.directImagePaths) push('image', imgPath);
    items.push(...upstream.missingVideos, ...upstream.missingDirectImages);
    for (const track of upstream.audioTracks) push('audio', track.path);
    items.push(...upstream.missingAudios);
    return items;
  }

  return items;
}

export function mergeClientCanvasNodesWithActive(
  existing: CanvasDocument,
  incomingNodes: CanvasNode[],
  isNodeRunning: (projectId: string, canvasId: string, nodeId: string) => boolean,
): CanvasNode[] {
  const existingById = new Map(existing.nodes.map((n) => [n.id, n]));
  return incomingNodes.map((incoming) => {
    const prev = existingById.get(incoming.id);
    if (!prev) return incoming;
    const incomingClaimsActive =
      incoming.data.status === 'running' || incoming.data.status === 'queued';
    if (incomingClaimsActive && !isNodeRunning(existing.projectId, existing.id, incoming.id)) {
      const recoveredStatus: NodeStatus =
        prev.data.status === 'running' || prev.data.status === 'queued'
          ? 'idle'
          : prev.data.status;
      return {
        ...incoming,
        data: {
          ...incoming.data,
          status: recoveredStatus,
          errorMessage: prev.data.errorMessage,
          errorCode: prev.data.errorCode,
          lastJobId: prev.data.lastJobId,
          ...(prev.data.outputAssets !== undefined ? { outputAssets: prev.data.outputAssets } : {}),
          ...(prev.data.outputText !== undefined ? { outputText: prev.data.outputText } : {}),
          ...(prev.data.takeHistory !== undefined ? { takeHistory: prev.data.takeHistory } : {}),
          ...(prev.data.activeTakeIndex !== undefined ? { activeTakeIndex: prev.data.activeTakeIndex } : {}),
          ...(prev.data.lastCostUsd !== undefined ? { lastCostUsd: prev.data.lastCostUsd } : {}),
          ...(prev.data.lastDurationMs !== undefined ? { lastDurationMs: prev.data.lastDurationMs } : {}),
        },
      };
    }
    return incoming;
  });
}

export function reconcileStuckCanvasNodes(
  latest: CanvasDocument,
  stuckSet: ReadonlySet<string>,
  isNodeRunning: (projectId: string, canvasId: string, nodeId: string) => boolean,
  getJob: (jobId: string) => WorkflowJob | undefined,
): { nodes: CanvasNode[]; repairedIds: string[] } {
  const repairedIds: string[] = [];
  const nodes = latest.nodes.map((n) => {
    if (
      !stuckSet.has(n.id) ||
      (n.data.status !== 'running' && n.data.status !== 'queued') ||
      isNodeRunning(latest.projectId, latest.id, n.id)
    ) {
      return n;
    }
    repairedIds.push(n.id);
    const lastJob = n.data.lastJobId ? getJob(n.data.lastJobId) : undefined;
    if (lastJob?.status === 'error') {
      return {
        ...n,
        data: {
          ...n.data,
          status: 'error' as NodeStatus,
          errorMessage: lastJob.error || lastJob.message || n.data.errorMessage,
        },
      };
    }
    if (lastJob?.status === 'completed') {
      return {
        ...n,
        data: {
          ...n.data,
          status: 'completed' as NodeStatus,
          errorMessage: undefined,
        },
      };
    }
    return {
      ...n,
      data: {
        ...n.data,
        status: settledIdleStatus(n),
        errorMessage: undefined,
      },
    };
  });
  return { nodes, repairedIds };
}

export interface DirectorShotBindings {
  imgBinding?: NodeModelBindingResult;
  audBinding?: NodeModelBindingResult;
  shotVidBindings: Array<NodeModelBindingResult | undefined>;
}

export interface DirectorShotLabels {
  imageLabel: (shot: ScriptShot) => string;
  videoLabel: (shot: ScriptShot) => string;
  audioLabel: (shot: ScriptShot) => string;
  editorLabel: string;
}

export function planDirectorShotGraph(
  canvas: CanvasDocument,
  directorNode: CanvasNode,
  shots: ScriptShot[],
  upstreamRefImageNodeIds: string[],
  bindings: DirectorShotBindings,
  labels: DirectorShotLabels,
): { newNodes: CanvasNode[]; newEdges: CanvasEdge[] } {
  const { imgBinding, audBinding, shotVidBindings } = bindings;
  const newNodes: CanvasNode[] = [];
  const newEdges: CanvasEdge[] = [];

  const editorId = `editor-${directorNode.id.slice(-6)}-${randomUUID().slice(0, 4)}`;
  const videoNodeIds: string[] = [];
  const audioNodeIds: string[] = [];

  const aspectRatio = directorNode.data.aspectRatio ?? '9:16';

  // Reserve preview space using the ratios actually selected by the model bindings.
  const gap = 96;
  const image = getDefaultNodeDimensions('image', imgBinding?.reconciledParams?.aspectRatio ?? aspectRatio);
  const videos = shotVidBindings.map((binding) =>
    getDefaultNodeDimensions('video', binding?.reconciledParams?.aspectRatio ?? aspectRatio),
  );
  const audio = getDefaultNodeDimensions('audio');
  const editor = getDefaultNodeDimensions('editor', aspectRatio);
  const hasDialogue = shots.some((shot) => shot.dialogue?.trim());
  const rowHeight = Math.max(image.height, editor.height, audio.height, ...videos.map((v) => v.height));
  const rowStep = rowHeight + gap;
  const directorWidth = getDefaultNodeDimensions('director').width;
  const baseX = directorNode.position.x + Math.max(directorWidth, directorNode.width ?? 0) + gap;
  const videoX = baseX + image.width + gap;
  const audioX = videoX + Math.max(...videos.map((v) => v.width)) + gap;
  const editorX = hasDialogue ? audioX + audio.width + gap : audioX;

  // Slide the whole branch into the first clear vertical span, preserving existing positions.
  const emptyEditorWidth = 400; // Template picker in EditorNode.
  const right = editorX + Math.max(editor.width, emptyEditorWidth);
  const branchHeight = (shots.length - 1) * rowStep + rowHeight;
  let baseY = directorNode.position.y;
  for (const node of [...canvas.nodes].sort((a, b) => a.position.y - b.position.y)) {
    if (node.position.y >= baseY + branchHeight + gap) break;
    const size = getDefaultNodeDimensions(node.type, node.data.aspectRatio);
    const width = Math.max(size.width, node.width ?? 0, node.type === 'editor' ? emptyEditorWidth : 0);
    if (node.position.x >= right + gap || node.position.x + width + gap <= baseX) continue;
    baseY = Math.max(baseY, node.position.y + Math.max(size.height, node.height ?? 0) + gap);
  }

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const vidBinding = shotVidBindings[i];
    const y = baseY + i * rowStep;
    const imgId = `shot-img-${i + 1}-${randomUUID().slice(0, 4)}`;
    const vidId = `shot-vid-${i + 1}-${randomUUID().slice(0, 4)}`;

    shot.imageNodeId = imgId;
    shot.videoNodeId = vidId;

    newNodes.push({
      id: imgId,
      type: 'image',
      position: { x: baseX, y },
      data: {
        label: labels.imageLabel(shot),
        nodeType: 'image',
        status: 'idle',
        prompt: shot.visualPrompt,
        mode: 'text-to-image',
        ...(imgBinding?.model ? { model: imgBinding.model } : {}),
        ...(imgBinding?.providerId ? { providerId: imgBinding.providerId } : {}),
        aspectRatio,
        ...imgBinding?.reconciledParams,
      },
    });

    newEdges.push({
      id: `edge-${directorNode.id}-${imgId}`,
      source: directorNode.id,
      target: imgId,
    });

    for (const refNodeId of upstreamRefImageNodeIds) {
      newEdges.push({
        id: `edge-${refNodeId}-${imgId}-ref`,
        source: refNodeId,
        target: imgId,
        sourceHandle: 'out_image',
        targetHandle: 'ref_image',
      });
    }

    newNodes.push({
      id: vidId,
      type: 'video',
      position: { x: videoX, y },
      data: {
        label: labels.videoLabel(shot),
        nodeType: 'video',
        status: 'idle',
        prompt: shot.motionPrompt || shot.visualPrompt,
        mode: 'image-to-video',
        ...(vidBinding?.model ? { model: vidBinding.model } : {}),
        ...(vidBinding?.providerId ? { providerId: vidBinding.providerId } : {}),
        durationSec: shot.durationSec || 5,
        aspectRatio,
        ...vidBinding?.reconciledParams,
      },
    });

    newEdges.push({
      id: `edge-${imgId}-${vidId}`,
      source: imgId,
      target: vidId,
    });

    videoNodeIds.push(vidId);

    if (shot.dialogue && shot.dialogue.trim()) {
      const audId = `shot-aud-${i + 1}-${randomUUID().slice(0, 4)}`;
      shot.audioNodeId = audId;
      newNodes.push({
        id: audId,
        type: 'audio',
        position: { x: audioX, y },
        data: {
          label: labels.audioLabel(shot),
          nodeType: 'audio',
          status: 'idle',
          dialogueText: shot.dialogue,
          prompt: shot.dialogue,
          ...(audBinding?.model ? { model: audBinding.model } : {}),
          ...(audBinding?.providerId ? { providerId: audBinding.providerId } : {}),
          ...audBinding?.reconciledParams,
          mode: 'text-to-speech',
          audioTrackKind: 'voiceover',
        },
      });
      newEdges.push({
        id: `edge-${directorNode.id}-${audId}`,
        source: directorNode.id,
        target: audId,
      });
      audioNodeIds.push(audId);
    }
  }

  newNodes.push({
    id: editorId,
    type: 'editor',
    position: {
      x: editorX,
      y: baseY + ((shots.length - 1) * rowStep) / 2,
    },
    data: {
      label: labels.editorLabel,
      nodeType: 'editor',
      status: 'idle',
      aspectRatio,
      resolution: '1080p',
    },
  });

  for (const vidId of videoNodeIds) {
    newEdges.push({
      id: `edge-${vidId}-${editorId}`,
      source: vidId,
      target: editorId,
    });
  }
  for (const audId of audioNodeIds) {
    newEdges.push({
      id: `edge-${audId}-${editorId}`,
      source: audId,
      target: editorId,
    });
  }

  return { newNodes, newEdges };
}
