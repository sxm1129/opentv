import { existsSync } from 'node:fs';
import path from 'node:path';
import { getAllSelectedPresetIds, hasDelimitedPresetSnippet } from '../../shared/node-presets.ts';
import {
  connectedImageAssets,
  normalizeAudioMode,
  normalizeImageMode,
  normalizeVideoMode,
  resolveFirstLastFrameEntries,
  upstreamTextParts,
} from '../../shared/node-validation.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type {
  AspectRatio,
  AssetRef,
  CanvasDocument,
  CanvasEdge,
  CanvasNode,
  MaterialPreset,
  ProjectMetadata,
  ScriptShot,
} from '../../shared/types.ts';
import { ffmpegMedia } from '../media/ffmpeg.ts';
import type { MediaInputCheckItem } from '../media/validate-media.ts';
import {
  resolveInputAsset,
  unresolvedInputReason,
  type ProjectAccess,
} from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { resolveEditorShots, type EditorShot } from './dag-helpers.ts';
import { localizeTemplateInputs } from './template-inputs.ts';
import { resolveUpstreamAiapbotVideoOrder } from './video-orders.ts';

export interface NodeModelValidationContext {
  requireProvider?: boolean;
  imagePaths?: string[];
  consistencyImagePaths?: string[];
  missingImageInput?: boolean;
  aspectRatio?: AspectRatio;
  mode?: string;
  audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
  hasFirstFrame?: boolean;
  hasLastFrame?: boolean;
  hasReferenceImages?: boolean;
  hasVideoInput?: boolean;
  hasAudioInput?: boolean;
}

export interface ConsistencyContext {
  promptSnippets: string[];
  refImagePaths: string[];
  pathMeta: Map<string, { label: string; relativePath: string }>;
  missingRef?: boolean;
  missingMediaItems: MediaInputCheckItem[];
}

export interface CollectedUpstreamInputs {
  promptParts: string[];
  shots: EditorShot[];
  directImagePaths: string[];
  missingImageInput: boolean;
  directFirstFramePath?: string;
  directLastFramePath?: string;
  referenceImagePaths: string[];
  videoClipPaths: Array<{
    path: string;
    durationSec?: number;
    nodeId?: string;
    relativePath?: string;
    schemeCEligible?: boolean;
  }>;
  visualClips: Array<{ path: string; durationSec?: number }>;
  audioTracks: Array<{
    path: string;
    role?: 'voiceover' | 'bgm' | 'sfx';
    startSec?: number;
    clipIndex?: number;
    volume?: number;
  }>;
  pathMeta: Map<string, { label: string; relativePath: string }>;
  missingDirectImages: MediaInputCheckItem[];
  missingConsistencyImages: MediaInputCheckItem[];
  missingVideos: MediaInputCheckItem[];
  missingAudios: MediaInputCheckItem[];
  unreadyUpstreamVideoNodes: Array<{
    id: string;
    label: string;
    status: string;
    errorMessage?: string;
  }>;
}

export async function resolvePresetSnippets(
  store: ProjectStore,
  node: CanvasNode,
): Promise<string[]> {
  const ids = getAllSelectedPresetIds(node.data.presets);
  if (ids.length === 0) return [];
  const materials = await store.listMaterials();
  const byId = new Map<string, MaterialPreset>(materials.map((m) => [m.id, m]));
  return ids
    .map((id) => byId.get(id)?.promptSnippet)
    .filter((s): s is string => Boolean(s));
}

export async function composeNodePrompt(
  store: ProjectStore,
  node: CanvasNode,
  upstreamPromptParts: string[],
): Promise<string> {
  // Visual style/palette/composition/camera presets must never pollute audio dialogue/SFX prompts.
  const presetSnippets =
    node.type === 'audio' ? [] : await resolvePresetSnippets(store, node);
  const existingBlocks = [node.data.prompt?.trim(), ...upstreamPromptParts].filter(
    (p): p is string => Boolean(p && p.length > 0),
  );
  const missingPresetSnippets = presetSnippets.filter((snippet, index) => {
    const trimmed = snippet.trim();
    if (!trimmed) return false;
    const protectedSnippets = presetSnippets
      .filter((_, otherIndex) => otherIndex !== index)
      .map((other) => other.trim())
      .filter(Boolean);
    return !existingBlocks.some((block) => hasDelimitedPresetSnippet(block, trimmed, protectedSnippets));
  });
  return [...existingBlocks, ...missingPresetSnippets].join('\n\n');
}

