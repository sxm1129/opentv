import { createHash } from 'node:crypto';
import { findOpenImageOrder, outstandingImageOrder, type ImageOrder } from '../../shared/image-order.ts';
import { applyImageScenarioToPrompt } from '../../shared/image-scenarios.ts';
import { normalizeImageMode } from '../../shared/node-validation.ts';
import type { AspectRatio, AssetRef, CanvasDocument, CanvasNode, NodeTake, ProjectMetadata } from '../../shared/types.ts';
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

export interface ImageOrderPlan {
  imageMode: string;
  requestedModel?: string;
  imagePrompt: string;
  mode: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  batchCount: number;
  inputKeyForBatch: (batchIdx: number) => string;
}

export function buildImageOrderPlan(input: {
  node: CanvasNode;
  combinedPrompt: string;
  aspectRatio?: AspectRatio;
  imagePaths?: readonly string[];
  consistencyImagePaths?: readonly string[];
  nodeExecKey: string;
}): ImageOrderPlan {
  const imageMode = normalizeImageMode(input.node.data.mode, input.node.data.model);
  const requestedModel = input.node.data.model?.trim() || undefined;
  const baseImagePrompt = imageMode === 'image-to-image'
    ? input.combinedPrompt || 'refine and enhance the input image while preserving subject and composition'
    : input.combinedPrompt;
  const imagePrompt = applyImageScenarioToPrompt(
    baseImagePrompt,
    input.node.data.imageScenarioId,
    input.node.data.imageBackground,
  );
  const mode = input.node.data.mode || imageMode;
  const resolution = input.node.data.resolution;
  const batchCount = Math.max(1, Math.min(4, Math.round(input.node.data.batchCount ?? 1)));
  return {
    imageMode,
    requestedModel,
    imagePrompt,
    mode,
    aspectRatio: input.aspectRatio,
    resolution,
    batchCount,
    inputKeyForBatch: (batchIdx: number) => imageOrderInputKey({
      resumeScope: batchIdx > 0 ? JSON.stringify([input.nodeExecKey, batchIdx]) : input.nodeExecKey,
      model: requestedModel,
      prompt: imagePrompt,
      mode,
      aspectRatio: input.aspectRatio,
      resolution,
      imagePaths: input.imagePaths,
      consistencyImagePaths: input.consistencyImagePaths,
    }),
  };
}

export function assertOpenImageOrderCompatible(input: {
  order: ImageOrder;
  providerId?: string;
  plan: ImageOrderPlan;
  usesTailAtBatch0: boolean;
  validationError: (message: string) => Error;
}): void {
  const { order, providerId, plan, usesTailAtBatch0, validationError } = input;
  if (providerId && providerId !== 'aiapbot') {
    throw validationError(
      `Open Aiapbot image order ${order.taskId} is still unresolved on this node. Recover or resolve it before switching provider to ${providerId}.`,
    );
  }
  const orderBatchIdx = order.batchIdx ?? 0;
  if (orderBatchIdx >= plan.batchCount) {
    throw validationError(
      `Open Aiapbot image order ${order.taskId} (batch ${orderBatchIdx + 1}) is still unresolved on this node. Recover or resolve it before changing batchCount to ${plan.batchCount}.`,
    );
  }
  if (orderBatchIdx === 0 && usesTailAtBatch0) {
    throw validationError(
      `Open Aiapbot image order ${order.taskId} is still unresolved on this node. Recover or resolve it before reusing a previous frame.`,
    );
  }
  if (order.inputKey !== plan.inputKeyForBatch(orderBatchIdx)) {
    throw validationError(
      `Open Aiapbot image order ${order.taskId} is still unresolved with different inputs. Recover or resolve the existing image order before retrying with changed settings.`,
    );
  }
}

export async function canUseImageTail(input: {
  store: ProjectStore;
  project: ProjectMetadata;
  canvasId: string;
  node: CanvasNode;
  state?: { handoff?: string; source?: { id: string; relativePath: string }; sourceNode?: string };
  hasWorkflowRevision: boolean;
  hasOverrides: boolean;
  allowAiapbot: boolean;
}): Promise<boolean> {
  const { store, project, canvasId, node, state, hasWorkflowRevision, hasOverrides, allowAiapbot } = input;
  if (
    state?.handoff !== 'continue' || !state.source || !state.sourceNode || !hasWorkflowRevision || hasOverrides ||
    node.data.outputAssets?.length || node.data.takeHistory?.length || node.data.mode || node.data.prompt?.includes('data:')
  ) {
    return false;
  }
  const origin = (await store.readAssetIndex(project.rootDir))[state.source.relativePath];
  return Boolean(
    origin?.id === state.source.id && origin.source === 'generated' && origin.nodeId === state.sourceNode &&
    (origin.model?.startsWith('opendesign:') || (allowAiapbot && origin.model?.startsWith('lf/'))) &&
    origin.canvasId === canvasId,
  );
}

