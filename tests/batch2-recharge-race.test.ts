import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { deriveDesktopOperationId, rechargeRoutes } from '../server/recharge.ts';
import { OPENDESIGN_API_URL } from '../server/providers/opendesign.ts';

interface StoredOrder {
  workspaceId: string;
  operationId: string;
  clientOperationId: string;
  amountUsd: string;
  expectedBonusCents?: number;
  status: 'open' | 'cancelled';
}

interface WalFile {
  entries: Array<{
    workspaceId: string;
    operationId: string;
    clientOperationId?: string;
    amountUsd?: number;
    expectedBonusCents?: number;
  }>;
}

interface FakeUpstreamOptions {
  pendingStorePath: string;
  createDelayMs?: number;
  onCreate?: (
    wsId: string,
    body: { amountUsd: string; clientOperationId: string; expectedBonusCents?: number },
    attempt: number,
  ) => Promise<Response | null>;
  onCancel?: (wsId: string, targetOpId: string) => Promise<void> | void;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function startFakeWalletHarness(t: TestContext, options: FakeUpstreamOptions) {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), 'opentv-recharge-race-home-'));
  t.after(() => rm(tempHome, { recursive: true, force: true }));
  t.mock.property(process, 'env', {
    HOME: tempHome,
    USERPROFILE: tempHome,
    CLAUDE_CONFIG_DIR: path.join(tempHome, '.claude'),
    OPENTV_HOME: path.join(tempHome, '.opentv'),
    OPENTV_CONFIG_PATH: path.join(tempHome, 'config.json'),
    OPENTV_PROJECTS_DIR: path.join(tempHome, 'projects'),
    OPENTV_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
  });

  const orders = new Map<string, StoredOrder>();
  const events: string[] = [];
  const cancelledTargets: Array<{ wsId: string; operationId: string; walAtCancel: WalFile | null }> = [];
  const createClientOps: Array<{ wsId: string; clientOperationId: string; amountUsd: string; expectedBonusCents?: number }> = [];
  const inFlightByWs = new Map<string, number>();
  const maxInFlightByWs = new Map<string, number>();
  let globalInFlight = 0;
  let globalMaxInFlight = 0;
  let createCalls = 0;

  const readWal = async (): Promise<WalFile | null> => {
    try {
      return JSON.parse(await readFile(options.pendingStorePath, 'utf8')) as WalFile;
    } catch {
      // fail-open: WAL file does not exist yet or was cleared.
      return null;
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      if (pathname.endsWith('/current') && req.method === 'GET') {
        const auth = req.headers.authorization ?? '';
        const wsId = auth.startsWith('Bearer ws:') ? auth.slice('Bearer ws:'.length) : 'ws-a';
        sendJson(res, 200, {
          workspaceId: wsId,
          activeWorkspaceId: wsId,
          workspaceMemberId: 'member-1',
          workspaceName: `Team ${wsId}`,
          role: 'owner',
          lifecycleState: 'active',
          permissions: { canManageBilling: true },
        });
        return;
      }

      const snapshotMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/billing\/snapshot$/);
      if (snapshotMatch && req.method === 'GET') {
        const wsId = decodeURIComponent(snapshotMatch[1]);
        sendJson(res, 200, {
          workspaceId: wsId,
          activeWorkspaceId: wsId,
          workspaceMemberId: 'member-1',
          workspaceName: `Team ${wsId}`,
          role: 'owner',
          lifecycleState: 'active',
          plan: { tier: 'free' },
          permissions: { canManageBilling: true, canRecharge: true },
          apiWallet: { enabled: true, balanceUsd: '10.0000' },
        });
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/billing\/desktop-recharges\/([^/]+)\/cancel$/);
      if (cancelMatch && req.method === 'POST') {
        const wsId = decodeURIComponent(cancelMatch[1]);
        const targetOpId = decodeURIComponent(cancelMatch[2]);
        const walAtCancel = await readWal();
        cancelledTargets.push({ wsId, operationId: targetOpId, walAtCancel });
        events.push(`cancel:${wsId}:${targetOpId}`);
        await options.onCancel?.(wsId, targetOpId);
        const existing = orders.get(targetOpId);
        if (existing) existing.status = 'cancelled';
        sendJson(res, 200, { status: 'cancelled' });
        return;
      }

      const createMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/billing\/desktop-recharges$/);
      if (createMatch && req.method === 'POST') {
        const wsId = decodeURIComponent(createMatch[1]);
        const rawBody = await readJsonBody(req);
        const body = {
          amountUsd: String(rawBody.amountUsd),
          clientOperationId: String(rawBody.clientOperationId),
          ...(typeof rawBody.expectedBonusCents === 'number' ? { expectedBonusCents: rawBody.expectedBonusCents } : {}),
        };
        createCalls += 1;
        const attempt = createCalls;
        createClientOps.push({ wsId, ...body });

        const wsFlight = (inFlightByWs.get(wsId) ?? 0) + 1;
        inFlightByWs.set(wsId, wsFlight);
        maxInFlightByWs.set(wsId, Math.max(maxInFlightByWs.get(wsId) ?? 0, wsFlight));
        globalInFlight += 1;
        globalMaxInFlight = Math.max(globalMaxInFlight, globalInFlight);

        const opId = deriveDesktopOperationId(wsId, body.clientOperationId);
        events.push(`create:start:${wsId}:${opId}:${body.amountUsd}`);
        try {
          if (options.createDelayMs && options.createDelayMs > 0) {
            await delay(options.createDelayMs);
          }
          const custom = await options.onCreate?.(wsId, body, attempt);
          if (custom) {
            const payload = await custom.text();
            const contentType = custom.headers.get('content-type') ?? 'application/json';
            res.writeHead(custom.status, { 'Content-Type': contentType });
            res.end(payload);
            return;
          }
          if (!orders.has(opId)) {
            orders.set(opId, {
              workspaceId: wsId,
              operationId: opId,
              clientOperationId: body.clientOperationId,
              amountUsd: body.amountUsd,
              expectedBonusCents: body.expectedBonusCents,
              status: 'open',
            });
          }
          sendJson(res, 200, {
            operation: { operationId: opId },
            checkoutUrl: `https://checkout.stripe.com/c/pay/cs_${wsId}_${opId.slice(0, 8)}`,
          });
        } finally {
          events.push(`create:end:${wsId}:${opId}:${body.amountUsd}`);
          const nextWsFlight = (inFlightByWs.get(wsId) ?? 1) - 1;
          inFlightByWs.set(wsId, nextWsFlight);
          globalInFlight -= 1;
        }
        return;
      }

      sendJson(res, 404, { error: 'unexpected_route', pathname });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'server_error' });
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const upstreamBase = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const originalUrl = input instanceof Request ? input.url : String(input);
    const parsed = new URL(originalUrl);
    if (originalUrl.startsWith(OPENDESIGN_API_URL)) {
      const targetUrl = `${upstreamBase}${parsed.pathname}${parsed.search}`;
      if (input instanceof Request) {
        return realFetch(targetUrl, {
          method: input.method,
          headers: input.headers,
          body: input.method === 'GET' || input.method === 'HEAD' ? undefined : await input.text(),
          signal: input.signal,
        });
      }
      return realFetch(targetUrl, init);
    }
    throw new Error(`Blocked unexpected outbound fetch in offline test: ${originalUrl}`);
  });

  const makeRoutes = (defaultWorkspaceId = 'ws-a') => rechargeRoutes(
    async () => ({ signedIn: true, accountScope: `scope-${defaultWorkspaceId}`, workspaceId: defaultWorkspaceId, userId: 'user-1' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: `ws:${defaultWorkspaceId}`, userId: 'user-1' }),
    async () => 'direct',
    { pendingStorePath: options.pendingStorePath },
  );

  return {
    orders,
    events,
    cancelledTargets,
    createClientOps,
    maxInFlightByWs,
    getGlobalMaxInFlight: () => globalMaxInFlight,
    readWal,
    makeRoutes,
  };
}