export async function resolveConsistencyContext(
  store: ProjectStore,
  project: ProjectMetadata,
  canvas: CanvasDocument,
  node: CanvasNode,
  plannedUpstreamNodeIds?: ReadonlySet<string>,
  canAccessProject?: ProjectAccess,
): Promise<ConsistencyContext> {
  const lock = canvas.consistencyLock;
  const pathMeta = new Map<string, { label: string; relativePath: string }>();
  if (!lock?.locked || (node.type !== 'image' && node.type !== 'video')) {
    return { promptSnippets: [], refImagePaths: [], pathMeta, missingMediaItems: [] };
  }

  const promptSnippets: string[] = [];
  const refImagePaths: string[] = [];
  const missingMediaItems: MediaInputCheckItem[] = [];
  let missingRef = false;
  const seenPaths = new Set<string>();

  const pushAssetPath = async (relativePath?: string, label?: string, owner = project.id) => {
    if (!relativePath) return;
    const displayLabel = label?.trim() || path.basename(relativePath);
    try {
      const abs = await resolveInputAsset(store, owner, relativePath, canAccessProject);
      if (!existsSync(abs)) {
        missingRef = true;
        missingMediaItems.push({
          absPath: abs,
          kind: 'image',
          label: displayLabel,
          relativePath,
          forcedReason: 'missing',
        });
      }
      if (!seenPaths.has(abs)) {
        seenPaths.add(abs);
        refImagePaths.push(abs);
        pathMeta.set(abs, { label: displayLabel, relativePath });
      }
    } catch (error) {
      missingRef = true;
      missingMediaItems.push({
        absPath: relativePath,
        kind: 'image',
        label: displayLabel,
        relativePath,
        forcedReason: unresolvedInputReason(error),
      });
    }
  };

  const materials = await store.listMaterials();
  const materialById = new Map<string, MaterialPreset>(
    materials.map((m) => [m.id, m]),
  );

  if (lock.stylePrompt?.trim()) {
    promptSnippets.push(lock.stylePrompt.trim());
  }
  if (lock.styleId && materialById.get(lock.styleId)?.promptSnippet) {
    promptSnippets.push(materialById.get(lock.styleId)!.promptSnippet);
  }
  if (lock.paletteId && materialById.get(lock.paletteId)?.promptSnippet) {
    promptSnippets.push(materialById.get(lock.paletteId)!.promptSnippet);
  }

  const entitiesById = new Map(
    (project.entities ?? []).map((e) => [e.id, e]),
  );
  const canvasNodesById = new Map(canvas.nodes.map((n) => [n.id, n]));

  for (const charId of lock.characterIds ?? []) {
    const entity = entitiesById.get(charId);
    if (entity) {
      if (entity.visualPrompt?.trim()) {
        promptSnippets.push(`${entity.name}: ${entity.visualPrompt.trim()}`);
      }
      await pushAssetPath(entity.refAssetPath, entity.name);
      if (entity.refNodeId) {
        const refNode = canvasNodesById.get(entity.refNodeId);
        if (refNode?.type === 'image' && plannedUpstreamNodeIds?.has(refNode.id)) {
          refImagePaths.push(`__planned_image__:${refNode.id}`);
          continue;
        }
        for (const out of refNode?.data.outputAssets ?? []) {
          if (out.kind === 'image') {
            await pushAssetPath(out.relativePath, out.name, out.sourceProjectId);
          }
        }
      }
      continue;
    }

    const mat = materialById.get(charId);
    if (mat?.promptSnippet) {
      promptSnippets.push(mat.promptSnippet);
    }
  }

  return { promptSnippets, refImagePaths, pathMeta, missingRef, missingMediaItems };
}

