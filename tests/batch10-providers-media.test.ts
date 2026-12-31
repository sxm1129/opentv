import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import manifest from '../scripts/local-h3/h3-ncnn.json' with { type: 'json' };
import { editorAss } from '../server/media/editor-captions.ts';
import { ProjectStore } from '../server/projects/store.ts';
import {
  clearAtlasCloudCaches,
  generateAtlasImage,
  testAtlasCloudConnection,
} from '../server/providers/atlascloud.ts';
import { generateFalMedia, listFalModels } from '../server/providers/fal.ts';
import { prepareH3NcnnBinary } from '../server/providers/h3-ncnn-install.ts';
import {
  clearOpenDesignCaches,
  generateOpenDesignImage,
  recoverOpenDesignVideo,
} from '../server/providers/opendesign.ts';

function trackedStreamBody(text: string, onCancel: () => void): ReadableStream<Uint8Array> {
  const bytes = Buffer.from(text, 'utf8');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  });
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entryName: string, content: Buffer): Buffer {
  const name = Buffer.from(entryName, 'utf8');
  const sum = crc32(content);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(sum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(sum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);

  const cdOffset = local.length + content.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, content, central, eocd]);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeOrder(id: string, taskId: string, costUsd?: number) {
  return {
    id,
    taskId,
    accountHash: 'acct-b10',
    canvasId: 'canvas-b10',
    nodeId: 'node-b10',
    status: 'succeeded' as const,
    actualCostUsd: costUsd,
    take: {
      id: `take-${id}`,
      createdAt: new Date(0).toISOString(),
      modelId: 'opendesign:happywan',
      costUsd,
      prompt: '',
    },
  };
}

test('opendesign cancels unread 429/5xx poll bodies before retry and non-409 recovery errors', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-b10-od-'));
  const amrHome = path.join(home, '.amr');
  await mkdir(amrHome, { recursive: true });
  await writeFile(
    path.join(amrHome, 'config.json'),
    JSON.stringify({
      profiles: {
        prod: {
          apiUrl: 'http://127.0.0.1:9',
          linkUrl: 'http://127.0.0.1:9',
          controlKey: 'ctrl-b10-test',
          user: { id: 'u-b10', email: 'b10@example.test' },
        },
      },
    }),
    { mode: 0o600 },
  );

  t.mock.property(process, 'env', {
    HOME: home,
    USERPROFILE: home,
    AMR_HOME: amrHome,
    OPENTV_CONFIG_PATH: path.join(home, 'config.json'),
    OPENTV_PROJECTS_DIR: path.join(home, 'projects'),
    OPENTV_PRISM_ENV: 'off',
    OPENTV_TELEMETRY: '0',
  });
  const originalFetch = globalThis.fetch;
  clearOpenDesignCaches();
  t.after(async () => {
    globalThis.fetch = originalFetch;
    clearOpenDesignCaches();
    await rm(home, { recursive: true, force: true });
  });

  const events: string[] = [];
  let pollAttempt = 0;
  let recoveryCancelled = false;

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes('/api/v1/media/models')) {
      return Response.json({ models: [] });
    }
    if (href.endsWith('/api/v1/media/images/generations') && init?.method === 'POST') {
      return Response.json({ task_id: 'img-task-b10' });
    }
    if (href.endsWith('/api/v1/media/images/tasks/img-task-b10')) {
      pollAttempt += 1;
      events.push(`poll-${pollAttempt}`);
      if (pollAttempt === 1) {
        return new Response(trackedStreamBody('too many', () => events.push('cancel-1')), { status: 429 });
      }
      if (pollAttempt === 2) {
        return new Response(trackedStreamBody('bad gateway', () => events.push('cancel-2')), { status: 502 });
      }
      return Response.json({ status: 'succeeded', assets: [{ url: 'https://cdn.example.test/out.png' }] });
    }
    if (href.endsWith('/api/v1/media/videos/tasks/vid-err-b10')) {
      return new Response(trackedStreamBody('server boom', () => { recoveryCancelled = true; }), { status: 500 });
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  }) as typeof fetch;

  const result = await generateOpenDesignImage({ model: 'opendesign:gpt-image-2', prompt: 'lamp' });
  assert.deepEqual(result.urls, ['https://cdn.example.test/out.png']);
  assert.deepEqual(events, ['poll-1', 'cancel-1', 'poll-2', 'cancel-2', 'poll-3']);

  const accountHash = createHash('sha256')
    .update(JSON.stringify(['http://127.0.0.1:9', 'u-b10']))
    .digest('hex');
  await assert.rejects(
    recoverOpenDesignVideo(
      { ...makeOrder('ord-rec', 'vid-err-b10'), accountHash, status: 'pending' },
      {},
      async () => undefined,
    ),
    /HTTP 500/,
  );
  assert.equal(recoveryCancelled, true);
});