test('batch2 recharge race: concurrent same-selection POSTs without clientOperationId serialize and reuse 1 order', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch2-recharge-same-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const harness = await startFakeWalletHarness(t, { pendingStorePath, createDelayMs: 60 });
  const app = harness.makeRoutes('ws-a');
  const headers = { 'X-OpenTV-Account-Scope': 'scope-ws-a', 'Content-Type': 'application/json' };
  const payload = JSON.stringify({ workspaceId: 'ws-a', amountUsd: 20, expectedBonusCents: 0 });

  const [res1, res2] = await Promise.all([
    app.request('/recharge', { method: 'POST', headers, body: payload }),
    app.request('/recharge', { method: 'POST', headers, body: payload }),
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const body1 = await res1.json() as { mode: string; operationId: string; checkoutUrl: string };
  const body2 = await res2.json() as { mode: string; operationId: string; checkoutUrl: string };

  assert.equal(harness.maxInFlightByWs.get('ws-a'), 1);
  assert.equal(body1.mode, 'direct');
  assert.equal(body2.mode, 'direct');
  assert.equal(body1.operationId, body2.operationId);
  assert.equal(harness.orders.size, 1);
  assert.equal(harness.cancelledTargets.length, 0);
  assert.equal(harness.createClientOps.length, 2);
  assert.equal(harness.createClientOps[0]?.clientOperationId, harness.createClientOps[1]?.clientOperationId);

  const wal = await harness.readWal();
  assert.equal(wal?.entries.length, 1);
  assert.equal(wal?.entries[0]?.operationId, body1.operationId);
  assert.equal(wal?.entries[0]?.clientOperationId, harness.createClientOps[0]?.clientOperationId);
});

test('batch2 recharge race: concurrent different-selection POSTs without clientOperationId cancel opA strictly after WAL commit before creating opB', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch2-recharge-diff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const harness = await startFakeWalletHarness(t, { pendingStorePath, createDelayMs: 60 });
  const app = harness.makeRoutes('ws-a');
  const headers = { 'X-OpenTV-Account-Scope': 'scope-ws-a', 'Content-Type': 'application/json' };

  const [res1, res2] = await Promise.all([
    app.request('/recharge', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws-a', amountUsd: 20, expectedBonusCents: 0 }),
    }),
    app.request('/recharge', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws-a', amountUsd: 40, expectedBonusCents: 500 }),
    }),
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const body1 = await res1.json() as { operationId: string };
  const body2 = await res2.json() as { operationId: string };

  assert.equal(harness.maxInFlightByWs.get('ws-a'), 1);
  assert.notEqual(body1.operationId, body2.operationId);
  assert.equal(harness.createClientOps.length, 2);

  // Either $20 or $40 may acquire the lock first; whichever wins must commit to WAL before the other cancels it.
  const firstCall = harness.createClientOps[0]!;
  const secondCall = harness.createClientOps[1]!;
  const firstOpId = deriveDesktopOperationId('ws-a', firstCall.clientOperationId);
  const secondOpId = deriveDesktopOperationId('ws-a', secondCall.clientOperationId);
  assert.deepEqual(new Set([firstOpId, secondOpId]), new Set([body1.operationId, body2.operationId]));
  assert.deepEqual(new Set([firstCall.amountUsd, secondCall.amountUsd]), new Set(['20', '40']));

  assert.equal(harness.cancelledTargets.length, 1);
  assert.equal(harness.cancelledTargets[0]?.operationId, firstOpId);
  // Proof: firstOpId had already been committed to WAL on disk before cancel(firstOpId) was sent.
  assert.equal(harness.cancelledTargets[0]?.walAtCancel?.entries[0]?.operationId, firstOpId);
  assert.equal(harness.cancelledTargets[0]?.walAtCancel?.entries[0]?.amountUsd, Number(firstCall.amountUsd));

  // Strict ordering: create:start(first) -> create:end(first) -> cancel(first) -> create:start(second) -> create:end(second).
  assert.deepEqual(harness.events, [
    `create:start:ws-a:${firstOpId}:${firstCall.amountUsd}`,
    `create:end:ws-a:${firstOpId}:${firstCall.amountUsd}`,
    `cancel:ws-a:${firstOpId}`,
    `create:start:ws-a:${secondOpId}:${secondCall.amountUsd}`,
    `create:end:ws-a:${secondOpId}:${secondCall.amountUsd}`,
  ]);

  const openOrders = [...harness.orders.values()].filter(order => order.status === 'open');
  assert.equal(openOrders.length, 1);
  assert.equal(openOrders[0]?.operationId, secondOpId);
  assert.equal(openOrders[0]?.amountUsd, secondCall.amountUsd);

  const wal = await harness.readWal();
  assert.equal(wal?.entries[0]?.operationId, secondOpId);
  assert.equal(wal?.entries[0]?.amountUsd, Number(secondCall.amountUsd));
  assert.equal(wal?.entries[0]?.expectedBonusCents, secondCall.expectedBonusCents);
});

