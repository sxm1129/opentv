import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { clearProjectBinding, PROJECT_BINDING_FILENAME } from '../cli/context.ts';
import { handleMcpHttp } from '../server/mcp/http.ts';
import {
  createSession,
  deleteSession,
  fallbackState,
  MAX_SESSIONS,
  pruneSessions,
  SESSION_TTL_MS,
  sessions,
  touchSession,
} from '../server/mcp/http-sessions.ts';
import type { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { WorkflowExecutor } from '../server/workflows/executor.ts';

function clearAllSessions(): void {
  for (const id of sessions.keys()) {
    deleteSession(id);
  }
}

function makeMinimalServerDeps(): Parameters<typeof handleMcpHttp>[1] {
  return {
    peer: { remoteAddress: '127.0.0.1', localPort: 43123 },
    store: {} as ProjectStore,
    executor: {} as WorkflowExecutor,
    providers: {} as ProviderService,
  };
}

function mcpPost(body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request('http://127.0.0.1:43123/mcp', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:43123',
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

test('http-sessions evicts true LRU session and aborts pending controllers on eviction and TTL expiry', (t) => {
  clearAllSessions();
  t.after(clearAllSessions);

  const base = 1_000_000;
  const first = createSession(base);
  const second = createSession(base + 1);
  for (let i = 2; i < MAX_SESSIONS; i += 1) {
    createSession(base + i);
  }
  assert.equal(sessions.size, MAX_SESSIONS);

  const firstPending = new AbortController();
  const secondPending = new AbortController();
  let secondPendingSizeOnAbort = -1;
  let secondPresentOnAbort = false;
  secondPending.signal.addEventListener('abort', () => {
    secondPendingSizeOnAbort = second.pending.size;
    secondPresentOnAbort = sessions.has(second.id);
  });
  first.pending.set('req-1', firstPending);
  second.pending.set('req-2', secondPending);

  // Touch session #1 so it is newer than untouched session #2 despite earlier insertion.
  touchSession(first, base + MAX_SESSIONS + 10);
  const newest = createSession(base + MAX_SESSIONS + 20);

  assert.equal(sessions.size, MAX_SESSIONS);
  assert.equal(sessions.has(first.id), true);
  assert.equal(firstPending.signal.aborted, false);
  assert.equal(sessions.has(second.id), false);
  assert.equal(secondPending.signal.aborted, true);
  assert.equal(second.pending.size, 0);
  assert.equal(secondPendingSizeOnAbort, 0);
  assert.equal(secondPresentOnAbort, true);
  assert.equal(sessions.has(newest.id), true);

  // Expire only sessions inactive beyond SESSION_TTL_MS and confirm pending abort + clear.
  const stale = first;
  const stalePending = new AbortController();
  stale.pending.set('req-stale', stalePending);
  stale.lastActiveAt = base;
  const fresh = newest;
  const freshPending = new AbortController();
  fresh.pending.set('req-fresh', freshPending);
  fresh.lastActiveAt = base + SESSION_TTL_MS;

  for (const s of sessions.values()) {
    if (s !== stale && s !== fresh) s.lastActiveAt = base + SESSION_TTL_MS;
  }

  pruneSessions(base + SESSION_TTL_MS + 1);
  assert.equal(sessions.has(stale.id), false);
  assert.equal(stalePending.signal.aborted, true);
  assert.equal(firstPending.signal.aborted, true);
  assert.equal(stale.pending.size, 0);
  assert.equal(sessions.has(fresh.id), true);
  assert.equal(freshPending.signal.aborted, false);
});

test('http-sessions breaks equal-timestamp ties in favor of recently touched session', (t) => {
  clearAllSessions();
  t.after(clearAllSessions);

  const sameTime = 5_000_000;
  const first = createSession(sameTime);
  const second = createSession(sameTime);
  for (let i = 2; i < MAX_SESSIONS; i += 1) {
    createSession(sameTime);
  }
  touchSession(first, sameTime);
  createSession(sameTime);

  assert.equal(sessions.has(first.id), true);
  assert.equal(sessions.has(second.id), false);
});

test('handleMcpHttp rejects unknown, evicted, expired, and deleted Mcp-Session-Id on non-init POST with 404 JSON-RPC', async (t) => {
  clearAllSessions();
  const prevFallback = { ...fallbackState };
  t.after(() => {
    clearAllSessions();
    for (const key of Object.keys(fallbackState) as Array<keyof typeof fallbackState>) {
      delete fallbackState[key];
    }
    Object.assign(fallbackState, prevFallback);
  });

  fallbackState.currentProjectId = 'sentinel-project';
  const deps = makeMinimalServerDeps();

  const unknownRes = await handleMcpHttp(
    mcpPost({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, { 'Mcp-Session-Id': 'does-not-exist' }),
    deps,
  );
  assert.equal(unknownRes.status, 404);
  assert.deepEqual(await unknownRes.json(), {
    jsonrpc: '2.0',
    id: 7,
    error: { code: -32001, message: 'Session not found or expired' },
  });
  assert.equal(fallbackState.currentProjectId, 'sentinel-project');

  // Batch without initialize also returns 404 with null id.
  const batchRes = await handleMcpHttp(
    mcpPost([{ jsonrpc: '2.0', id: 8, method: 'tools/list' }], { 'Mcp-Session-Id': 'does-not-exist' }),
    deps,
  );
  assert.equal(batchRes.status, 404);
  assert.deepEqual(await batchRes.json(), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32001, message: 'Session not found or expired' },
  });

  // Expired session is pruned (aborting pending) and rejected with 404.
  const expired = createSession(Date.now() - SESSION_TTL_MS - 1_000);
  const expiredController = new AbortController();
  expired.pending.set(1, expiredController);
  const expiredRes = await handleMcpHttp(
    mcpPost({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, { 'Mcp-Session-Id': expired.id }),
    deps,
  );
  assert.equal(expiredRes.status, 404);
  assert.equal(expiredController.signal.aborted, true);
  assert.equal(expired.pending.size, 0);
  assert.equal(sessions.has(expired.id), false);

  // Initialize with a stale/unknown Mcp-Session-Id still creates a fresh session.
  const initRes = await handleMcpHttp(
    mcpPost(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
      },
      { 'Mcp-Session-Id': 'stale-session-id' },
    ),
    deps,
  );
  assert.equal(initRes.status, 200);
  const freshSessionId = initRes.headers.get('mcp-session-id');
  assert.ok(freshSessionId && freshSessionId !== 'stale-session-id');
  const initBody = await initRes.json() as { result?: { serverInfo?: { name?: string } } };
  assert.ok(initBody.result?.serverInfo?.name);

  // DELETE aborts pending work, removes session, and subsequent non-init POST returns 404.
  const created = sessions.get(freshSessionId)!;
  const activePending = new AbortController();
  created.pending.set('run-1', activePending);
  const deleteRes = await handleMcpHttp(
    new Request('http://127.0.0.1:43123/mcp', {
      method: 'DELETE',
      headers: { host: '127.0.0.1:43123', 'Mcp-Session-Id': freshSessionId },
    }),
    deps,
  );
  assert.equal(deleteRes.status, 204);
  assert.equal(activePending.signal.aborted, true);
  assert.equal(created.pending.size, 0);

  const afterDeleteRes = await handleMcpHttp(
    mcpPost({ jsonrpc: '2.0', id: 11, method: 'tools/list' }, { 'Mcp-Session-Id': freshSessionId }),
    deps,
  );
  assert.equal(afterDeleteRes.status, 404);
});

async function runBridgeScenario(
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, count: number) => void,
  requests: Array<Record<string, unknown>>,
): Promise<{ replies: Array<Record<string, unknown>>; rawLines: string[]; stderr: string; serverHits: number }> {
  let hits = 0;
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    hits += 1;
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    handler(req, res, parsed, hits);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const turnUrl = `http://127.0.0.1:${addr.port}/mcp?turn=00000000-0000-0000-0000-000000000001`;
  const bridgeUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', 'mcp', 'turn-bridge.ts')).href;

  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '-e',
      `import { startTurnBridge } from ${JSON.stringify(bridgeUrl)}; await startTurnBridge(new URL(process.argv[1]), { token: 'fixture-token' });`,
      turnUrl,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  let pendingChunk = '';
  const replies: Array<Record<string, unknown>> = [];
  let waitNext: ((reply: Record<string, unknown>) => void) | null = null;
  let waitReject: ((err: Error) => void) | null = null;

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    pendingChunk += chunk;
    let newlineIdx = pendingChunk.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = pendingChunk.slice(0, newlineIdx);
      pendingChunk = pendingChunk.slice(newlineIdx + 1);
      if (line.trim()) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        replies.push(parsed);
        const resolve = waitNext;
        waitNext = null;
        waitReject = null;
        resolve?.(parsed);
      }
      newlineIdx = pendingChunk.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  child.once('error', (err) => {
    waitReject?.(err);
    waitNext = null;
    waitReject = null;
  });

  try {
    for (const reqMsg of requests) {
      const nextReply = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          waitNext = null;
          waitReject = null;
          reject(new Error(`Timed out waiting for bridge reply ${replies.length + 1}/${requests.length}`));
        }, 5_000);
        waitNext = (reply) => {
          clearTimeout(timer);
          resolve(reply);
        };
        waitReject = (err) => {
          clearTimeout(timer);
          reject(err);
        };
      });
      child.stdin.write(JSON.stringify(reqMsg) + '\n');
      await nextReply;
    }
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
  } finally {
    child.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const rawLines = stdout.split('\n').filter((line) => line.length > 0);
  return { replies, rawLines, stderr, serverHits: hits };
}

