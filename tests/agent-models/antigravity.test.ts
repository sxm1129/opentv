import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { dirname, posix } from 'node:path';
import { test, type TestContext } from 'node:test';
import { antigravityAdapter as adapter, windowsProbeEnv } from '../../server/agent-models/adapters/antigravity.ts';
import { preview, enable, restore } from '../../server/agent-models/engine/index.ts';
import { ADAPTERS } from '../../server/agent-models/adapters/index.ts';
import type { AgentContext, SwitchTarget } from '../../server/agent-models/types.ts';

const { join } = posix;
const target: SwitchTarget = {
  linkBaseUrl: 'https://link.invalid/', apiKey: randomUUID(), model: 'b', models: ['a', 'b', 'a'],
};
const current = '.gemini/config/config.json';
const legacy = '.antigravity/settings.json';
const settings = '.gemini/antigravity-cli/settings.json';

async function fixture(t: TestContext, platform: AgentContext['platform'] = 'linux') {
  const root = await mkdtemp(join(tmpdir(), 'opentv-agy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = platform === 'win32' ? 'C:\\Users\\Tester' : root;
  // Keep all system locations virtual, even on a host with Antigravity installed.
  const system = new Map<string, string>();
  const local = (file: string) => file.startsWith(root + '/');
  const ctx: AgentContext = {
    platform, home, env: { HOME: home, PATH: '' },
    exists: async file => system.has(file) || (local(file) && await access(file).then(() => true, () => false)), // fail-open: missing local file reports as non-existent
    readText: async file => system.get(file) ?? (local(file) ? readFile(file, 'utf8').catch(() => null) : null), // fail-open: missing or unreadable local file reads as null
  };
  async function put(name: string, content: string) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return { ctx, put, system };
}

test('registered once, no install, required user guidance', async t => {
  assert.equal(ADAPTERS.filter(a => a.id === adapter.id).length, 1);
  const { ctx } = await fixture(t);
  const result = await adapter.detect(ctx);
  assert.equal(result.installed, false);
  assert.deepEqual(result.configFiles, [join(ctx.home, current), join(ctx.home, legacy)]);
  for (const phrase of ['200K', 'Google', '重启', '新终端']) assert.ok(result.notes.join('').includes(phrase));
});

for (const [release, active] of [['2.15.0', legacy], ['2.29.9', legacy], ['2.30.0', current], ['3.0.0', current]]) {
  test(`macOS ${release} selects ${active} even with both files present`, async t => {
    const { ctx, put, system } = await fixture(t, 'darwin');
    system.set('/Applications/Antigravity.app/Contents/Info.plist',
      `<key>CFBundleShortVersionString</key>\n<string>${release}</string>`);
    await put(current, '{}');
    await put(legacy, '{}');
    const result = await adapter.detect(ctx);
    assert.equal(result.version, release);
    assert.equal(result.unsupportedReason, undefined);
    assert.equal(result.configFiles[0], join(ctx.home, active));
    const plan = await adapter.planEnable(ctx, target);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].file, join(ctx.home, active));
  });
}

test('Windows paths, per-user desktop, bundled agy, policy and environment overrides', async t => {
  const { ctx, system } = await fixture(t, 'win32');
  ctx.env.LocalAppData = 'D:\\Local';
  ctx.env.ProgramData = 'D:\\Data';
  system.set('D:\\Local\\Programs\\Antigravity\\Antigravity.exe', '');
  system.set('D:\\Local\\Programs\\Antigravity\\resources\\app\\package.json', '{"version":"2.29.1"}');
  system.set('D:\\Local\\agy\\bin\\agy.exe', '');
  const result = await adapter.detect(ctx);
  assert.equal(result.installed, true);
  assert.equal(result.version, '2.29.1');
  assert.match(result.notes.join(''), /agy：已检测/);
  assert.equal(result.configFiles[0], 'C:\\Users\\Tester\\.antigravity\\settings.json');
  system.set('D:\\Data\\Antigravity\\admin_settings.json', '{"models":{}}');
  ctx.env.agy_llm_gateway_api_key = target.apiKey;
  const blocked = await adapter.detect(ctx);
  assert.match(blocked.unsupportedReason!, /admin_settings.*AGY_LLM_GATEWAY/);
  assert.ok(!JSON.stringify(blocked).includes(target.apiKey));
  await assert.rejects(adapter.planEnable(ctx, target), /admin_settings/);
});