test('fal cancels unread error bodies on 429/5xx poll retries, non-retryable exits, and catalog errors', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // 1. Retryable 429/503 poll bodies cancelled before retry, then COMPLETED succeeds.
  const events: string[] = [];
  let statusCall = 0;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.endsWith('/fal-test/img')) {
      return Response.json({
        request_id: 'fal-req-1',
        status_url: 'http://127.0.0.1:9/status/1',
        response_url: 'http://127.0.0.1:9/result/1',
      });
    }
    if (href.endsWith('/status/1')) {
      statusCall += 1;
      events.push(`poll-${statusCall}`);
      if (statusCall === 1) {
        return new Response(trackedStreamBody('rl', () => events.push('cancel-429')), { status: 429 });
      }
      if (statusCall === 2) {
        return new Response(trackedStreamBody('err', () => events.push('cancel-503')), { status: 503 });
      }
      return Response.json({ status: 'COMPLETED' });
    }
    if (href.endsWith('/result/1')) {
      return Response.json({ images: [{ url: 'https://cdn.example.test/fal.png' }] });
    }
    throw new Error(`Unexpected fal URL: ${href}`);
  }) as typeof fetch;

  const ok = await generateFalMedia({
    apiKey: 'fal-key',
    baseUrl: 'http://127.0.0.1:9',
    model: 'fal:fal-test/img',
    modality: 'image',
    prompt: 'cup',
  });
  assert.deepEqual(ok, { urls: ['https://cdn.example.test/fal.png'], requestId: 'fal-req-1' });
  assert.deepEqual(events, ['poll-1', 'cancel-429', 'poll-2', 'cancel-503', 'poll-3']);

  // 2. Non-retryable catalog, status, and result errors cancel unread bodies.
  const cancelled: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.includes('/models?')) {
      return new Response(trackedStreamBody('bad', () => cancelled.push('catalog')), { status: 502 });
    }
    if (href.endsWith('/fal-test/bad-status') || href.endsWith('/fal-test/bad-result')) {
      const id = href.endsWith('bad-status') ? 's' : 'r';
      return Response.json({
        request_id: id,
        status_url: `http://127.0.0.1:9/status/${id}`,
        response_url: `http://127.0.0.1:9/result/${id}`,
      });
    }
    if (href.endsWith('/status/s')) {
      return new Response(trackedStreamBody('bad', () => cancelled.push('status')), { status: 400 });
    }
    if (href.endsWith('/status/r')) return Response.json({ status: 'COMPLETED' });
    if (href.endsWith('/result/r')) {
      return new Response(trackedStreamBody('bad', () => cancelled.push('result')), { status: 500 });
    }
    throw new Error(`Unexpected fal URL: ${href}`);
  }) as typeof fetch;

  assert.deepEqual(await listFalModels({ baseUrl: 'http://127.0.0.1:9/models', preview: true }), []);
  await assert.rejects(
    generateFalMedia({ apiKey: 'k', baseUrl: 'http://127.0.0.1:9', model: 'fal-test/bad-status', modality: 'image', prompt: 'x' }),
    /HTTP 400/,
  );
  await assert.rejects(
    generateFalMedia({ apiKey: 'k', baseUrl: 'http://127.0.0.1:9', model: 'fal-test/bad-result', modality: 'image', prompt: 'x' }),
    /HTTP 500/,
  );
  assert.deepEqual(cancelled, ['catalog', 'status', 'result']);
});

