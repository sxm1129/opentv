import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { sessionCookieName } from '../cloud/auth/service.ts';
import { QuotaError } from '../cloud/billing/ledger.ts';
import { loadCloudConfig } from '../cloud/config.ts';
import type { PgPool } from '../cloud/db.ts';
import { createCloudGateway } from '../cloud/entry.ts';
import { createCloudLogger } from '../cloud/logger.ts';
import type { S3Client } from '../cloud/storage/s3-client.ts';
import type { CloudProviderHooks } from '../server/cloud-contracts.ts';
import { eventBus } from '../server/events.ts';
import { handleMcpHttp } from '../server/mcp/http.ts';
import type { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createServer } from './fixtures/server.ts';

const LOOPBACK_PEER = { remoteAddress: '127.0.0.1', localPort: 43210 };

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b10-wire-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

interface AbortListenerEntry {
  target: AbortSignal;
  listener: EventListenerOrEventListenerObject;
}

function trackedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const active = new Map<EventListenerOrEventListenerObject, AddEventListenerOptions | boolean | undefined>();
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ) => {
    if (!listener) return;
    if (type === 'abort') active.set(listener, options);
    origAdd(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ) => {
    if (!listener) return;
    if (type === 'abort') active.delete(listener);
    origRemove(type, listener, options);
  };
  return { controller, signal, active };
}

async function withTrackedAbortListeners<T>(
  fn: (snapshot: () => AbortListenerEntry[]) => Promise<T>,
): Promise<T> {
  const origAdd = AbortSignal.prototype.addEventListener;
  const origRemove = AbortSignal.prototype.removeEventListener;
  const entries = new Map<AbortSignal, Set<EventListenerOrEventListenerObject>>();
  const record = (target: AbortSignal, listener: EventListenerOrEventListenerObject) => {
    let set = entries.get(target);
    if (!set) {
      set = new Set();
      entries.set(target, set);
    }
    set.add(listener);
  };
  const drop = (target: AbortSignal, listener: EventListenerOrEventListenerObject) => {
    const set = entries.get(target);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) entries.delete(target);
  };
  AbortSignal.prototype.addEventListener = function addTracked(
    this: AbortSignal,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ) {
    if (!listener) return;
    if (type === 'abort') record(this, listener);
    return origAdd.call(this, type, listener, options);
  };
  AbortSignal.prototype.removeEventListener = function removeTracked(
    this: AbortSignal,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ) {
    if (!listener) return;
    if (type === 'abort') drop(this, listener);
    return origRemove.call(this, type, listener, options);
  };
  const snapshot = (): AbortListenerEntry[] => {
    const out: AbortListenerEntry[] = [];
    for (const [target, set] of entries) {
      for (const listener of set) out.push({ target, listener });
    }
    return out;
  };
  try {
    return await fn(snapshot);
  } finally {
    AbortSignal.prototype.addEventListener = origAdd;
    AbortSignal.prototype.removeEventListener = origRemove;
  }
}

async function readFirstChunk(stream: ReadableStream<Uint8Array>): Promise<{
  reader: ReadableStreamDefaultReader<Uint8Array>;
  text: string;
}> {
  const reader = stream.getReader();
  const { value, done } = await reader.read();
  assert.equal(done, false, 'expected initial SSE chunk before stream close');
  return { reader, text: new TextDecoder().decode(value) };
}

test('server /api/events SSE detaches abort listeners and unsubscribes on stream cancel', async (t) => {
  const dir = await tempDir(t);
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(() => server.close());

  const baseSubscribers = eventBus.subscriberCount;
  await withTrackedAbortListeners(async (snapshot) => {
    const before = snapshot().length;
    const res = await server.app.request('/api/events');
    assert.equal(res.status, 200);
    assert.ok(res.body);

    const { reader, text } = await readFirstChunk(res.body);
    try {
      assert.match(text, /event:\s*connected/);
      assert.equal(eventBus.subscriberCount, baseSubscribers + 1);
      assert.equal(snapshot().length - before, 2, 'expected client and shutdown abort listeners');
    } finally {
      await reader.cancel();
    }
    assert.equal(eventBus.subscriberCount, baseSubscribers);
    assert.equal(snapshot().length - before, 0, 'expected both abort listeners detached on cancel');
  });

  // Emitting after cancel must remain safe and leave subscriber count unchanged.
  eventBus.emitType('project:updated', { payload: { ok: true } });
  assert.equal(eventBus.subscriberCount, baseSubscribers);
});