test('Windows finds agy in a quoted PATH entry surrounded by whitespace', async t => {
  const { ctx, system } = await fixture(t, 'win32');
  ctx.env.Path = 'C:\\Other;  "D:\\Agent Tools\\bin"  ;C:\\Last';
  system.set('D:\\Agent Tools\\bin\\agy.exe', '');
  assert.equal((await adapter.detect(ctx)).installed, true);
});

test('Linux ignores the IDE and rejects a pre-2.15 desktop', async t => {
  const { ctx, system } = await fixture(t);
  system.set('/opt/Antigravity/antigravity', '');
  system.set('/opt/Antigravity/resources/app/package.json', '{"version":"2.9.0"}');
  system.set('/opt/Antigravity/resources/app/product.json', '{}');
  assert.equal((await adapter.detect(ctx)).installed, false);
  system.delete('/opt/Antigravity/resources/app/product.json');
  assert.match((await adapter.detect(ctx)).unsupportedReason!, /2\.15/);
  await assert.rejects(adapter.planEnable(ctx, target), /2\.15/);
});

test('agy version is independent of desktop cutoffs and Gemini mode is never overwritten', async t => {
  const { ctx, put, system } = await fixture(t);
  const bin = join(ctx.home, 'bin');
  ctx.env.PATH = bin;
  await mkdir(bin);
  if (process.platform === 'linux') {
    await symlink(process.execPath, join(bin, 'agy'));
    assert.equal((await adapter.detect(ctx)).version, process.versions.node);
  }
  await put(settings, '{"modelProvider":"gemini"}');
  assert.match((await adapter.detect(ctx)).unsupportedReason!, /Gemini/);
  await put('.gemini/antigravity/state', '');
  assert.match((await adapter.detect(ctx)).unsupportedReason!, /Gemini/);
  system.set('/usr/share/antigravity/antigravity', '');
  system.set('/usr/share/antigravity/resources/app.asar', '');
  const result = await adapter.detect(ctx);
  assert.equal(result.unsupportedReason, undefined);
  assert.match(result.notes.join(''), /Gemini/);
  assert.deepEqual((await adapter.planEnable(ctx, target)).map(p => p.file), [join(ctx.home, current)]);
});

for (const file of [legacy, current]) {
  test(`unknown version uses ${file}, plans privately and verifies every field without leaking values`, async t => {
    const { ctx, put } = await fixture(t);
    const original = '{"gateway":{"customHeaders":{"x-goog-api-key":"placeholder"}},"theme":"dark"}';
    await put(file, original);
    const [plan] = await adapter.planEnable(ctx, target);
    assert.equal(plan.file, join(ctx.home, file));
    assert.equal(plan.private, true);
    assert.equal(plan.format, 'json');
    assert.equal(await ctx.readText(plan.file), original);
    const config = JSON.parse(original);
    for (const { path: [section, field], value, secret } of plan.edits) {
      assert.equal(!!secret, field === 'apiKey' || field === 'customHeaders');
      config[section] ??= {};
      if (value === undefined) delete config[section][field];
      else config[section][field] = value;
    }
    assert.ok(config.gateway.apiKey === target.apiKey);
    const { apiKey, ...gateway } = config.gateway;
    assert.deepEqual(gateway, { enabled: true, url: 'https://link.invalid', wireProtocol: 'openai' });
    assert.deepEqual(config.models, { defaultModelId: 'b', list: [{ modelId: 'a' }, { modelId: 'b' }] });
    await put(file, JSON.stringify(config));
    assert.deepEqual(await adapter.verify(ctx, target), { ok: true, problems: [] });
    for (const { path: [section, field] } of plan.edits) {
      const drifted = structuredClone(config);
      drifted[section][field] = 'changed';
      await put(file, JSON.stringify(drifted));
      const check = await adapter.verify(ctx, target);
      assert.equal(check.ok, false);
      assert.ok(check.problems.some(p => p.includes(`${section}.${field}`)));
      assert.ok(!JSON.stringify(check).includes(apiKey));
    }
  });
}

