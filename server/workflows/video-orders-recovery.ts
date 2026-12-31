import type { MediaOutput } from '../cloud-contracts.ts';
import type { CanvasDocument, NodeStatus, NodeTake, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import { ExecutionReceipt, ExecutionRevision } from './execution-guard.ts';
import type { ProviderGatewayLike } from './executor.ts';

export interface RecoverVideoContext {
  store: ProjectStore;
  providers: ProviderGatewayLike;
  activeNodeJobs: Map<string, string>;
  nodeExecutionKey: (projectId: string, canvasId: string, nodeId: string) => string;
  saveVideoOutputs: (
    projectId: string,
    canvasId: string,
    nodeId: string,
    take: NodeTake,
    outputs: MediaOutput[],
  ) => Promise<{ outputAssets: NonNullable<NodeTake['outputAssets']>; outputMetadataSource?: 'file' }>;
  setNodeStatus: (
    projectId: string,
    canvasId: string,
    nodeId: string,
    status: NodeStatus | ((existing: CanvasDocument['nodes'][number]) => NodeStatus),
    patch: Record<string, unknown>,
    jobId?: string,
    revision?: ExecutionRevision,
  ) => Promise<CanvasDocument>;
  propagateDownstreamStale: (
    projectId: string,
    canvas: CanvasDocument,
    nodeId: string,
    reason: string,
    revision?: ExecutionRevision,
  ) => Promise<{ canvas: CanvasDocument; staleIds: string[] }>;
  emitEvent: (event: { type: string; projectId: string; canvasId?: string; payload: Record<string, unknown> }) => void;
  validationError: (message: string) => Error;
  messages: {
    unavailable: string;
    busy: string;
    recoveryUnavailable: string;
    nodeUnavailable: string;
    staleUpstream: string;
    taskFailed: (taskId: string) => string;
  };
}

export async function recordProjectVideoOrder(
  ctx: Pick<RecoverVideoContext, 'store' | 'emitEvent'>,
  projectId: string,
  order: VideoOrder,
): Promise<void> {
  const project = await ctx.store.addProjectCost(projectId, order.take.costUsd ?? 0, order);
  if (order.status === 'failed') {
    await new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId).clearIfPending(order.jobId ?? order.id);
  }
  ctx.emitEvent({ type: 'project:updated', projectId, payload: { project } });
}

export async function restoreProjectVideoOrder(
  ctx: RecoverVideoContext,
  project: ProjectMetadata,
  order: VideoOrder,
  revision: ExecutionRevision,
  signal?: AbortSignal,
) {
  if (!ctx.providers.recoverVideo && !ctx.providers.recoverVideoOutput) throw ctx.validationError(ctx.messages.recoveryUnavailable);
  const { canvasId, nodeId } = order;
  const projectId = project.id;
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
  const update = async (status: 'succeeded' | 'failed' | 'pending', cost?: number) => {
    if (order.status === 'succeeded' && status === 'pending') return;
    order.status = status;
    order.actualCostUsd = cost ?? order.actualCostUsd;
    order.take.costUsd = cost ?? order.take.costUsd;
    await recordProjectVideoOrder(ctx, projectId, order);
    if (status === 'succeeded' || status === 'failed') {
      await ctx.providers.settleRecoveredOrder?.({
        opId: order.billingOpId,
        taskId: order.taskId,
        status,
        ...(cost !== undefined ? { metadata: { actualCostUsd: cost } } : {}),
      });
    }
  };
  const recovered: MediaOutput | undefined = ctx.providers.recoverVideoOutput
    ? await ctx.providers.recoverVideoOutput(order, update)
    : await ctx.providers.recoverVideo!(order, update).then(buffer => (buffer ? { buffer, mimeType: 'video/mp4' } : undefined));
  if (!recovered) {
    if (order.status === 'failed') {
      await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: 'failed' });
      const canvas = await ctx.setNodeStatus(projectId, canvasId, nodeId, 'error', {
        errorMessage: ctx.messages.taskFailed(order.taskId),
      }, order.jobId ?? order.id, revision);
      return { status: order.status, canvas };
    }
    return { status: order.status, waitTimedOut: order.waitTimedOut };
  }
  try {
    signal?.throwIfAborted();
    const current = await ctx.store.getCanvas(projectId, canvasId);
    const node = current.nodes.find(item => item.id === nodeId && item.type === 'video');
    if (!node) throw ctx.validationError(ctx.messages.nodeUnavailable);
    const history = node.data.takeHistory ?? [];
    let canvas = current;
    if (order.supersededBy && !history.some(take => take.id === order.take.id)) {
      const { outputAssets, outputMetadataSource } = await ctx.saveVideoOutputs(projectId, canvasId, nodeId, order.take, [recovered]);
      // A newer confirmed order stays active. This video becomes another version.
      canvas = await ctx.setNodeStatus(projectId, canvasId, nodeId, existing => existing.data.status ?? 'idle', {
        takeHistory: [...history, { ...order.take, outputMetadataSource, outputAssets }], errorCode: node.data.errorCode,
      }, undefined, revision);
      ctx.emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
    } else if (!history.some(take => take.id === order.take.id)) {
      const { outputAssets, outputMetadataSource } = await ctx.saveVideoOutputs(projectId, canvasId, nodeId, order.take, [recovered]);
      canvas = await ctx.setNodeStatus(projectId, canvasId, nodeId, 'completed', {
        ...(order.take.durationSec !== undefined ? { durationSec: order.take.durationSec } : {}),
        ...(order.take.resolution !== undefined ? { resolution: order.take.resolution } : {}),
        outputAssets, takeHistory: [...history, { ...order.take, outputMetadataSource, outputAssets }], activeTakeIndex: history.length,
        lastCostUsd: order.take.costUsd, errorMessage: undefined, stale: false,
        staleReason: undefined, staleSince: undefined,
      }, undefined, revision);
      canvas = (await ctx.propagateDownstreamStale(projectId, canvas, nodeId, ctx.messages.staleUpstream, revision)).canvas;
      ctx.emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
    }
    await receipt.finishRecovered(order.jobId ?? order.id, order.completionDigest);
    await recordProjectVideoOrder(ctx, projectId, { ...order, status: 'saved' });
    await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: 'saved' });
    return { status: 'saved', canvas };
  } finally {
    if (recovered.file) await recovered.dispose();
  }
}

export async function recoverProjectVideoOrder(
  ctx: RecoverVideoContext,
  projectId: string,
  orderId: string,
) {
  const project = await ctx.store.getProject(projectId);
  const order = project.videoOrders?.find(item => item.id === orderId);
  if (!order || (!ctx.providers.recoverVideo && !ctx.providers.recoverVideoOutput)) throw ctx.validationError(ctx.messages.unavailable);
  const { canvasId, nodeId } = order;
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
  if (order.status === 'saved' || order.status === 'failed') {
    if (order.status === 'failed') await receipt.clearIfPending(order.jobId ?? order.id);
    else await receipt.finishRecovered(order.jobId ?? order.id, order.completionDigest);
    await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: order.status });
    return { status: order.status };
  }
  const key = ctx.nodeExecutionKey(project.id, canvasId, nodeId);
  if (ctx.activeNodeJobs.has(key)) throw ctx.validationError(ctx.messages.busy);
  ctx.activeNodeJobs.set(key, order.id);
  try {
    return await restoreProjectVideoOrder(ctx, project, order, new ExecutionRevision());
  } finally {
    ctx.activeNodeJobs.delete(key);
  }
}