test('server agent session SSE stream detaches abort listeners on stream cancel', async (t) => {
  const dir = await tempDir(t);
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(() => server.close());

  const { project } = await server.store.createProject({ name: 'SSE Session Test' });
  const session = await server.agentRuntime.createSession(project.id, {});

  await withTrackedAbortListeners(async (snapshot) => {
    const before = snapshot().length;
    const res = await server.app.request(`/api/projects/${project.id}/agent/sessions/${session.id}/events`);
    assert.equal(res.status, 200);
    assert.ok(res.body);

    const { reader, text } = await readFirstChunk(res.body);
    try {
      assert.match(text, /event:\s*snapshot/);
      assert.equal(snapshot().length - before, 2, 'expected client and shutdown abort listeners');
    } finally {
      await reader.cancel();
    }
    assert.equal(snapshot().length - before, 0, 'expected both abort listeners detached on cancel');
  });
});

test('MCP GET /mcp SSE stream detaches abort and shutdown listeners on stream cancel', async () => {
  const shutdown = trackedSignal();
  const client = trackedSignal();
  const req = new Request('http://127.0.0.1:43210/mcp', {
    method: 'GET',
    headers: { host: '127.0.0.1:43210', accept: 'text/event-stream' },
    signal: client.signal,
  });

  await withTrackedAbortListeners(async (snapshot) => {
    const before = snapshot().length;
    const res = await handleMcpHttp(req, {
      peer: LOOPBACK_PEER,
      store: {} as ProjectStore,
      executor: {} as WorkflowExecutor,
      providers: {} as ProviderService,
      eventsShutdown: shutdown.signal,
    });
    assert.equal(res.status, 200);
    assert.ok(res.body);

    const { reader, text } = await readFirstChunk(res.body);
    try {
      assert.match(text, /event:\s*ready/);
      assert.equal(shutdown.active.size, 1, 'expected eventsShutdown abort listener');
      // shutdown.signal was wrapped before withTrackedAbortListeners, so snapshot() counts req.signal.
      assert.equal(snapshot().length - before, 1, 'expected req.signal abort listener');
    } finally {
      await reader.cancel();
    }
    assert.equal(shutdown.active.size, 0, 'expected eventsShutdown listener detached before abort');
    assert.equal(snapshot().length - before, 0, 'expected req.signal listener detached on cancel');
  });

  shutdown.controller.abort();
  client.controller.abort();
});

