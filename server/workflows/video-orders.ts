import { outstandingVideoOrder, videoOrderInputKey, videoOrderInputsChanged } from '../../shared/video-order-inputs.ts';
import type { CanvasDocument, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export { outstandingVideoOrder, videoOrderInputKey, videoOrderInputsChanged };

// Resolve an upstream same-canvas Aiapbot video order only when the consumed clip still matches that order's take.
export function resolveUpstreamAiapbotVideoOrder(
  project: Pick<ProjectMetadata, 'videoOrders'>,
  canvas: Pick<CanvasDocument, 'id' | 'nodes'>,
  targetNodeId: string,
  clipNodeId: string | undefined,
  clipRelativePath: string | undefined,
): { sourceJobId: string; sourceAccountHash: string } | undefined {
  if (!clipNodeId || clipNodeId === targetNodeId || !clipRelativePath) return undefined;
  const upstreamNode = canvas.nodes.find(n => n.id === clipNodeId);
  const history = upstreamNode?.data.takeHistory;
  if (!upstreamNode || !history?.length) return undefined;
  const activeTake = upstreamNode.data.activeTakeIndex !== undefined ? history[upstreamNode.data.activeTakeIndex] : undefined;
  const take = activeTake?.outputAssets?.some(a => a.relativePath === clipRelativePath)
    ? activeTake
    : history.findLast(item => item.outputAssets?.some(a => a.relativePath === clipRelativePath));
  if (!take?.id) return undefined;
  const order = project.videoOrders?.findLast(item =>
    item.workspaceId === 'aiapbot'
    && item.canvasId === canvas.id
    && item.nodeId === clipNodeId
    && item.take?.id === take.id
    && (item.status === 'saved' || item.status === 'succeeded')
    && Boolean(item.accountHash?.trim())
    && Boolean(item.taskId?.trim()),
  );
  return order ? { sourceJobId: order.taskId.trim(), sourceAccountHash: order.accountHash } : undefined;
}

// A run only checks the outstanding order while the node requests the same video.
export function restoreOnlyVideoOrder(project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode) {
  const order = node.type === 'video' ? outstandingVideoOrder(project, canvas.id, node.id) : undefined;
  return order && !videoOrderInputsChanged(order, project, canvas, node) ? order : undefined;
}

// Keep the existing manual recovery requirement for settled guarded downloads.
// A timeout can also be settled if a previous status check failed to download.
export function recoveringJobId(order?: VideoOrder) {
  return order && (order.status === 'pending' || order.waitTimedOut) ? order.jobId ?? order.id : undefined;
}