test('missing, malformed and incompatible configs fail verification without exposing source text', async t => {
  const { ctx, put } = await fixture(t);
  assert.equal((await adapter.verify(ctx, target)).ok, false);
  for (const text of ['null', '[]', '{"gateway":false}', '{"models":[]}', target.apiKey + '{']) {
    await put(current, text);
    await assert.rejects(adapter.planEnable(ctx, target), (err: Error) => !err.message.includes(target.apiKey));
    const result = await adapter.verify(ctx, target);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(target.apiKey));
  }
});

for (const file of [current, legacy]) {
  test(`engine round-trip for ${file} preserves unrelated fields and redacts secrets`, async t => {
    const { ctx, put } = await fixture(t);
    const old = randomUUID();
    const original = {
      gateway: { enabled: false, apiKey: old, customHeaders: { 'x-goog-api-key': old } },
      models: { defaultModelId: 'old', list: [{ modelId: 'old' }] },
      plugins: ['keep'],
    };
    await put(file, JSON.stringify(original));
    const plan = () => adapter.planEnable(ctx, target);
    const result = await preview(ctx.home, adapter.id, plan, target.apiKey);
    assert.ok(![target.apiKey, old].some(value => JSON.stringify(result).includes(value)));
    await enable(ctx.home, adapter.id, target.model, plan, target.apiKey, result.signature,
      async () => (await adapter.verify(ctx, target)).ok);
    const active = join(ctx.home, file);
    assert.deepEqual(JSON.parse(await readFile(active, 'utf8')).plugins, original.plugins);
    const state = await readFile(join(ctx.home, '.opentv/agent-models/state.json'), 'utf8');
    assert.ok(![target.apiKey, old].some(value => state.includes(value)));
    const changed = JSON.parse(await readFile(active, 'utf8'));
    assert.ok(!('customHeaders' in changed.gateway));
    changed.plugins.push('user edit');
    original.plugins.push('user edit');
    await put(file, JSON.stringify(changed));
    assert.equal((await restore(ctx.home, adapter.id)).length, 0);
    assert.ok(isDeepStrictEqual(JSON.parse(await readFile(active, 'utf8')), original));
  });
}

test('a binary user-local macOS plist still identifies the desktop and respects administrator policy', async t => {
  const { ctx, system, put } = await fixture(t, 'darwin');
  await put('Applications/Antigravity.app/Contents/Info.plist', 'bplist');
  const read = ctx.readText;
  ctx.readText = file => file.endsWith('Info.plist') ? Promise.reject(new Error('binary plist')) : read(file);
  const found = await adapter.detect(ctx);
  assert.equal(found.installed, true);
  assert.equal(found.version, undefined);
  system.set('/Library/Application Support/Antigravity/admin_settings.json', '{"models":{}}');
  assert.match((await adapter.detect(ctx)).unsupportedReason!, /admin_settings/);
});

test('policy blocks only invalid, unreadable or routing-related admin settings and non-empty overrides', async t => {
  const { ctx, system } = await fixture(t);
  const admin = '/etc/antigravity/admin_settings.json';
  ctx.env.AGY_LLM_GATEWAY_URL = '  ';
  system.set(admin, '\uFEFF{"other":{"models":[]}}');
  assert.equal((await adapter.detect(ctx)).unsupportedReason, undefined);
  for (const policy of ['null', '[]', '{', '{"gateway":false}', '{"models":null}']) {
    system.set(admin, policy);
    assert.match((await adapter.detect(ctx)).unsupportedReason!, /admin_settings/);
  }
  const read = ctx.readText;
  ctx.readText = file => file === admin ? Promise.reject(new Error('unreadable')) : read(file);
  assert.match((await adapter.detect(ctx)).unsupportedReason!, /admin_settings/);
});