export async function prepareImageOrderGuard(input: {
  store: ProjectStore;
  project: ProjectMetadata;
  canvasId: string;
  nodeId: string;
  targetNode: CanvasNode;
  effectiveNode: CanvasNode;
  combinedPrompt: string;
  aspectRatio?: AspectRatio;
  imagePaths?: readonly string[];
  consistencyImagePaths?: readonly string[];
  nodeExecKey: string;
  guarded: boolean;
  receipt: ExecutionReceipt;
  state?: { handoff?: string; source?: { id: string; relativePath: string }; sourceNode?: string };
  hasWorkflowRevision: boolean;
  hasOverrides: boolean;
  allowAiapbot: boolean;
  validationError: (message: string) => Error;
}): Promise<{ plan: ImageOrderPlan; openOrder?: ImageOrder }> {
  const latest = await input.store.getProject(input.project.id);
  const openOrder = outstandingImageOrder(latest, input.canvasId, input.nodeId);
  const plan = buildImageOrderPlan({
    node: input.effectiveNode,
    combinedPrompt: input.combinedPrompt,
    aspectRatio: input.aspectRatio,
    imagePaths: input.imagePaths,
    consistencyImagePaths: input.consistencyImagePaths,
    nodeExecKey: input.nodeExecKey,
  });
  if (openOrder) {
    if (input.guarded) await input.receipt.check(openOrder.jobId ?? openOrder.id);
    const usesTailAtBatch0 = (openOrder.batchIdx ?? 0) === 0 && await canUseImageTail({
      store: input.store, project: input.project, canvasId: input.canvasId, node: input.targetNode,
      state: input.state, hasWorkflowRevision: input.hasWorkflowRevision,
      hasOverrides: input.hasOverrides, allowAiapbot: input.allowAiapbot,
    });
    assertOpenImageOrderCompatible({
      order: openOrder,
      providerId: input.effectiveNode.data.providerId,
      plan,
      usesTailAtBatch0,
      validationError: input.validationError,
    });
  }
  return { plan, openOrder };
}

type EventEmitter = (event: { type: string; projectId: string; canvasId?: string; payload: Record<string, unknown> }) => void;

export async function adoptImageOrderOwner(
  store: ProjectStore,
  emitEvent: EventEmitter,
  projectId: string,
  order: ImageOrder,
  jobId: string,
  completionDigest?: string,
): Promise<ImageOrder> {
  if (order.jobId === jobId && order.completionDigest === completionDigest) return order;
  const adopted: ImageOrder = { ...order, jobId, completionDigest, updatedAt: new Date().toISOString() };
  await persistImageOrder(store, emitEvent, projectId, adopted, true);
  return adopted;
}

export async function resolveBatchImageOrder(input: {
  store: ProjectStore;
  emitEvent: EventEmitter;
  projectId: string;
  canvasId: string;
  nodeId: string;
  providerId?: string;
  inputKey: string;
  batchIdx: number;
  useTail: boolean;
  adopt: boolean;
  jobId: string;
  completionDigest?: string;
}): Promise<ImageOrder | undefined> {
  if (input.providerId && input.providerId !== 'aiapbot') return undefined;
  if (input.useTail) return undefined;
  const latest = await input.store.getProject(input.projectId);
  const openImg = findOpenImageOrder(latest, input.canvasId, input.nodeId, input.inputKey, input.batchIdx);
  if (!openImg) return undefined;
  if (input.adopt) {
    return adoptImageOrderOwner(input.store, input.emitEvent, input.projectId, openImg, input.jobId, input.completionDigest);
  }
  return openImg;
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
    await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: order.status });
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
      if (nextStatus === 'succeeded' || nextStatus === 'failed') {
        await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: nextStatus });
      }
    });
    if (!outputs?.length) {
      if (state.status === 'failed') {
        await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: 'failed' });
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
    await ctx.providers.settleRecoveredOrder?.({ opId: order.billingOpId, taskId: order.taskId, status: 'saved' });
    return { status: 'saved', canvas };
  } finally {
    ctx.activeNodeJobs.delete(key);
  }
}
