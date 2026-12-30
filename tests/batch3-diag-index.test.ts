import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseByteRange } from '../server/asset-range.ts';
import { sanitizeRouteTemplate } from '../server/diagnostics.ts';
import { formatUnhandledApiError } from '../server/index.ts';
import { createServer } from './fixtures/server.ts';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b3-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('sanitizeRouteTemplate redacts new and existing dynamic resource segments', () => {
  const cases: Array<[string, string]> = [
    ['/api/providers/acme-internal/test', '/api/providers/:id/test'],
    ['/api/agents/custom/my-bot', '/api/agents/custom/:id'],
    ['/api/agents/custom/my-bot/run', '/api/agents/custom/:id/run'],
    ['/api/agents/custom', '/api/agents/custom'],
    ['/api/agents/foo-agent/run', '/api/agents/:id/run'],
    ['/api/local-models/my-model', '/api/local-models/:id'],
    ['/api/adapt/src-1', '/api/adapt/:id'],
    ['/api/image-orders/ord-9/recover', '/api/image-orders/:id/recover'],
    ['/api/video-orders/v-1', '/api/video-orders/:id'],
    ['/api/queue/q-1', '/api/queue/:id'],
    ['/api/takes/t-1', '/api/takes/:id'],
    ['/api/projects/proj_1/canvases/c_2/nodes/n_3/takes/0?foo=bar#baz', '/api/projects/:id/canvases/:id/nodes/:id/takes/:id'],
    ['/api/canvas/c_1/storyboard/s_1/remake/r_1', '/api/canvas/:id/storyboard/:id/remake/:id'],
    ['/api/jobs/j_1/sessions/s_2/assets/a_3/templates/t_4/skills/sk_5', '/api/jobs/:id/sessions/:id/assets/:id/templates/:id/skills/:id'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeRouteTemplate(input), expected, input);
  }
  assert.equal(sanitizeRouteTemplate('relative/path'), undefined);
});

