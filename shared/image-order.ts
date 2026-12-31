import type { AspectRatio } from './types.ts';

export interface ImageOrder {
  id: string;
  jobId?: string;
  taskId: string;
  canvasId: string;
  nodeId: string;
  providerId: 'aiapbot';
  modelId: string;
  accountHash: string;
  completionDigest?: string;
  billingOpId?: string;
  inputKey: string;
  prompt?: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  mode?: string;
  batchIdx?: number;
  status: 'pending' | 'succeeded' | 'saved' | 'failed';
  waitTimedOut?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ImageReceipt = Pick<ImageOrder, 'taskId' | 'accountHash' | 'modelId' | 'status' | 'waitTimedOut'>;

export function clientImageOrders(orders: readonly ImageOrder[]) {
  return orders.map(({ id, jobId, taskId, canvasId, nodeId, providerId, modelId, inputKey, aspectRatio, resolution, mode, batchIdx, status, waitTimedOut, createdAt, updatedAt }) =>
    ({ id, jobId, taskId, canvasId, nodeId, providerId, modelId, inputKey, aspectRatio, resolution, mode, batchIdx, status, waitTimedOut, createdAt, updatedAt }));
}

export function mergeImageOrder(orders: readonly ImageOrder[], order: ImageOrder, replaceOwner = false): { changed: boolean; orders: ImageOrder[] } {
  const index = orders.findIndex(o =>
    o.taskId === order.taskId && o.accountHash === order.accountHash
    && o.canvasId === order.canvasId && o.nodeId === order.nodeId && (o.batchIdx ?? 0) === (order.batchIdx ?? 0));
  const previous = orders[index];
  if (previous?.status === 'saved' || previous?.status === 'failed' || (previous?.status === 'succeeded' && order.status === 'pending' && !replaceOwner)) {
    return { changed: false, orders: [...orders] };
  }
  if (previous && previous.id !== order.id) throw new Error('Image order already recorded.');
  const next = [...orders];
  if (previous) {
    next[index] = previous.status === 'succeeded' && order.status === 'pending'
      ? { ...previous, jobId: order.jobId ?? previous.jobId, completionDigest: order.completionDigest ?? previous.completionDigest, billingOpId: previous.billingOpId ?? order.billingOpId, updatedAt: new Date().toISOString() }
      : {
          ...order,
          jobId: replaceOwner ? (order.jobId ?? previous.jobId) : (previous.jobId ?? order.jobId),
          completionDigest: replaceOwner ? (order.completionDigest ?? previous.completionDigest) : (previous.completionDigest ?? order.completionDigest),
          billingOpId: previous.billingOpId ?? order.billingOpId,
          prompt: order.prompt ?? previous.prompt,
          waitTimedOut: order.waitTimedOut ?? previous.waitTimedOut,
          createdAt: previous.createdAt,
          updatedAt: new Date().toISOString(),
        };
  } else {
    next.push({ ...order, updatedAt: new Date().toISOString() });
  }
  return { changed: true, orders: next };
}

export function outstandingImageOrder(
  project: { imageOrders?: readonly ImageOrder[] } | undefined,
  canvasId: string,
  nodeId: string,
) {
  return project?.imageOrders?.findLast(
    order => order.canvasId === canvasId && order.nodeId === nodeId && ((order.status === 'pending' && Boolean(order.waitTimedOut)) || order.status === 'succeeded'),
  );
}

export function recoveringImageJobId(
  project: { imageOrders?: readonly ImageOrder[] } | undefined,
  canvasId: string,
  nodeId: string,
) {
  const order = outstandingImageOrder(project, canvasId, nodeId);
  return order ? (order.jobId ?? order.id) : undefined;
}

export function findOpenImageOrder(
  project: { imageOrders?: readonly ImageOrder[] } | undefined,
  canvasId: string,
  nodeId: string,
  inputKey: string,
  batchIdx?: number,
) {
  return project?.imageOrders?.findLast(
    order =>
      order.canvasId === canvasId &&
      order.nodeId === nodeId &&
      order.inputKey === inputKey &&
      (order.batchIdx ?? 0) === (batchIdx ?? 0) &&
      (order.status === 'pending' || order.status === 'succeeded'),
  );
}