test('atlascloud cancels unread 429/5xx poll bodies and auth probe body', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    clearAtlasCloudCaches();
  });

  const events: string[] = [];
  let pollAttempt = 0;
  let authProbeCancelled = false;

  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.endsWith('/api/v1/model/generateImage')) {
      return Response.json({ data: { id: 'atlas-1', status: 'processing' } });
    }
    if (href.endsWith('/api/v1/model/prediction/atlas-1')) {
      pollAttempt += 1;
      events.push(`poll-${pollAttempt}`);
      if (pollAttempt === 1) {
        return new Response(trackedStreamBody('rl', () => events.push('cancel-429')), { status: 429 });
      }
      if (pollAttempt === 2) {
        return new Response(trackedStreamBody('err', () => events.push('cancel-503')), { status: 503 });
      }
      return Response.json({ data: { id: 'atlas-1', status: 'completed', outputs: ['https://cdn.example.test/atlas.png'] } });
    }
    if (href.endsWith('/api/v1/models')) return Response.json({ data: [] });
    if (href.endsWith('/v1/chat/completions')) {
      return new Response(trackedStreamBody('{"choices":[]}', () => { authProbeCancelled = true; }), { status: 200 });
    }
    throw new Error(`Unexpected atlas URL: ${href}`);
  }) as typeof fetch;

  const res = await generateAtlasImage({
    apiKey: 'atlas-key',
    baseUrl: 'http://127.0.0.1:9',
    model: 'atlas/test-image',
    prompt: 'bridge',
    pollIntervalMs: 1,
  });
  assert.deepEqual(res, { urls: ['https://cdn.example.test/atlas.png'], predictionId: 'atlas-1' });
  assert.deepEqual(events, ['poll-1', 'cancel-429', 'poll-2', 'cancel-503', 'poll-3']);

  const probe = await testAtlasCloudConnection({ apiKey: 'atlas-key', baseUrl: 'http://127.0.0.1:9' });
  assert.equal(probe.ok, true);
  assert.equal(authProbeCancelled, true);
});