test('batch2 recharge race: lock releases cleanly after errors and does not deadlock or serialize distinct workspaces', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch2-recharge-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const wsXEnteredCreate = Promise.withResolvers<void>();
  const bothEnteredCreate = Promise.withResolvers<void>();
  const enteredCrossWs = new Set<string>();
  let barrierTimer: ReturnType<typeof setTimeout> | undefined;
  const harness = await startFakeWalletHarness(t, {
    pendingStorePath,
    createDelayMs: 40,
    onCreate: async (wsId, _body, attempt) => {
      if (attempt === 1) return Response.json({ error: 'internal_error' }, { status: 500 });
      if (attempt === 2) return Response.json({ error: 'invalid_selection' }, { status: 400 });
      if (wsId === 'ws-x' || wsId === 'ws-y') {
        enteredCrossWs.add(wsId);
        if (wsId === 'ws-x') wsXEnteredCreate.resolve();
        if (enteredCrossWs.size === 2) {
          if (barrierTimer) clearTimeout(barrierTimer);
          bothEnteredCreate.resolve();
        } else {
          // Rendezvous barrier: wait for the peer workspace to enter /create simultaneously (fails fast on global lock).
          await bothEnteredCreate.promise;
        }
      }
      return null;
    },
  });

  const appA = harness.makeRoutes('ws-a');
  const headersA = { 'X-OpenTV-Account-Scope': 'scope-ws-a', 'Content-Type': 'application/json' };
  const payloadA = JSON.stringify({ workspaceId: 'ws-a', amountUsd: 20 });

  // Concurrent failing requests must release the mutex in finally so subsequent calls succeed.
  const [fail1, fail2] = await Promise.all([
    appA.request('/recharge', { method: 'POST', headers: headersA, body: payloadA }),
    appA.request('/recharge', { method: 'POST', headers: headersA, body: payloadA }),
  ]);
  assert.deepEqual([fail1.status, fail2.status].sort((a, b) => a - b), [400, 502]);
  assert.equal(harness.maxInFlightByWs.get('ws-a'), 1);

  const recovered = await appA.request('/recharge', { method: 'POST', headers: headersA, body: payloadA });
  assert.equal(recovered.status, 200);
  const recoveredBody = await recovered.json() as { operationId: string };
  assert.ok(recoveredBody.operationId);

  // Distinct workspaces must not block each other on a shared global lock.
  let activeWorkspace = 'ws-x';
  const sharedApp = rechargeRoutes(
    async () => {
      const ws = activeWorkspace;
      return { signedIn: true, accountScope: `scope-${ws}`, workspaceId: ws, userId: `user-${ws}` };
    },
    async (scope) => ({ apiUrl: OPENDESIGN_API_URL, token: `ws:${scope.slice(6)}`, userId: `user-${scope.slice(6)}` }),
    async () => 'direct',
    { pendingStorePath },
  );

  barrierTimer = setTimeout(() => {
    bothEnteredCreate.reject(new Error('Timed out waiting for ws-x and ws-y to overlap inside /create'));
  }, 2_000);
  t.after(() => clearTimeout(barrierTimer));

  const reqX = sharedApp.request('/recharge', {
    method: 'POST',
    headers: { 'X-OpenTV-Account-Scope': 'scope-ws-x', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws-x', amountUsd: 20 }),
  });
  await Promise.race([wsXEnteredCreate.promise, bothEnteredCreate.promise]);
  activeWorkspace = 'ws-y';
  const reqY = sharedApp.request('/recharge', {
    method: 'POST',
    headers: { 'X-OpenTV-Account-Scope': 'scope-ws-y', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws-y', amountUsd: 20 }),
  });
  const [resX, resY] = await Promise.all([reqX, reqY]);
  clearTimeout(barrierTimer);
  assert.equal(resX.status, 200);
  assert.equal(resY.status, 200);
  assert.equal(harness.maxInFlightByWs.get('ws-x'), 1);
  assert.equal(harness.maxInFlightByWs.get('ws-y'), 1);
  assert.equal(harness.getGlobalMaxInFlight(), 2);
});

test('batch2 recharge race: concurrent POST waits through clientOperationId rotation after terminal_unpaid and reuses rotated ID', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch2-recharge-rotate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const deadOpId = '11111111-2222-4333-8444-555555555599';
  const harness = await startFakeWalletHarness(t, {
    pendingStorePath,
    createDelayMs: 40,
    onCreate: async (_wsId, _body, attempt) => {
      if (attempt === 1) {
        return Response.json(
          { error: 'billing_unavailable', operation: { operationId: deadOpId, paymentStatus: 'failed', entitlementStatus: 'not_started' } },
          { status: 503 },
        );
      }
      return null;
    },
  });

  const app = harness.makeRoutes('ws-a');
  const headers = { 'X-OpenTV-Account-Scope': 'scope-ws-a', 'Content-Type': 'application/json' };
  const payload = JSON.stringify({ workspaceId: 'ws-a', amountUsd: 20, expectedBonusCents: 0 });

  const [res1, res2] = await Promise.all([
    app.request('/recharge', { method: 'POST', headers, body: payload }),
    app.request('/recharge', { method: 'POST', headers, body: payload }),
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const body1 = await res1.json() as { operationId: string };
  const body2 = await res2.json() as { operationId: string };

  assert.equal(harness.maxInFlightByWs.get('ws-a'), 1);
  assert.equal(harness.createClientOps.length, 3);
  const rotatedClientOp = harness.createClientOps[1]?.clientOperationId;
  assert.notEqual(rotatedClientOp, harness.createClientOps[0]?.clientOperationId);
  assert.equal(harness.createClientOps[2]?.clientOperationId, rotatedClientOp);
  assert.equal(body1.operationId, body2.operationId);
  assert.equal(harness.orders.size, 1);
  assert.deepEqual(harness.cancelledTargets.map(c => c.operationId), [deadOpId]);
});