test('turn-bridge forwards 413/400/404 JSON-RPC errors without latching unavailable and preserves stdout purity', async () => {
  const { replies, rawLines, stderr, serverHits } = await runBridgeScenario(
    (_req, res, body, count) => {
      if (count === 1) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP request body exceeds 2 MiB limit' } }));
        return;
      }
      if (count === 2) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      if (count === 3) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'Session not found or expired' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'bridge-session-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'opentv_list_projects', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    ],
  );

  assert.equal(stderr, '');
  assert.equal(rawLines.length, 4);
  for (const line of rawLines) {
    const parsed = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(parsed.jsonrpc, '2.0');
  }
  assert.equal(serverHits, 4);
  assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'MCP request body exceeds 2 MiB limit' } });
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 2, error: { code: -32700, message: 'Parse error' } });
  assert.deepEqual(replies[2], { jsonrpc: '2.0', id: 3, error: { code: -32001, message: 'Session not found or expired' } });
  assert.deepEqual(replies[3], { jsonrpc: '2.0', id: 4, result: { ok: true } });
});

test('turn-bridge latches unavailable on HTTP 500 JSON-RPC error, redirect, and network drop', async () => {
  const err500 = await runBridgeScenario(
    (_req, res, body, count) => {
      if (count === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'Server boom' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  );
  assert.equal(err500.serverHits, 1);
  assert.equal((err500.replies[0]?.error as { code?: number })?.code, -32000);
  assert.equal((err500.replies[1]?.error as { code?: number })?.code, -32000);

  const redirect = await runBridgeScenario(
    (_req, res, body, count) => {
      if (count === 1) {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/evil' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  );
  assert.equal(redirect.serverHits, 1);
  assert.equal((redirect.replies[0]?.error as { code?: number })?.code, -32000);
  assert.equal((redirect.replies[1]?.error as { code?: number })?.code, -32000);

  const netDrop = await runBridgeScenario(
    (req, res, body, count) => {
      if (count === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  );
  assert.equal(netDrop.serverHits, 1);
  assert.equal((netDrop.replies[0]?.error as { code?: number })?.code, -32000);
  assert.equal((netDrop.replies[1]?.error as { code?: number })?.code, -32000);
});

test('clearProjectBinding only deletes cwd/.opentv.json and never removes an ancestor binding', async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'opentv-cli-binding-'));
  const subdir = path.join(parent, 'nested', 'project');
  t.after(() => rm(parent, { recursive: true, force: true }));

  await mkdir(subdir, { recursive: true });
  const parentBinding = path.join(parent, PROJECT_BINDING_FILENAME);
  const subdirBinding = path.join(subdir, PROJECT_BINDING_FILENAME);
  await writeFile(parentBinding, JSON.stringify({ projectId: 'parent-proj', updatedAt: '2026-01-01T00:00:00.000Z' }));

  const missingResult = await clearProjectBinding(subdir);
  assert.deepEqual(missingResult, { removed: false, filePath: null });
  assert.equal(existsSync(parentBinding), true);

  await writeFile(subdirBinding, JSON.stringify({ projectId: 'child-proj', updatedAt: '2026-01-01T00:00:00.000Z' }));
  const removedResult = await clearProjectBinding(subdir);
  assert.deepEqual(removedResult, { removed: true, filePath: subdirBinding });
  assert.equal(existsSync(subdirBinding), false);
  assert.equal(existsSync(parentBinding), true);
  assert.equal(JSON.parse(await readFile(parentBinding, 'utf8')).projectId, 'parent-proj');
});