test('Linux resolves desktop symlinks and reads version suffixes and BOM metadata', { skip: process.platform !== 'linux' }, async t => {
  const { ctx, put } = await fixture(t);
  await put('release/antigravity', '');
  await mkdir(join(ctx.home, '.local/bin'), { recursive: true });
  await symlink(join(ctx.home, 'release/antigravity'), join(ctx.home, '.local/bin/antigravity'));
  for (const [v, file] of [['2.29.1-beta.1', legacy], ['2.30.0-rc.1', current], ['2.30.1+build', current]]) {
    await put('release/resources/app/package.json', '\uFEFF' + JSON.stringify({ version: v }));
    const info = await adapter.detect(ctx);
    assert.equal(info.version, v.split(/[-+]/)[0]);
    assert.equal(info.configFiles[0], join(ctx.home, file));
  }
});

test('agy probe is neutral, does not update and enforces its standalone minimum version', { skip: process.platform !== 'linux' }, async t => {
  const { ctx, put } = await fixture(t);
  await put('.gemini/antigravity/state', '');
  assert.equal((await adapter.detect(ctx)).installed, false);
  ctx.env.PATH = join(ctx.home, 'bin');
  await mkdir(ctx.env.PATH);
  for (const version of ['1.2.14', '1.2.15']) {
    await writeFile(join(ctx.env.PATH, 'agy'),
      `#!/bin/sh\n[ "$PWD" = / ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] && echo v${version}\n`, { mode: 0o700 });
    const info = await adapter.detect(ctx);
    assert.equal(info.version, version);
    assert.equal(!!info.unsupportedReason, version === '1.2.14');
  }
});

test('Windows native probe keeps required variables with normalized casing', async t => {
  const { ctx } = await fixture(t, 'win32');
  assert.equal(windowsProbeEnv(ctx, 'test').SYSTEMROOT, 'C:\\Windows');
  ctx.env = { SystemRoot: 'D:\\Win', windir: 'win', Temp: 'tmp', UserProfile: 'user', Path: 'bin' };
  assert.deepEqual(windowsProbeEnv(ctx, 'test'), {
    SYSTEMROOT: 'D:\\Win', WINDIR: 'win', TEMP: 'tmp', USERPROFILE: 'user', PATH: 'bin', AGY_DESKTOP_FILE: 'test',
  });
});

test('gateway plans remove the API suffix and omit blank model IDs', async t => {
  const { ctx } = await fixture(t);
  const [plan] = await adapter.planEnable(ctx, { ...target, models: [' ', '', 'b'], linkBaseUrl: 'https://link.invalid/v1/' });
  assert.equal(plan.edits.find(e => e.path[1] === 'url')?.value, 'https://link.invalid');
  assert.deepEqual(plan.edits.find(e => e.path[1] === 'list')?.value, [{ modelId: 'b' }]);
});

test('agy discovery uses toolchain bins and isolates the sidecar environment', { skip: process.platform !== 'linux' }, async t => {
  const { ctx } = await fixture(t);
  Object.assign(ctx.env, { ELECTRON_RUN_AS_NODE: '1', OPENTV_DESKTOP_APP: '1', OPENTV_PARENT_PID: '32', HTTPS_PROXY: 'keep' });
  const bin = join(ctx.home, '.volta/bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'agy'), `#!/bin/sh
[ -z "$ELECTRON_RUN_AS_NODE$OPENTV_DESKTOP_APP$OPENTV_PARENT_PID" ] &&
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] && [ "$HTTPS_PROXY" = keep ] && echo v1.2.15
`, { mode: 0o700 });
  assert.equal((await adapter.detect(ctx)).version, '1.2.15');
});