export async function collectUpstreamInputs(
  store: ProjectStore,
  project: ProjectMetadata,
  canvas: CanvasDocument,
  node: CanvasNode,
  formatMissingAdaptShots: (indices: number[]) => string,
  plannedUpstreamNodeIds?: ReadonlySet<string>,
  canAccessProject?: ProjectAccess,
  signal?: AbortSignal,
): Promise<CollectedUpstreamInputs> {
  const projectId = project.id;
  canvas = await localizeTemplateInputs(store, project, canvas, node, plannedUpstreamNodeIds, canAccessProject, signal);
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const incomingEntries = canvas.edges
    .filter((e) => e.target === node.id)
    .map((edge) => ({ edge, source: byId.get(edge.source) }))
    .filter((entry): entry is { edge: CanvasEdge; source: CanvasNode } => Boolean(entry.source))
    .sort((a, b) => {
      if (node.type === 'image') return canvas.nodes.indexOf(a.source) - canvas.nodes.indexOf(b.source);
      const dy = a.source.position.y - b.source.position.y;
      if (Math.abs(dy) > 20) return dy;
      const dx = a.source.position.x - b.source.position.x;
      if (dx !== 0) return dx;
      return a.edge.id.localeCompare(b.edge.id);
    });

  const promptParts = upstreamTextParts(incomingEntries, plannedUpstreamNodeIds);
  const connectedShots: ScriptShot[] = [];
  const imageEntries: Array<{ ref: AssetRef; targetHandle?: string; orderIdx: number }> = [];
  let missingImageInput = false;
  const videoAssets: Array<{ ref: AssetRef; node: CanvasNode; orderIdx: number }> = [];
  const unreadyUpstreamVideoNodes: Array<{
    id: string;
    label: string;
    status: string;
    errorMessage?: string;
  }> = [];
  const seenUnreadyVideoIds = new Set<string>();
  const audioAssets: Array<{ ref: AssetRef; node: CanvasNode }> = [];
  const seenTextNodeIds = new Set<string>();
  const seenVideoKeys = new Set<string>();
  const seenAudioKeys = new Set<string>();
  const plannedImageEntries: Array<{ path: string; ref: AssetRef; targetHandle?: string; orderIdx: number }> = [];
  const plannedVideoPaths: Array<{ path: string; durationSec?: number; orderIdx: number }> = [];
  const plannedAudioTracks: Array<{
    path: string;
    role?: 'voiceover' | 'bgm' | 'sfx';
    startSec?: number;
    volume?: number;
  }> = [];

  for (let entryIdx = 0; entryIdx < incomingEntries.length; entryIdx++) {
    const { edge, source: up } = incomingEntries[entryIdx];
    const targetHandle = edge.targetHandle?.trim() || undefined;
    const willRunUpstream = Boolean(plannedUpstreamNodeIds?.has(up.id));

    if (up.type === 'text' || up.type === 'script' || up.type === 'director') {
      if (!seenTextNodeIds.has(up.id)) {
        seenTextNodeIds.add(up.id);
        if (up.data.scriptShots?.length) {
          connectedShots.push(...up.data.scriptShots);
        }
      }
    }
    const imageAssets = connectedImageAssets(up, node.type, targetHandle);
    if (imageAssets) {
      if (!willRunUpstream && node.type === 'image') {
        if ((up.type === 'image' && !up.data.outputAssets?.length) || !imageAssets.some((ref) => ref.kind === 'image')) {
          missingImageInput = true;
        }
      }
      if (willRunUpstream) {
        plannedImageEntries.push({
          path: `__planned_image__:${up.id}`,
          ref: {
            id: `__planned_image__:${up.id}`,
            relativePath: '',
            kind: 'image',
            name: up.data.label || up.id,
            createdAt: '',
          },
          targetHandle,
          orderIdx: entryIdx,
        });
      } else {
        for (const ref of imageAssets) {
          if (ref.kind === 'image') {
            imageEntries.push({ ref, targetHandle, orderIdx: entryIdx });
          }
        }
      }
    }
    if (up.type === 'video' || up.type === 'editor') {
      if (willRunUpstream) {
        const key = `__planned_video__:${up.id}`;
        if (!seenVideoKeys.has(key)) {
          seenVideoKeys.add(key);
          plannedVideoPaths.push({
            path: key,
            durationSec: up.data.durationSec,
            orderIdx: entryIdx,
          });
        }
      } else {
        const refs = up.data.outputAssets?.length
          ? up.data.outputAssets
          : up.data.inputAssets ?? [];
        const videoRefs = refs.filter((r) => r.kind === 'video');
        if (
          node.type === 'editor' &&
          (videoRefs.length === 0 || up.data.status === 'error') &&
          !seenUnreadyVideoIds.has(up.id)
        ) {
          seenUnreadyVideoIds.add(up.id);
          unreadyUpstreamVideoNodes.push({
            id: up.id,
            label: up.data.label || up.id,
            status: up.data.status,
            errorMessage: up.data.errorMessage,
          });
        }
        for (const r of videoRefs) {
          const key = `${up.id}:${r.id}:${r.relativePath}`;
          if (!seenVideoKeys.has(key)) {
            seenVideoKeys.add(key);
            videoAssets.push({ ref: r, node: up, orderIdx: entryIdx });
          }
        }
      }
    }
    if (up.type === 'audio') {
      if (willRunUpstream) {
        const key = `__planned_audio__:${up.id}`;
        if (!seenAudioKeys.has(key)) {
          seenAudioKeys.add(key);
          plannedAudioTracks.push({
            path: key,
            role: up.data.audioTrackKind ?? 'voiceover',
          });
        }
      } else {
        const refs = up.data.outputAssets?.length
          ? up.data.outputAssets
          : up.data.inputAssets ?? [];
        for (const r of refs) {
          if (r.kind === 'audio') {
            const key = `${up.id}:${r.id}:${r.relativePath}`;
            if (!seenAudioKeys.has(key)) {
              seenAudioKeys.add(key);
              audioAssets.push({ ref: r, node: up });
            }
          }
        }
      }
    }
  }

  const ownOrderBase = incomingEntries.length;
  for (const ownRef of node.data.inputAssets ?? []) {
    if (ownRef.kind === 'image') imageEntries.push({ ref: ownRef, orderIdx: ownOrderBase });
    if (ownRef.kind === 'video') videoAssets.push({ ref: ownRef, node, orderIdx: ownOrderBase });
    if (ownRef.kind === 'audio') audioAssets.push({ ref: ownRef, node });
  }

  const pathMeta = new Map<string, { label: string; relativePath: string }>();
  const rememberMeta = (abs: string, ref: AssetRef) => {
    if (!pathMeta.has(abs)) {
      pathMeta.set(abs, {
        label: ref.name?.trim() || path.basename(ref.relativePath || abs),
        relativePath: ref.relativePath || path.basename(abs),
      });
    }
  };

  const resolvedImages: Array<{ path: string; ref: AssetRef; targetHandle?: string; orderIdx: number }> = [];
  const missingDirectImages: MediaInputCheckItem[] = [];
  for (const entry of imageEntries) {
    const displayLabel = entry.ref.name?.trim() || path.basename(entry.ref.relativePath);
    try {
      const abs = await resolveInputAsset(
        store, entry.ref.sourceProjectId || projectId, entry.ref.relativePath, canAccessProject,
      );
      if (!existsSync(abs)) {
        missingDirectImages.push({
          absPath: abs,
          kind: 'image',
          label: displayLabel,
          relativePath: entry.ref.relativePath,
          forcedReason: 'missing',
        });
        continue;
      }
      rememberMeta(abs, entry.ref);
      resolvedImages.push({
        path: abs,
        ref: entry.ref,
        targetHandle: entry.targetHandle,
        orderIdx: entry.orderIdx,
      });
    } catch (error) {
      missingDirectImages.push({
        absPath: entry.ref.relativePath,
        kind: 'image',
        label: displayLabel,
        relativePath: entry.ref.relativePath,
        forcedReason: unresolvedInputReason(error),
      });
    }
  }

  const handleRefImages = resolvedImages.filter((i) => i.targetHandle === 'ref_image');
  const allDirectImages = [...resolvedImages, ...plannedImageEntries];
  const { firstFrame, lastFrame } = resolveFirstLastFrameEntries(
    allDirectImages.map((item) => ({
      ...item,
      key: item.path,
      role: item.ref.role,
      targetHandle: item.targetHandle,
    })),
  );

  const orderedVisualEntries: Array<{ orderIdx: number; path: string; durationSec?: number }> =
    resolvedImages.map((img) => ({
      orderIdx: img.orderIdx,
      path: img.path,
      durationSec: 3,
    }));

  const videoClipPaths: CollectedUpstreamInputs['videoClipPaths'] = [];
  const missingVideos: MediaInputCheckItem[] = [];
  for (const entry of videoAssets) {
    const displayLabel = entry.ref.name?.trim() || path.basename(entry.ref.relativePath);
    try {
      const abs = await resolveInputAsset(
        store, entry.ref.sourceProjectId || projectId, entry.ref.relativePath, canAccessProject,
      );
      if (!existsSync(abs)) {
        if (
          node.type === 'video' &&
          normalizeVideoMode(node.data.mode, node.data.model) === 'upscale' &&
          resolveUpstreamAiapbotVideoOrder(project, canvas, node.id, entry.node.id, entry.ref.relativePath)
        ) {
          videoClipPaths.push({
            nodeId: entry.node.id,
            relativePath: entry.ref.relativePath,
            path: abs,
            durationSec: entry.ref.durationSec ?? entry.node.data.durationSec,
            schemeCEligible: true,
          });
          continue;
        }
        missingVideos.push({
          absPath: abs,
          kind: 'video',
          label: displayLabel,
          relativePath: entry.ref.relativePath,
          forcedReason: 'missing',
        });
        continue;
      }
      rememberMeta(abs, entry.ref);
      const clipDuration = entry.ref.durationSec ?? entry.node.data.durationSec;
      videoClipPaths.push({
        nodeId: entry.node.id,
        relativePath: entry.ref.relativePath,
        path: abs,
        durationSec: clipDuration,
      });
      orderedVisualEntries.push({
        orderIdx: entry.orderIdx,
        path: abs,
        durationSec: clipDuration,
      });
    } catch (error) {
      missingVideos.push({
        absPath: entry.ref.relativePath,
        kind: 'video',
        label: displayLabel,
        relativePath: entry.ref.relativePath,
        forcedReason: unresolvedInputReason(error),
      });
    }
  }
  for (const plannedVid of plannedVideoPaths) {
    videoClipPaths.push({
      path: plannedVid.path,
      durationSec: plannedVid.durationSec,
    });
    orderedVisualEntries.push(plannedVid);
  }

  orderedVisualEntries.sort((a, b) => a.orderIdx - b.orderIdx);
  const visualClips = orderedVisualEntries.map(({ path: clipPath, durationSec }) => ({
    path: clipPath,
    durationSec,
  }));

  const clipsForTiming =
    visualClips.length > 0
      ? visualClips
      : videoClipPaths.length > 0
        ? videoClipPaths
        : resolvedImages.map((i) => ({ path: i.path, durationSec: 3 }));

  const clipNodeIds = orderedVisualEntries.map(({ orderIdx }) => incomingEntries[orderIdx]?.source.id);
  const omittedAudio = new Set<string>();
  let shots: EditorShot[] = connectedShots;
  if (node.id === 'adapt-editor') {
    // Validate the full adaptation script before narrowing it to the preview.
    const script = connectedShots.length ? connectedShots : byId.get('adapt-script')?.data.scriptShots ?? [];
    const present = new Set(clipNodeIds);
    const missing = script.filter((s) => s.videoNodeId && !present.has(s.videoNodeId) &&
      byId.get(s.videoNodeId)?.data.status === 'completed');
    if (missing.length) {
      throw new NodeValidationError(formatMissingAdaptShots(missing.map((s) => s.index)), 'editor_missing_media');
    }
    const shotsByVideo = new Map<string, ScriptShot>();
    for (const shot of script) {
      if (!shot.videoNodeId) continue;
      shotsByVideo.set(shot.videoNodeId, shot);
      // A partial preview must not move the missing shot's voice to its neighbour.
      if (shot.audioNodeId && !present.has(shot.videoNodeId)) omittedAudio.add(shot.audioNodeId);
    }
    // Silent shots advance the clock without turning scene names into captions.
    shots = clipNodeIds.map((id) => {
      const shot = id && shotsByVideo.get(id);
      return shot ? { dialogue: shot.dialogue, lines: shot.lines, audioNodeId: shot.audioNodeId } : {};
    });
  } else if (node.type === 'editor') {
    shots = resolveEditorShots(canvas, connectedShots, clipNodeIds);
  }
  const audioNodeIdToClipIndex = new Map<string, number>();
  shots.forEach((shot, index) => {
    if (shot.audioNodeId && index < clipsForTiming.length) audioNodeIdToClipIndex.set(shot.audioNodeId, index);
  });

  const rawAudioTracks: Array<{
    path: string;
    role?: 'voiceover' | 'bgm' | 'sfx';
    startSec?: number;
    clipIndex?: number;
    volume?: number;
  }> = [];
  const missingAudios: MediaInputCheckItem[] = [];
  for (const entry of audioAssets) {
    const displayLabel = entry.ref.name?.trim() || path.basename(entry.ref.relativePath);
    if (omittedAudio.has(entry.node.id)) continue;
    try {
      const abs = await resolveInputAsset(
        store, entry.ref.sourceProjectId || projectId, entry.ref.relativePath, canAccessProject,
      );
      if (!existsSync(abs)) {
        missingAudios.push({
          absPath: abs,
          kind: 'audio',
          label: displayLabel,
          relativePath: entry.ref.relativePath,
          forcedReason: 'missing',
        });
        continue;
      }
      rememberMeta(abs, entry.ref);
      const audioMode = normalizeAudioMode(
        entry.node.data.mode,
        entry.node.data.audioTrackKind,
        entry.node.data.model,
      );
      const role: 'voiceover' | 'bgm' | 'sfx' =
        entry.node.data.audioTrackKind ??
        (entry.ref.role === 'bgm' || audioMode === 'text-to-music'
          ? 'bgm'
          : entry.ref.role === 'sfx' || audioMode === 'text-to-sfx'
            ? 'sfx'
            : 'voiceover');
      const clipIndex = audioNodeIdToClipIndex.get(entry.node.id);
      rawAudioTracks.push({
        path: abs,
        role,
        ...(clipIndex !== undefined ? { clipIndex } : {}),
        volume: role === 'bgm' ? 0.25 : 1.0,
      });
    } catch (error) {
      missingAudios.push({
        absPath: entry.ref.relativePath,
        kind: 'audio',
        label: displayLabel,
        relativePath: entry.ref.relativePath,
        forcedReason: unresolvedInputReason(error),
      });
    }
  }

  const alignedAudioTracks =
    rawAudioTracks.length > 0 && !plannedUpstreamNodeIds
      ? await ffmpegMedia.alignSequentialAudioTracks(
          clipsForTiming,
          rawAudioTracks,
        )
      : rawAudioTracks;
  const audioTracks = [...alignedAudioTracks, ...plannedAudioTracks];

  const consistency = await resolveConsistencyContext(
    store,
    project,
    canvas,
    node,
    plannedUpstreamNodeIds,
    canAccessProject,
  );
  for (const [abs, meta] of consistency.pathMeta) {
    if (!pathMeta.has(abs)) pathMeta.set(abs, meta);
  }
  const directImagePaths = allDirectImages.map((img) => img.path);
  const mergedRefPaths = new Set(node.type === 'image'
    ? [...directImagePaths, ...consistency.refImagePaths]
    : [...consistency.refImagePaths, ...handleRefImages.map((img) => img.path), ...directImagePaths]);

  return {
    promptParts: [...promptParts, ...consistency.promptSnippets],
    missingImageInput: missingImageInput || resolvedImages.length !== imageEntries.length ||
      (normalizeImageMode(node.data.mode, node.data.model) !== 'upscale' && Boolean(consistency.missingRef)),
    shots: node.id === 'adapt-editor' && node.data.burnSubtitles === false ? [] : shots,
    directImagePaths,
    directFirstFramePath: firstFrame?.path,
    directLastFramePath: lastFrame?.path,
    referenceImagePaths: [...mergedRefPaths],
    videoClipPaths,
    visualClips,
    audioTracks,
    pathMeta,
    missingDirectImages,
    missingConsistencyImages: consistency.missingMediaItems,
    missingVideos,
    missingAudios,
    unreadyUpstreamVideoNodes,
  };
}
