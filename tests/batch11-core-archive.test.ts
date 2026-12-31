import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { receiveArchive } from '../server/projects/archive-upload.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createServer } from './fixtures/server.ts';

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function buildMultipartRequest(params: {
  boundary: string;
  nameField: string;
  filename: string;
  payload: Buffer;
}): Request {
  const { boundary, nameField, filename, payload } = params;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n`
        + 'Content-Disposition: form-data; name="name"\r\n\r\n'
        + `${nameField}\r\n`
        + `--${boundary}\r\n`
        + `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`
        + 'Content-Type: application/zip\r\n\r\n',
      'utf8',
    ),
    payload,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return new Request('http://127.0.0.1:43210/api/projects/import', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
}

test('resolveRequestOrigin normalizes and allowlists x-forwarded-proto on /api/mcp/config', async (t) => {
  const root = await tempDir(t, 'opentv-b11-proto-');
  const fakeHome = path.join(root, 'home');
  const opentvHome = path.join(root, 'opentv-home');
  const claudeDir = path.join(fakeHome, '.claude');
  const env = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    OPENTV_HOME: opentvHome,
    OPENTV_TELEMETRY: '0',
    PATH: '/usr/bin:/bin',
  };
  t.mock.property(process, 'env', env);

  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    skills: { homeDir: opentvHome, env },
    enableWatcher: false,
    writeRuntimeState: false,
    tracking: { spmA: null },
  });
  t.after(() => server.close());

  const cases: Array<{ header?: string; expectedEndpoint: string }> = [
    { header: undefined, expectedEndpoint: 'http://127.0.0.1:43210/mcp' },
    { header: 'https', expectedEndpoint: 'https://127.0.0.1:43210/mcp' },
    { header: 'https, http', expectedEndpoint: 'https://127.0.0.1:43210/mcp' },
    { header: '  HTTPS , http ', expectedEndpoint: 'https://127.0.0.1:43210/mcp' },
    { header: 'http, https', expectedEndpoint: 'http://127.0.0.1:43210/mcp' },
    { header: 'javascript', expectedEndpoint: 'http://127.0.0.1:43210/mcp' },
    { header: 'ftp, https', expectedEndpoint: 'http://127.0.0.1:43210/mcp' },
    { header: 'https://evil.example', expectedEndpoint: 'http://127.0.0.1:43210/mcp' },
  ];

  for (const tc of cases) {
    const headers: Record<string, string> = {};
    if (tc.header !== undefined) headers['x-forwarded-proto'] = tc.header;
    const res = await server.app.request('http://127.0.0.1:43210/api/mcp/config', { headers });
    assert.equal(res.status, 200, `expected 200 for x-forwarded-proto=${JSON.stringify(tc.header)}`);
    const body = (await res.json()) as { endpoint: string };
    assert.equal(
      body.endpoint,
      tc.expectedEndpoint,
      `unexpected endpoint for x-forwarded-proto=${JSON.stringify(tc.header)}`,
    );
  }
});

test('receiveArchive decodes UTF-8/CJK multipart filenames via defParamCharset utf8', async () => {
  const payload = Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary');
  const request = buildMultipartRequest({
    boundary: 'opentv-b11-utf8-boundary',
    nameField: '测试项目',
    filename: '测试项目-归档.zip',
    payload,
  });

  const upload = await receiveArchive(request, 1024);
  try {
    assert.equal(upload.name, '测试项目');
    assert.equal(upload.filename, '测试项目-归档.zip');
  } finally {
    await upload.dispose();
  }
});

test('concurrent createUserMaterial and deleteUserMaterial calls do not lose updates', async (t) => {
  const root = await tempDir(t, 'opentv-b11-materials-');
  const store = new ProjectStore(path.join(root, 'projects'));

  const makeInput = (label: string) => ({
    name: label,
    nameEn: label,
    category: 'style' as const,
    description: `description-${label}`,
    promptSnippet: `prompt-${label}`,
    tags: [label],
  });

  const seed = [];
  for (let i = 0; i < 5; i += 1) {
    seed.push(await store.createUserMaterial(makeInput(`seed-${i}`)));
  }
  const toDelete = seed.slice(0, 3).map((m) => m.id);
  const toKeep = seed.slice(3).map((m) => m.id);

  const created = await Promise.all([
    ...Array.from({ length: 12 }, (_, idx) => store.createUserMaterial(makeInput(`new-${idx}`))),
    ...toDelete.map((id) => store.deleteUserMaterial(id).then(() => null)),
  ]);
  const createdIds = created.flatMap((item) => (item ? [item.id] : []));
  assert.equal(createdIds.length, 12);

  const userOnly = (await store.listMaterials()).filter((m) => m.source === 'user');
  const actualIds = userOnly.map((m) => m.id);
  assert.equal(new Set(actualIds).size, actualIds.length, 'material IDs must be unique');
  for (const id of [...createdIds, ...toKeep]) {
    assert.ok(actualIds.includes(id), `expected material ${id} to persist`);
  }
  for (const id of toDelete) {
    assert.ok(!actualIds.includes(id), `expected material ${id} to be deleted`);
  }

  // Scoped userDataRoot may not exist on disk yet before concurrent creates.
  await store.withUserDataScope({ accountId: 'acc-1', workspaceId: 'ws-1' }, async () => {
    const scoped = await Promise.all(
      Array.from({ length: 6 }, (_, idx) => store.createUserMaterial(makeInput(`scoped-${idx}`))),
    );
    const listed = (await store.listMaterials()).filter((m) => m.source === 'user');
    assert.equal(listed.length, 6);
    for (const item of scoped) {
      assert.ok(listed.some((m) => m.id === item.id));
    }
  });
});
