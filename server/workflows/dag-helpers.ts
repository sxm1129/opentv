import { isWorkflowSource } from '../../shared/node-validation.ts';
import type {
  CanvasDocument,
  CanvasNode,
  NodeStatus,
  ScriptShot,
} from '../../shared/types.ts';

// Empty slots advance subtitle timing through clips without a corresponding shot.
export type EditorShot = Partial<ScriptShot>;

export type CanvasTransitionKind = 'transient' | 'reconcile' | 'node_output' | 'graph_mutation';

export interface CanvasTransition {
  toRevision: string;
  kind: CanvasTransitionKind;
  touchedNodeIds: ReadonlySet<string>;
  runId?: string;
}

export interface RevisionFastForwardScope {
  runId: string;
  targetNodeIds: ReadonlySet<string>;
  protectedNodeIds: ReadonlySet<string>;
  transientOnly?: boolean;
}

export const TRANSIENT_NODE_DATA_KEYS: ReadonlySet<string> = new Set([
  'status',
  'lastJobId',
  'lastDurationMs',
  'errorMessage',
  'errorCode',
  'stale',
  'staleReason',
  'staleSince',
  'adaptFrameReview',
]);

export function preserveShotNodeBindings(
  prevShots: ScriptShot[] | undefined,
  nextShots: ScriptShot[],
  canvasNodes: CanvasNode[],
): ScriptShot[] {
  if (!prevShots?.length) return nextShots;
  const nodeIds = new Set(canvasNodes.map((n) => n.id));
  const sameCount = prevShots.length === nextShots.length;
  return nextShots.map((shot, idx) => {
    const matched =
      prevShots.find((p) => p.index === shot.index) ?? (sameCount ? prevShots[idx] : undefined);
    if (!matched) return shot;
    const next: ScriptShot = { ...shot };
    if (matched.imageNodeId && nodeIds.has(matched.imageNodeId)) {
      next.imageNodeId = matched.imageNodeId;
    }
    if (matched.videoNodeId && nodeIds.has(matched.videoNodeId)) {
      next.videoNodeId = matched.videoNodeId;
    }
    const nextHasDialogue = Boolean(shot.dialogue?.trim());
    const prevHadDialogue = Boolean(matched.dialogue?.trim());
    if (matched.audioNodeId && nodeIds.has(matched.audioNodeId) && (nextHasDialogue || !prevHadDialogue)) {
      next.audioNodeId = matched.audioNodeId;
    }
    return next;
  });
}

export function resolveEditorShots(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  clipNodeIds: Array<string | undefined>,
): EditorShot[] {
  const clipIndex = new Map<string, number>();
  clipNodeIds.forEach((id, index) => {
    if (id && !clipIndex.has(id)) clipIndex.set(id, index);
  });

  // A direct script is an explicit selection. Otherwise use the director's
  // clip bindings or an actual script → image → video dependency (templates).
  const matched = new Map<number, ScriptShot>();
  const bind = (shot: ScriptShot, position?: number) => {
    const index = shot.videoNodeId || shot.imageNodeId
      ? clipIndex.get(shot.videoNodeId ?? '') ?? clipIndex.get(shot.imageNodeId ?? '')
      : position;
    if (index !== undefined && index < clipNodeIds.length && !matched.has(index)) {
      matched.set(index, shot);
    }
  };
  if (connectedShots.length) {
    connectedShots.forEach(bind);
  } else {
    const visualIds = new Set(canvas.nodes.filter(n => n.type === 'image' || n.type === 'video').map(n => n.id));
    const children = new Map<string, string[]>();
    for (const { source, target } of canvas.edges) {
      if (!visualIds.has(target)) continue;
      if (!children.has(source)) children.set(source, []);
      children.get(source)!.push(target);
    }

    const inferred = new Map<number, ScriptShot | null>();
    for (const node of canvas.nodes) {
      if (node.type !== 'director' && node.type !== 'script' && node.type !== 'text') continue;
      const shots = node.data.scriptShots;
      if (!shots?.length) continue;
      if (shots.some(s => s.videoNodeId || s.imageNodeId)) {
        for (const shot of shots) bind(shot);
        continue;
      }
      const reachable = new Set([node.id]);
      for (const id of reachable) {
        for (const child of children.get(id) ?? []) reachable.add(child);
      }
      let position = 0;
      clipNodeIds.forEach((id, index) => {
        if (!id || !reachable.has(id)) return;
        const shot = shots[position++];
        // Never guess between two scripts that both feed this clip.
        if (shot) inferred.set(index, inferred.has(index) ? null : shot);
      });
    }
    for (const [index, shot] of inferred) {
      if (shot && !matched.has(index)) matched.set(index, shot);
    }
  }
  return matched.size ? clipNodeIds.map((_, i) => matched.get(i) ?? {}) : [];
}

export function extFromMime(mimeType: string | undefined, fallbackExt: string): string {
  if (!mimeType) return fallbackExt;
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower === 'image/gif') return '.gif';
  if (lower === 'image/bmp') return '.bmp';
  if (lower === 'image/avif') return '.avif';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('ogg')) return '.ogg';
  return fallbackExt;
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    const firstBracket = candidate.indexOf('[');
    const lastBracket = candidate.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      return JSON.parse(candidate.slice(firstBracket, lastBracket + 1));
    }
    throw new Error('Director LLM output did not contain valid JSON');
  }
}

