import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PayloadTooLargeError, readTextWithByteLimit } from '../server/mcp/body-limit.ts';
import { createAdaptMcpTools } from '../server/mcp/adapt-tools.ts';
import { handleMcpHttp } from '../server/mcp/http.ts';
import { callOpenTvMcpTool, type McpDeps } from '../server/mcp/tools.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { AdaptService } from '../server/remake/adapt.ts';
import { MAX_UPLOAD_BYTES, VIDEO_EXTENSIONS } from '../server/remake/url-ingest.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_PEER = { remoteAddress: '127.0.0.1', localPort: 43210 };

function makeTrackedStream(chunks: Uint8Array[], options?: { failCancel?: boolean }) {
  let pulls = 0;
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (index < chunks.length) {
        controller.enqueue(chunks[index]);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
      if (options?.failCancel) {
        return Promise.reject(new Error('cancel failed'));
      }
    },
  }, { highWaterMark: 0 });
  return {
    stream,
    getPulls: () => pulls,
    wasCancelled: () => cancelled,
  };
}

function makeMcpRequest(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  const init: RequestInit & { duplex?: 'half' } = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:43210',
      'content-type': 'application/json',
      ...headers,
    },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  };
  return new Request('http://127.0.0.1:43210/mcp', init);
}

function makeMinimalServerDeps() {
  return {
    peer: LOOPBACK_PEER,
    store: {} as ProjectStore,
    executor: {} as WorkflowExecutor,
    providers: {} as ProviderService,
  };
}

test('readTextWithByteLimit rejects oversized Content-Length without reading body stream', async () => {
  const tracked = makeTrackedStream([new TextEncoder().encode('hello')]);
  const req = makeMcpRequest(tracked.stream, { 'content-length': '10' });

  await assert.rejects(
    () => readTextWithByteLimit(req, 9),
    (err: unknown) => err instanceof PayloadTooLargeError && err.maxBytes === 9,
  );
  assert.equal(tracked.getPulls(), 0);
  assert.equal(tracked.wasCancelled(), false);

  const hugeTracked = makeTrackedStream([new TextEncoder().encode('x')]);
  const hugeReq = makeMcpRequest(hugeTracked.stream, {
    'content-length': '999999999999999999999999999999',
  });
  await assert.rejects(() => readTextWithByteLimit(hugeReq, 1024), PayloadTooLargeError);
  assert.equal(hugeTracked.getPulls(), 0);
});

test('readTextWithByteLimit cancels chunked stream early on overflow and handles spoofed Content-Length', async () => {
  const chunks = Array.from({ length: 6 }, () => new Uint8Array(4).fill(0x61));
  const tracked = makeTrackedStream(chunks);
  const req = makeMcpRequest(tracked.stream);

  await assert.rejects(() => readTextWithByteLimit(req, 6), PayloadTooLargeError);
  assert.equal(tracked.wasCancelled(), true);
  assert.equal(tracked.getPulls(), 2, `expected early cancel after 2 chunks, pulled ${tracked.getPulls()}`);

  const spoofed = makeTrackedStream(chunks, { failCancel: true });
  const spoofedReq = makeMcpRequest(spoofed.stream, { 'content-length': '4' });
  await assert.rejects(() => readTextWithByteLimit(spoofedReq, 6), PayloadTooLargeError);
  assert.equal(spoofed.wasCancelled(), true);
  assert.equal(spoofed.getPulls(), 2, `expected early cancel on spoofed header after 2 chunks, pulled ${spoofed.getPulls()}`);
});

test('readTextWithByteLimit handles null body and preserves split multi-byte UTF-8 CJK JSON within exact limit', async () => {
  const emptyReq = makeMcpRequest(null);
  assert.equal(await readTextWithByteLimit(emptyReq, 16), '');

  const payload = JSON.stringify({ title: '短剧分镜测试', hook: '反转开场' });
  const fullBytes = new TextEncoder().encode(payload);
  // Split directly inside a 3-byte UTF-8 character so per-chunk decoding would corrupt it.
  const splitPoint = fullBytes.indexOf(0xe5) + 1;
  assert.ok(splitPoint > 1 && splitPoint < fullBytes.length);
  const part1 = fullBytes.subarray(0, splitPoint);
  const part2 = fullBytes.subarray(splitPoint);

  const exactReq = makeMcpRequest(makeTrackedStream([part1, part2]).stream);
  const decoded = await readTextWithByteLimit(exactReq, fullBytes.byteLength);
  assert.equal(decoded, payload);
  assert.deepEqual(JSON.parse(decoded), { title: '短剧分镜测试', hook: '反转开场' });

  const oneByteShort = makeMcpRequest(makeTrackedStream([part1, part2]).stream);
  await assert.rejects(() => readTextWithByteLimit(oneByteShort, fullBytes.byteLength - 1), PayloadTooLargeError);
});