test('hosted mode rejects GET/POST diagnostics export across api prefixes', async (t) => {
  const dir = await tempDir(t);
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    enableWatcher: false,
    tracking: { spmA: null },
    canAccessProject: () => true,
    trustedOrigins: ['https://studio.example'],
  });
  t.after(() => server.close());

  for (const route of ['/api/diagnostics/export', '/api/opentv/diagnostics/export']) {
    const getRes = await server.app.request(`https://studio.example${route}`, {
      method: 'GET',
      headers: { host: 'studio.example' },
    });
    assert.equal(getRes.status, 403, `GET ${route}`);
    assert.deepEqual(await getRes.json(), { error: 'Forbidden in hosted mode' });

    const postRes = await server.app.request(`https://studio.example${route}`, {
      method: 'POST',
      headers: {
        host: 'studio.example',
        origin: 'https://studio.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postRes.status, 403, `POST ${route}`);
    assert.deepEqual(await postRes.json(), { error: 'Forbidden in hosted mode' });
  }
});

test('cloud billingHook.settle validates actualMicro and throws QuotaError 404 for missing opId', async (t) => {
  const dir = await tempDir(t);
  const webDistDir = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'cloud-projects');
  await mkdir(webDistDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  const config = loadCloudConfig({
    DATABASE_URL: 'postgresql://opentv:pw@127.0.0.1:5432/opentv_cloud',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep-b10',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm-b10',
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_CONFIG_PATH: path.join(dir, 'cloud-config.json'),
    OPENTV_S3_REDIRECT_READS: '0',
  });

  const queries: string[] = [];
  const fakeQuery = async (sql: unknown) => {
    const text = typeof sql === 'string' ? sql : (sql as { text?: string })?.text ?? '';
    queries.push(text);
    if (text.includes('FROM sessions s')) {
      return {
        rows: [{
          session_id: 'sess-b10',
          user_id: 'user-b10',
          email: 'b10@example.com',
          display_name: 'B10',
          workspace_id: 'ws-b10',
          workspace_name: 'WS B10',
          workspace_kind: 'personal',
          role: 'owner',
          csrf_token: 'csrf-b10',
          expires_at: new Date(Date.now() + 60_000),
        }],
      };
    }
    return { rows: [] };
  };
  const fakePool = {
    query: fakeQuery,
    connect: async () => ({ query: fakeQuery, release() {} }),
    end: async () => {},
  } as unknown as PgPool;
  const fakeS3 = {
    probeCorsRedirect: async () => ({ ok: false, reason: 'test' }),
  } as unknown as S3Client;

  const gateway = await createCloudGateway(config, {
    pool: fakePool,
    s3: fakeS3,
    webDistDir,
    enableListener: false,
    skipSchemaCheck: true,
    skipRoleCheck: true,
    skipDirProbe: true,
    orphanRecoveryIntervalMs: 60_000,
    projectDeletionReapIntervalMs: 60_000,
    logger: createCloudLogger(() => {}),
  });
  // fail-open: ensure gateway closes even when assertions throw.
  t.after(() => gateway.close().catch(() => undefined));

  const hooks = (gateway.coreHandle.providers as unknown as { cloudHooks?: CloudProviderHooks }).cloudHooks;
  const settle = hooks?.billingHook?.settle;
  assert.ok(settle, 'expected cloud gateway billingHook.settle');

  const origFetch = gateway.coreHandle.app.fetch.bind(gateway.coreHandle.app);
  let runInsideTenant: (() => Promise<void>) | undefined;
  gateway.coreHandle.app.fetch = (async (req: Request, env?: unknown) => {
    if (runInsideTenant) {
      await runInsideTenant();
      return new Response('ok', { status: 200 });
    }
    return origFetch(req, env);
  }) as typeof gateway.coreHandle.app.fetch;

  const cookie = `${sessionCookieName(config.publicOrigin)}=tok-b10`;
  const runInTenant = async (fn: () => Promise<void>) => {
    runInsideTenant = fn;
    try {
      const res = await gateway.app.request('https://cloud.example.com/api/projects', {
        method: 'GET',
        headers: { host: 'cloud.example.com', cookie },
      });
      assert.equal(res.status, 200);
    } finally {
      runInsideTenant = undefined;
    }
  };

  await runInTenant(async () => {
    const invalidAmounts: unknown[] = [
      '',
      '-1',
      '1.5',
      'abc',
      ' 10',
      '10 ',
      '1e5',
      '0x10',
      '1\n2',
      123,
      null,
    ];
    for (const bad of invalidAmounts) {
      const beforeQueries = queries.length;
      await assert.rejects(
        () => settle({ opId: 'op-bad', actualMicro: bad as string }),
        (err: unknown) => err instanceof QuotaError && err.status === 400 && err.code === 'INVALID_AMOUNT',
        `expected QuotaError(400, INVALID_AMOUNT) for actualMicro=${JSON.stringify(bad)}`,
      );
      assert.equal(queries.length, beforeQueries, `invalid actualMicro must fail before DB query: ${String(bad)}`);
    }

    await assert.rejects(
      () => settle({ opId: 'op-missing' }),
      (err: unknown) =>
        err instanceof QuotaError
        && err.status === 404
        && err.code === 'OPERATION_NOT_FOUND',
    );

    for (const valid of ['0', '42']) {
      await assert.rejects(
        () => settle({ opId: 'op-valid-missing', actualMicro: valid }),
        (err: unknown) => err instanceof QuotaError && err.status === 404 && err.code === 'OPERATION_NOT_FOUND',
        `expected valid actualMicro=${valid} to pass format validation and reach ledger`,
      );
    }
  });
});
