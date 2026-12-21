import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clientImageOrders,
  findOpenImageOrder,
  mergeImageOrder,
  outstandingImageOrder,
  type ImageOrder,
} from '../shared/image-order.ts';

const STATUSES: readonly ImageOrder['status'][] = ['pending', 'succeeded', 'saved', 'failed'];

function makeOrder(overrides: Partial<ImageOrder> = {}): ImageOrder {
  return {
    id: 'ord-1',
    jobId: 'job-1',
    taskId: 'task-1',
    canvasId: 'canvas-1',
    nodeId: 'node-1',
    providerId: 'aiapbot',
    modelId: 'lf/minimax-h3-image-pro',
    accountHash: 'acct-1',
    completionDigest: 'digest-1',
    inputKey: 'input-1',
    prompt: 'secret prompt',
    aspectRatio: '16:9',
    resolution: '1K',
    mode: 't2i',
    batchIdx: 0,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('mergeImageOrder enforces full status x replaceOwner x idMatch x waitTimedOut matrix', () => {
  for (const nextStatus of STATUSES) {
    for (const replaceOwner of [false, true]) {
      for (const nextWait of [undefined, true] as const) {
        const incoming = makeOrder({
          status: nextStatus,
          jobId: 'job-2',
          completionDigest: 'digest-2',
          waitTimedOut: nextWait,
          createdAt: '2026-02-01T00:00:00.000Z',
        });
        const inserted = mergeImageOrder([], incoming, replaceOwner);
        assert.equal(inserted.changed, true);
        assert.equal(inserted.orders.length, 1);
        assert.equal(inserted.orders[0]?.status, nextStatus);
        assert.equal(inserted.orders[0]?.jobId, 'job-2');
        assert.equal(inserted.orders[0]?.completionDigest, 'digest-2');
        assert.equal(inserted.orders[0]?.waitTimedOut, nextWait);
      }
    }
  }

  for (const prevStatus of STATUSES) {
    for (const nextStatus of STATUSES) {
      for (const replaceOwner of [false, true]) {
        for (const idMatch of [true, false]) {
          for (const prevWait of [undefined, true] as const) {
            for (const nextWait of [undefined, true] as const) {
              const previous = makeOrder({
                id: 'ord-1',
                jobId: 'job-1',
                completionDigest: 'digest-1',
                prompt: 'old prompt',
                aspectRatio: '16:9',
                resolution: '1K',
                mode: 't2i',
                status: prevStatus,
                waitTimedOut: prevWait,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:05.000Z',
              });
              const incoming = makeOrder({
                id: idMatch ? 'ord-1' : 'ord-2',
                jobId: 'job-2',
                completionDigest: 'digest-2',
                prompt: undefined,
                aspectRatio: '1:1',
                resolution: '2K',
                mode: 'i2i',
                status: nextStatus,
                waitTimedOut: nextWait,
                createdAt: '2026-02-01T00:00:00.000Z',
              });

              const immutable =
                prevStatus === 'saved' ||
                prevStatus === 'failed' ||
                (prevStatus === 'succeeded' && nextStatus === 'pending' && !replaceOwner);
              if (immutable) {
                const res = mergeImageOrder([previous], incoming, replaceOwner);
                assert.equal(res.changed, false);
                assert.deepEqual(res.orders, [previous]);
                continue;
              }

              if (!idMatch) {
                assert.throws(
                  () => mergeImageOrder([previous], incoming, replaceOwner),
                  /Image order already recorded/,
                );
                continue;
              }

              const res = mergeImageOrder([previous], incoming, replaceOwner);
              assert.equal(res.changed, true);
              assert.equal(res.orders.length, 1);
              const merged = res.orders[0]!;
              assert.equal(merged.createdAt, previous.createdAt);
              assert.equal(merged.prompt, previous.prompt);
              assert.equal(merged.jobId, replaceOwner ? 'job-2' : 'job-1');
              assert.equal(merged.completionDigest, replaceOwner ? 'digest-2' : 'digest-1');

              if (prevStatus === 'succeeded' && nextStatus === 'pending') {
                assert.equal(merged.status, 'succeeded');
                assert.equal(merged.waitTimedOut, prevWait);
                assert.equal(merged.aspectRatio, '16:9');
                assert.equal(merged.resolution, '1K');
                assert.equal(merged.mode, 't2i');
              } else {
                assert.equal(merged.status, nextStatus);
                assert.equal(merged.waitTimedOut, nextWait ?? prevWait);
                assert.equal(merged.aspectRatio, '1:1');
                assert.equal(merged.resolution, '2K');
                assert.equal(merged.mode, 'i2i');
              }
            }
          }
        }
      }
    }
  }
});

test('mergeImageOrder keeps previous jobId and completionDigest when incoming owner fields are omitted', () => {
  const previous = makeOrder({ status: 'succeeded', jobId: 'job-old', completionDigest: 'dig-old' });
  const incoming = makeOrder({ status: 'pending', jobId: undefined, completionDigest: undefined });
  const adopted = mergeImageOrder([previous], incoming, true);
  assert.equal(adopted.changed, true);
  assert.equal(adopted.orders[0]?.status, 'succeeded');
  assert.equal(adopted.orders[0]?.jobId, 'job-old');
  assert.equal(adopted.orders[0]?.completionDigest, 'dig-old');
});

test('mergeImageOrder isolates entries by taskId, accountHash, canvasId, nodeId, and batchIdx', () => {
  const base = makeOrder({ id: 'ord-base', batchIdx: undefined });
  const sameSlot = mergeImageOrder([base], makeOrder({ id: 'ord-base', batchIdx: 0, status: 'succeeded' }));
  assert.equal(sameSlot.changed, true);
  assert.equal(sameSlot.orders.length, 1);
  assert.equal(sameSlot.orders[0]?.status, 'succeeded');

  const variants: ImageOrder[] = [
    makeOrder({ id: 'ord-task', taskId: 'task-2' }),
    makeOrder({ id: 'ord-acct', accountHash: 'acct-2' }),
    makeOrder({ id: 'ord-canvas', canvasId: 'canvas-2' }),
    makeOrder({ id: 'ord-node', nodeId: 'node-2' }),
    makeOrder({ id: 'ord-batch', batchIdx: 1 }),
  ];
  let orders: ImageOrder[] = [base];
  for (const variant of variants) {
    const res = mergeImageOrder(orders, variant);
    assert.equal(res.changed, true);
    orders = res.orders;
  }
  assert.equal(orders.length, 1 + variants.length);
});

test('outstandingImageOrder and findOpenImageOrder ignore non-recoverable trailing entries', () => {
  const pendingNoTimeout = makeOrder({ id: 'p-live', taskId: 't0', status: 'pending', waitTimedOut: undefined });
  const pendingTimeout = makeOrder({ id: 'p-wait', taskId: 't1', status: 'pending', waitTimedOut: true });
  const succeeded = makeOrder({ id: 's-ok', taskId: 't2', status: 'succeeded', batchIdx: undefined });
  const saved = makeOrder({ id: 'saved', taskId: 't3', status: 'saved' });
  const failed = makeOrder({ id: 'failed', taskId: 't4', status: 'failed' });
  const otherNode = makeOrder({ id: 'other', taskId: 't5', nodeId: 'node-2', status: 'succeeded' });

  assert.equal(
    outstandingImageOrder({ imageOrders: [pendingTimeout, saved, failed, pendingNoTimeout, otherNode] }, 'canvas-1', 'node-1')?.id,
    'p-wait',
  );
  assert.equal(
    outstandingImageOrder({ imageOrders: [pendingTimeout, succeeded, saved, failed] }, 'canvas-1', 'node-1')?.id,
    's-ok',
  );
  assert.equal(outstandingImageOrder({ imageOrders: [pendingNoTimeout, saved, failed] }, 'canvas-1', 'node-1'), undefined);
  assert.equal(outstandingImageOrder(undefined, 'canvas-1', 'node-1'), undefined);

  assert.equal(
    findOpenImageOrder({ imageOrders: [pendingNoTimeout, succeeded, saved, failed] }, 'canvas-1', 'node-1', 'input-1', 0)?.id,
    's-ok',
  );
  assert.equal(
    findOpenImageOrder({ imageOrders: [pendingNoTimeout, saved, failed] }, 'canvas-1', 'node-1', 'input-1', undefined)?.id,
    'p-live',
  );
  assert.equal(
    findOpenImageOrder({ imageOrders: [succeeded] }, 'canvas-1', 'node-1', 'input-other', 0),
    undefined,
  );
  assert.equal(
    findOpenImageOrder({ imageOrders: [succeeded] }, 'canvas-1', 'node-1', 'input-1', 1),
    undefined,
  );
});

test('clientImageOrders strips accountHash, completionDigest, and prompt', () => {
  const projected = clientImageOrders([makeOrder({ waitTimedOut: true })]);
  assert.equal(projected.length, 1);
  assert.equal('accountHash' in projected[0]!, false);
  assert.equal('completionDigest' in projected[0]!, false);
  assert.equal('prompt' in projected[0]!, false);
  assert.equal(projected[0]?.id, 'ord-1');
  assert.equal(projected[0]?.waitTimedOut, true);
});