test('handleMcpHttp returns 413 on oversized Content-Length and chunked overflow without draining stream', async () => {
  const deps = makeMinimalServerDeps();

  const clTracked = makeTrackedStream([new TextEncoder().encode('{}')]);
  const clRes = await handleMcpHttp(
    makeMcpRequest(clTracked.stream, { 'content-length': String(MAX_MCP_BODY_BYTES + 1) }),
    deps,
  );
  assert.equal(clRes.status, 413);
  assert.deepEqual(await clRes.json(), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'MCP request body exceeds 2 MiB limit' },
  });
  assert.equal(clTracked.getPulls(), 0);

  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  const streamTracked = makeTrackedStream([chunk, chunk, new Uint8Array([0x20]), chunk, chunk, chunk]);
  const streamRes = await handleMcpHttp(makeMcpRequest(streamTracked.stream), deps);
  assert.equal(streamRes.status, 413);
  assert.deepEqual(await streamRes.json(), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'MCP request body exceeds 2 MiB limit' },
  });
  assert.equal(streamTracked.wasCancelled(), true);
  assert.equal(streamTracked.getPulls(), 3, `expected early cancel after 3 chunks, pulled ${streamTracked.getPulls()}`);
});

test('handleMcpHttp accepts valid UTF-8 CJK JSON-RPC request within 2 MiB limit', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: '测试客户端' },
    },
  });
  const encoded = new TextEncoder().encode(body);
  const splitAt = encoded.indexOf(0xe6) + 1;
  const req = makeMcpRequest(
    makeTrackedStream([encoded.subarray(0, splitAt), encoded.subarray(splitAt)]).stream,
  );
  const res = await handleMcpHttp(req, makeMinimalServerDeps());
  assert.equal(res.status, 200);
  const json = (await res.json()) as { jsonrpc: string; id: number; result?: { protocolVersion?: string } };
  assert.equal(json.jsonrpc, '2.0');
  assert.equal(json.id, 7);
  assert.equal(json.result?.protocolVersion, '2025-11-25');
});

test('opentv_adapt_analyze rejects sparse oversized video before analyzeReference or reading file', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch3-adapt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hugeVideo = path.join(root, 'huge.mp4');
  await writeFile(hugeVideo, '');
  await truncate(hugeVideo, MAX_UPLOAD_BYTES + 1);

  const projectStore = new ProjectStore(root);
  let analyzeCalls = 0;
  const adaptService = {
    analyzeReference: async () => {
      analyzeCalls += 1;
      throw new Error('should not be called');
    },
  } as unknown as AdaptService;
  const deps: McpDeps = {
    projectStore,
    providers: {} as ProviderService,
    executor: new WorkflowExecutor(projectStore, {} as never),
    adaptService,
    state: {},
  };

  const result = await callOpenTvMcpTool('opentv_adapt_analyze', { filePath: hugeVideo }, deps);
  assert.equal(result.isError, true);
  assert.match(result.content.map((c) => c.text ?? '').join('\n'), /500 MB/i);
  assert.equal(analyzeCalls, 0);
});

test('createAdaptMcpTools forwards maxBytes and enforces fh.stat() size check before readFile()', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch3-adapt-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sparseOversized = path.join(root, 'toctou.mp4');
  await writeFile(sparseOversized, '');
  await truncate(sparseOversized, MAX_UPLOAD_BYTES + 1);
  const smallVideo = path.join(root, 'ok.mp4');
  await writeFile(smallVideo, Buffer.from('tiny-mp4-fixture'));

  const projectStore = new ProjectStore(root);
  const seenMaxBytes: Array<number | undefined> = [];
  const analyzed: Array<{ filename: string; size: number }> = [];
  const adaptService = {
    analyzeReference: async (input: { videoFile?: { filename: string; buffer: Buffer } }) => {
      if (input.videoFile) {
        analyzed.push({ filename: input.videoFile.filename, size: input.videoFile.buffer.byteLength });
      }
      return { analysis: { id: 'a1' }, reused: false };
    },
  } as unknown as AdaptService;
  const deps: McpDeps = {
    projectStore,
    providers: {} as ProviderService,
    executor: new WorkflowExecutor(projectStore, {} as never),
    adaptService,
    state: {},
  };

  // Bypass size rejection in validateExternalMediaPath to verify the fh.stat() defense-in-depth guard.
  const defaultTools = createAdaptMcpTools({
    validateExternalMediaPath: async (rawPath, options) => {
      seenMaxBytes.push(options.maxBytes);
      return { realPath: rawPath };
    },
    videoExtensions: VIDEO_EXTENSIONS,
  });
  const analyzeTool = defaultTools.find((tool) => tool.name === 'opentv_adapt_analyze')!;
  await assert.rejects(
    () => analyzeTool.handler({ filePath: sparseOversized }, deps),
    /500 MB limit/i,
  );
  assert.deepEqual([...seenMaxBytes], [MAX_UPLOAD_BYTES]);
  assert.equal(analyzed.length, 0);

  const customTools = createAdaptMcpTools({
    validateExternalMediaPath: async (rawPath, options) => {
      seenMaxBytes.push(options.maxBytes);
      return { realPath: rawPath };
    },
    videoExtensions: VIDEO_EXTENSIONS,
    maxVideoBytes: 8,
  });
  const customAnalyzeTool = customTools.find((tool) => tool.name === 'opentv_adapt_analyze')!;
  await assert.rejects(
    () => customAnalyzeTool.handler({ filePath: smallVideo }, deps),
    /8 bytes limit/i,
  );
  assert.deepEqual([...seenMaxBytes], [MAX_UPLOAD_BYTES, 8]);
  assert.equal(analyzed.length, 0);

  await analyzeTool.handler({ filePath: smallVideo }, deps);
  assert.deepEqual(analyzed, [{ filename: 'ok.mp4', size: 'tiny-mp4-fixture'.length }]);
});