test('parseByteRange handles suffix, bounded, open-ended, empty, and malformed specs', () => {
  assert.deepEqual(parseByteRange('bytes=-500', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseByteRange('bytes=0-9', 1000), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=10-', 1000), { start: 10, end: 999 });
  assert.deepEqual(parseByteRange('bytes=990-2000', 1000), { start: 990, end: 999 });

  for (const bad of [
    'bytes=-0',
    'bytes=-',
    'bytes=0-1,2-3',
    'bytes=99999-',
    'bytes=1000-',
    'bytes=10-5',
    'bytes=-1-5',
    'bytes=abc',
    'bytes=0-abc',
    'items=0-9',
    '',
  ]) {
    assert.equal(parseByteRange(bad, 1000), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseByteRange('bytes=0-0', 0), null);
  assert.equal(parseByteRange('bytes=-1', 0), null);
});

test('asset file route enforces strict byte ranges including suffix ranges', async (t) => {
  const dir = await tempDir(t);
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'),
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(() => server.close());

  const { app, store } = server;
  const { project } = await store.createProject({ name: 'Range Test' });
  const payload = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
  const target = path.join(project.rootDir, 'assets/videos/range.bin');
  await writeFile(target, payload);
  const url = `/api/projects/${project.id}/assets/file?path=assets/videos/range.bin`;

  const suffix = await app.request(url, { headers: { Range: 'bytes=-500' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 500-999/1000');
  assert.equal(suffix.headers.get('content-length'), '500');
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(500, 1000));

  for (const invalidRange of ['bytes=-0', 'bytes=0-1,2-3', 'bytes=99999-']) {
    const res = await app.request(url, { headers: { Range: invalidRange } });
    assert.equal(res.status, 416, invalidRange);
    assert.equal(res.headers.get('content-range'), 'bytes */1000', invalidRange);
  }

  const head = await app.request(url, { headers: { Range: 'bytes=0-9' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-range'), 'bytes 0-9/1000');
  assert.equal(head.headers.get('content-length'), '10');
  assert.deepEqual(Buffer.from(await head.arrayBuffer()), payload.subarray(0, 10));

  const tail = await app.request(url, { headers: { Range: 'bytes=10-' } });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('content-range'), 'bytes 10-999/1000');
  assert.equal(tail.headers.get('content-length'), '990');
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), payload.subarray(10, 1000));
});

test('formatUnhandledApiError avoids Cannot->400, redacts paths/tokens, and hides hosted 500s', () => {
  assert.deepEqual(formatUnhandledApiError(new Error('Cannot connect to DB'), false), {
    status: 500,
    error: 'Cannot connect to DB',
  });
  assert.deepEqual(formatUnhandledApiError(new Error('Cannot connect to DB'), true), {
    status: 500,
    error: 'Internal server error',
  });

  const leaked = new Error(
    "ENOENT: open '/Users/alice/.opentv/config.json' with sk-proj-SECRET and Bearer topsecret-tok and eyJhbGciOiJIUzI1NiJ9.payload.sig",
  );
  const localOut = formatUnhandledApiError(leaked, false);
  assert.equal(localOut.status, 500);
  assert.doesNotMatch(localOut.error, /\/Users\/alice|sk-proj-SECRET|topsecret-tok|eyJhbGciOi/);
  assert.deepEqual(formatUnhandledApiError(leaked, true), {
    status: 500,
    error: 'Internal server error',
  });

  const multiPaths = formatUnhandledApiError(
    new Error('failed /home/bob/a /private/tmp/b /var/log/c /tmp/d C:\\Users\\alice\\e.json'),
    false,
  );
  assert.equal(multiPaths.status, 500);
  assert.doesNotMatch(multiPaths.error, /bob|private|var\/log|tmp\/d|alice/);

  const invalidInPath = formatUnhandledApiError(new Error("ENOENT: open '/Users/alice/Invalid/config.json'"), false);
  assert.equal(invalidInPath.status, 500);
  assert.doesNotMatch(invalidInPath.error, /\/Users\/alice|Invalid/);

  const notFound = formatUnhandledApiError(new Error('Project not found at /Users/alice/proj-1'), true);
  assert.equal(notFound.status, 404);
  assert.doesNotMatch(notFound.error, /\/Users\/alice/);

  const invalid = formatUnhandledApiError(new Error('Invalid key sk-live-987654'), true);
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(invalid.error, /sk-live-987654/);

  const unsafe = formatUnhandledApiError(new Error('Unsafe path /tmp/escape'), false);
  assert.equal(unsafe.status, 400);
  assert.doesNotMatch(unsafe.error, /\/tmp\/escape/);
});

test('server app.onError applies redaction, keeps Cannot connect to DB as 500, and preserves sole-canvas 400', async (t) => {
  const localDir = await tempDir(t);
  const localServer = await createServer({
    projectsDir: path.join(localDir, 'projects'),
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(() => localServer.close());

  const { project, canvas } = await localServer.store.createProject({ name: 'Err Test' });
  const soleCanvasRes = await localServer.app.request(
    `/api/projects/${project.id}/canvases/${canvas.id}`,
    { method: 'DELETE' },
  );
  assert.equal(soleCanvasRes.status, 400);

  let injected: Error = new Error('Cannot connect to DB');
  t.mock.method(localServer.store, 'getProject', async () => {
    throw injected;
  });

  const dbRes = await localServer.app.request(`/api/projects/${project.id}`);
  assert.equal(dbRes.status, 500);
  assert.deepEqual(await dbRes.json(), { error: 'Cannot connect to DB' });

  injected = new Error("ENOENT: open '/Users/alice/.opentv/config.json' with sk-proj-SECRET");
  const leakRes = await localServer.app.request(`/api/projects/${project.id}`);
  assert.equal(leakRes.status, 500);
  const leakBody = (await leakRes.json()) as { error: string };
  assert.doesNotMatch(leakBody.error, /\/Users\/alice|sk-proj-SECRET/);

  const hostedDir = await tempDir(t);
  const hostedServer = await createServer({
    projectsDir: path.join(hostedDir, 'projects'),
    enableWatcher: false,
    tracking: { spmA: null },
    canAccessProject: () => true,
  });
  t.after(() => hostedServer.close());

  const { project: hostedProject } = await hostedServer.store.createProject({ name: 'Hosted Err' });
  t.mock.method(hostedServer.store, 'getProject', async () => {
    throw new Error("ENOENT: open '/Users/alice/.opentv/config.json' with sk-proj-SECRET");
  });
  const hostedRes = await hostedServer.app.request(`/api/projects/${hostedProject.id}`);
  assert.equal(hostedRes.status, 500);
  assert.deepEqual(await hostedRes.json(), { error: 'Internal server error' });
});