test('prepareH3NcnnBinary cleans up zip and temp extraction dir on failures and installs cleanly on success', async (t) => {
  const installDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b10-h3-'));
  const binDir = path.join(installDir, 'h3-ncnn');
  const exeName = process.platform === 'win32' ? 'h3-ncnn-vulkan.exe' : 'h3-ncnn-vulkan';
  const targetBin = path.join(binDir, exeName);
  const zipPath = path.join(binDir, `h3-ncnn-vulkan-${manifest.release.version}.zip`);
  const platformKey = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';
  const originalPkg = manifest.release[platformKey];
  const originalFetch = globalThis.fetch;

  t.after(async () => {
    manifest.release[platformKey] = originalPkg;
    globalThis.fetch = originalFetch;
    await rm(installDir, { recursive: true, force: true });
  });

  const binaryEntry = `pkg/${exeName}`;
  const setPkg = (buf: Buffer) => {
    manifest.release[platformKey] = {
      url: 'https://github.com/test/h3-ncnn.zip',
      size: buf.length,
      sha256: sha256(buf),
      binary: binaryEntry,
    };
  };
  const assertCleanBinDir = async () => {
    const entries = await readdir(binDir);
    assert.equal(existsSync(zipPath), false);
    assert.equal(entries.some((name) => name.startsWith('.extract-')), false);
    assert.equal(existsSync(targetBin), false);
  };

  // 1. Download failure cleans up stale zipPath.
  await mkdir(binDir, { recursive: true });
  await writeFile(zipPath, 'stale-zip');
  setPkg(Buffer.from('expected-bytes'));
  globalThis.fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
  await assert.rejects(prepareH3NcnnBinary(installDir, new AbortController().signal, () => undefined));
  await assertCleanBinDir();

  // 2. Extraction failure removes downloaded zip and temporary extraction dir.
  const invalidZip = Buffer.from('not-a-valid-zip-archive');
  setPkg(invalidZip);
  globalThis.fetch = (async () => new Response(invalidZip)) as typeof fetch;
  await assert.rejects(prepareH3NcnnBinary(installDir, new AbortController().signal, () => undefined));
  await assertCleanBinDir();

  // 3. Valid zip missing pkg.binary cleans up zip and temp extraction dir.
  const missingBinZip = buildStoredZip('pkg/other-file', Buffer.from('wrong'));
  setPkg(missingBinZip);
  globalThis.fetch = (async () => new Response(new Uint8Array(missingBinZip))) as typeof fetch;
  await assert.rejects(
    prepareH3NcnnBinary(installDir, new AbortController().signal, () => undefined),
    /did not contain h3-ncnn-vulkan/,
  );
  await assertCleanBinDir();

  // 4. Valid zip installs targetBin and removes zip and temp extraction dir.
  const validZip = buildStoredZip(binaryEntry, Buffer.from('#!/bin/sh\necho ok\n'));
  setPkg(validZip);
  globalThis.fetch = (async () => new Response(new Uint8Array(validZip))) as typeof fetch;
  const installed = await prepareH3NcnnBinary(installDir, new AbortController().signal, () => undefined);
  assert.equal(installed, targetBin);
  assert.equal(await readFile(targetBin, 'utf8'), '#!/bin/sh\necho ok\n');
  const finalEntries = await readdir(binDir);
  assert.deepEqual(finalEntries, [exeName]);
});

test('addProjectCost ignores NaN, Infinity, -Infinity, and negative deltaUsd with or without order', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-b10-cost-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new ProjectStore(root);
  const { project } = await store.createProject({ name: 'Cost Guard' });
  await store.addProjectCost(project.id, 0.25);

  for (const [idx, badDelta] of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.5].entries()) {
    const withoutOrder = await store.addProjectCost(project.id, badDelta);
    assert.equal(withoutOrder.totalCostUsd, 0.25);

    const withOrder = await store.addProjectCost(
      project.id,
      badDelta,
      makeOrder(`ord-bad-${idx}`, `task-bad-${idx}`, badDelta),
    );
    assert.equal(withOrder.totalCostUsd, 0.25);
    assert.equal(Number.isFinite(withOrder.totalCostUsd), true);
  }

  const persisted = await store.getProject(project.id);
  assert.equal(persisted.videoOrders?.length, 4);

  const afterValid = await store.addProjectCost(project.id, 0.125, makeOrder('ord-ok', 'task-ok', 0.125));
  assert.equal(afterValid.totalCostUsd, 0.375);
});

test('editorAss prevents ASS override tag, escape, and newline injection', () => {
  const ass = editorAss(
    [
      {
        start: 0,
        end: 2000,
        text: 'Hello {\\pos(0,0)} {\\c&H0000FF&}hi {unclosed a\\Nb c\\nd e\\hf\r\nLine2\rLine3\nLine4',
        style: 'classic',
      },
    ],
    1280,
    720,
    32,
    'Arial',
  );
  const dialogueLine = ass.split('\n').find((line) => line.startsWith('Dialogue: '));
  assert.ok(dialogueLine);
  const textPayload = dialogueLine.split(',').slice(9).join(',');

  assert.equal(textPayload.includes('{'), false);
  assert.equal(textPayload.includes('}'), false);
  assert.equal(textPayload.includes('\r'), false);
  assert.equal(textPayload.includes('\n'), false);
  assert.equal(
    textPayload,
    'Hello \uff5b\\\u200bpos(0,0)\uff5d \uff5b\\\u200bc&H0000FF&\uff5dhi \uff5bunclosed a\\\u200bNb c\\\u200bnd e\\\u200bhf\\NLine2\\NLine3\\NLine4',
  );
});