export function parseShotsFromLlm(
  raw: string,
  defaultTitlePrefix = 'Shot',
): {
  title?: string;
  shots: ScriptShot[];
} {
  const parsed = extractJsonObject(raw) as
    | { title?: string; shots?: Array<Record<string, unknown>> }
    | Array<Record<string, unknown>>;

  const rawShots = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.shots)
      ? parsed.shots
      : [];

  const shots: ScriptShot[] = rawShots.map((item, idx) => ({
    id: String(item.id || `shot-${idx + 1}`),
    index: Number(item.index ?? idx + 1),
    title: String(item.title || `${defaultTitlePrefix} ${idx + 1}`),
    scene: String(item.scene || item.description || item.visualPrompt || ''),
    camera: item.camera ? String(item.camera) : undefined,
    lighting: item.lighting ? String(item.lighting) : undefined,
    characters: Array.isArray(item.characters)
      ? item.characters.map(String)
      : undefined,
    visualPrompt: String(
      item.visualPrompt || item.visual_prompt || item.scene || item.prompt || '',
    ),
    motionPrompt: item.motionPrompt
      ? String(item.motionPrompt)
      : item.motion_prompt
        ? String(item.motion_prompt)
        : undefined,
    dialogue: item.dialogue ? String(item.dialogue) : undefined,
    sfxPrompt: item.sfxPrompt
      ? String(item.sfxPrompt)
      : item.sfx_prompt
        ? String(item.sfx_prompt)
        : undefined,
    durationSec: Math.max(2, Math.min(12, Number(item.durationSec ?? item.duration ?? 5) || 5)),
  }));

  if (shots.length === 0) {
    throw new Error('No shots returned in director JSON');
  }

  return {
    title: !Array.isArray(parsed) && parsed.title ? String(parsed.title) : undefined,
    shots,
  };
}

export function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function classifyNodeStatusPatch(_status: NodeStatus, extra: Partial<CanvasNode['data']>): CanvasTransitionKind {
  for (const key of Object.keys(extra)) {
    if (!TRANSIENT_NODE_DATA_KEYS.has(key)) return 'node_output';
  }
  return 'transient';
}

export function computeProtectedNodeIds(canvas: CanvasDocument, targetNodeIds: Iterable<string>): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of canvas.edges) {
    const list = incoming.get(edge.target) ?? [];
    list.push(edge.source);
    incoming.set(edge.target, list);
  }
  const protectedIds = new Set<string>(targetNodeIds);
  const stack = [...protectedIds];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const source of incoming.get(current) ?? []) {
      if (!protectedIds.has(source)) {
        protectedIds.add(source);
        stack.push(source);
      }
    }
  }
  return protectedIds;
}

export function removeDownstreamNodeIds(
  canvas: CanvasDocument,
  targetNodeIds: Set<string>,
  startNodeId: string,
): boolean {
  if (!targetNodeIds.has(startNodeId)) return false;
  const outgoing = new Map<string, string[]>();
  for (const edge of canvas.edges) {
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge.target);
    outgoing.set(edge.source, list);
  }
  const stack = [startNodeId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!targetNodeIds.delete(cur)) continue;
    for (const target of outgoing.get(cur) ?? []) {
      if (targetNodeIds.has(target)) stack.push(target);
    }
  }
  return true;
}

export function canFastForwardRevisionFromLedger(
  ledger: ReadonlyMap<string, CanvasTransition> | undefined,
  fromRevision: string,
  toRevision: string,
  scope: RevisionFastForwardScope,
): boolean {
  if (fromRevision === toRevision) return true;
  if (!ledger) return false;
  let current = fromRevision;
  const visited = new Set<string>([current]);
  for (let steps = 0; steps < 64; steps++) {
    const hop = ledger.get(current);
    if (!hop) return false;
    if (hop.kind === 'graph_mutation') return false;
    if (hop.kind === 'reconcile') {
      current = hop.toRevision;
      if (current === toRevision) return true;
      if (visited.has(current)) return false;
      visited.add(current);
      continue;
    }
    if (scope.transientOnly && hop.kind !== 'transient') return false;
    if (hop.kind === 'node_output' && hop.runId !== scope.runId) {
      for (const id of hop.touchedNodeIds) {
        if (scope.protectedNodeIds.has(id)) return false;
      }
    }
    if (hop.kind === 'transient' && hop.runId !== scope.runId) {
      for (const id of hop.touchedNodeIds) {
        if (scope.targetNodeIds.has(id)) return false;
      }
    }
    current = hop.toRevision;
    if (current === toRevision) return true;
    if (visited.has(current)) return false;
    visited.add(current);
  }
  return false;
}

export function computeTopologicalLevels(
  canvas: CanvasDocument,
  targetIds?: Set<string>,
): CanvasNode[][] {
  const nodes = canvas.nodes.filter(n => (!targetIds || targetIds.has(n.id)) && !isWorkflowSource(canvas, n));
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();

  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }

  for (const edge of canvas.edges) {
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
    outgoing.get(edge.source)!.push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }

  const levels: CanvasNode[][] = [];
  let queue = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0);
  let visited = 0;

  while (queue.length > 0) {
    levels.push(queue);
    visited += queue.length;
    const nextQueue: CanvasNode[] = [];
    for (const n of queue) {
      for (const targetId of outgoing.get(n.id) ?? []) {
        const deg = (inDegree.get(targetId) ?? 1) - 1;
        inDegree.set(targetId, deg);
        if (deg === 0) {
          const target = nodeMap.get(targetId);
          if (target) nextQueue.push(target);
        }
      }
    }
    queue = nextQueue;
  }

  if (visited < nodes.length) {
    throw new Error('Workflow graph contains a cycle; please remove circular edges');
  }
  return levels;
}
