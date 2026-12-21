import { createHash } from 'node:crypto';
import type { ImageOrder } from '../../shared/image-order.ts';
import type { AssetRef, CanvasDocument, NodeTake, ProjectMetadata } from '../../shared/types.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectStore } from '../projects/store.ts';
import { ExecutionReceipt, ExecutionRevision } from './execution-guard.ts';
import type { ProviderGatewayLike } from './executor.ts';

export function imageOrderInputKey(input: {
  resumeScope: string;
  model?: string;
  prompt: string;
  mode?: string;
  aspectRatio?: string;
  resolution?: string;
  imagePaths?: readonly string[];
  consistencyImagePaths?: readonly string[];
}): string {
  return createHash('sha256').update(JSON.stringify([
    input.resumeScope,
    input.model ?? '',
    input.prompt,
    input.mode ?? '',
    input.aspectRatio ?? '',
    input.resolution ?? '',
    input.imagePaths ?? [],
    input.consistencyImagePaths ?? [],
  ])).digest('hex');
}

export async function persistImageOrder(
  store: ProjectStore,
  emitEvent: (event: { type: string; projectId: string; canvasId?: string; payload: Record<string, unknown> }) => void,
  projectId: string,
  order: ImageOrder,
  replaceOwner = false,
): Promise<ProjectMetadata> {
  const updated = await store.recordImageOrder(projectId, order, replaceOwner);
  if (order.status === 'failed') {
    await new ExecutionReceipt(updated.rootDir, order.canvasId, order.nodeId).clearIfPending(order.jobId ?? order.id);
  }
  emitEvent({ type: 'project:updated', projectId, payload: { project: updated } });
  return updated;
}

export interface RecoverImageContext {
  store: ProjectStore;
  providers: ProviderGatewayLike;
  activeNodeJobs: Map<string, string>;
  nodeExecutionKey: (projectId: string, canvasId: string, nodeId: string) => string;
  setNodeStatus: (
    projectId: string,
    canvasId: string,
    nodeId: string,
    status: 'completed' | 'error',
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
}

export async function recoverProjectImageOrder(
  ctx: RecoverImageContext,
  projectId: string,
  orderId: string,
): Promise<{ status: ImageOrder['status']; waitTimedOut?: boolean; canvas?: CanvasDocument }> {
  const project = await ctx.store.getProject(projectId);
  const order = project.imageOrders?.find(item => item.id === orderId);
  if (!order || !ctx.providers.recoverImage) throw ctx.validationError('Image order unavailable.');
  const { canvasId, nodeId } = order;
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
  if (order.status === 'saved' || order.status === 'failed') {
    if (order.status === 'failed') await receipt.clearIfPending(order.jobId ?? order.id);
    else await receipt.finishRecovered(order.jobId ?? order.id, order.completionDigest);
    return { status: order.status };
  }
  const key = ctx.nodeExecutionKey(project.id, canvasId, nodeId);
  if (ctx.activeNodeJobs.has(key)) throw ctx.validationError('Image node busy.');
  ctx.activeNodeJobs.set(key, order.id);
  const revision = new ExecutionRevision();
  const state: { status: ImageOrder['status'] } = { status: order.status };
  try {
    const outputs = await ctx.providers.recoverImage(order, async (nextStatus) => {
      if (state.status === 'succeeded' && nextStatus === 'pending') return;
      state.status = nextStatus;
      order.status = nextStatus;
      await persistImageOrder(ctx.store, ctx.emitEvent, projectId, order);
    });
    if (!outputs?.length) {
      if (state.status === 'failed') {
        const canvas = await ctx.setNodeStatus(projectId, canvasId, nodeId, 'error', {
          errorMessage: `Aiapbot image task ${order.taskId} failed.`,
        }, order.jobId ?? order.id, revision);
        return { status: state.status, canvas };
      }
      return { status: state.status, waitTimedOut: order.waitTimedOut };
    }
    const current = await ctx.store.getCanvas(projectId, canvasId);
    const node = current.nodes.find(item => item.id === nodeId && item.type === 'image');
    if (!node) throw ctx.validationError('Original image node unavailable.');
    const takeId = `take-${order.id}`;
    const history = node.data.takeHistory ?? [];
    let canvas = current;
    if (!history.some(take => take.id === takeId)) {
      const savedRefs: AssetRef[] = [];
      for (let i = 0; i < outputs.length; i++) {
        const out = outputs[i];
        const ext = out.mimeType?.includes('jpeg') || out.mimeType?.includes('jpg') ? '.jpg' : out.mimeType?.includes('webp') ? '.webp' : '.png';
        const saved = await ctx.store.saveAssetBuffer(projectId, {
          buffer: out.buffer,
          filename: `${nodeId}-${order.batchIdx ?? 0}-${i + 1}${ext}`,
          kind: 'image', category: 'image', role: i === 0 ? 'first_frame' : 'reference',
          mimeType: out.mimeType, canvasId, nodeId,
          model: order.modelId, prompt: order.prompt ?? node.data.prompt ?? '', source: 'generated',
        });
        savedRefs.push(toAssetRef(saved));
        ctx.emitEvent({ type: 'assets:updated', projectId, canvasId, payload: { asset: saved } });
      }
      const take: NodeTake = {
        id: takeId, createdAt: order.createdAt, modelId: order.modelId, providerId: order.providerId,
        ...(order.aspectRatio !== undefined ? { aspectRatio: order.aspectRatio } : {}),
        ...(order.resolution !== undefined ? { resolution: order.resolution } : {}),
        ...(order.mode !== undefined ? { mode: order.mode } : {}),
        prompt: order.prompt ?? node.data.prompt ?? '',
        outputAssets: savedRefs,
      };
      canvas = await ctx.setNodeStatus(projectId, canvasId, nodeId, 'completed', {
        outputAssets: savedRefs, takeHistory: [...history, take], activeTakeIndex: history.length,
        errorMessage: undefined, errorCode: undefined, stale: false, staleReason: undefined, staleSince: undefined,
      }, undefined, revision);
      canvas = (await ctx.propagateDownstreamStale(projectId, canvas, nodeId, 'Upstream image updated', revision)).canvas;
      ctx.emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
    }
    await receipt.finishRecovered(order.jobId ?? order.id, order.completionDigest);
    await persistImageOrder(ctx.store, ctx.emitEvent, projectId, { ...order, status: 'saved' });
    return { status: 'saved', canvas };
  } finally {
    ctx.activeNodeJobs.delete(key);
  }
}
