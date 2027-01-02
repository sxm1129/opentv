import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'jsonc-parser';
import { parseDocument } from 'yaml';
import { ADAPTERS } from '../../server/agent-models/adapters/index.ts';
import { hermesAdapter as hermes } from '../../server/agent-models/adapters/hermes.ts';
import { opencodeAdapter as opencode } from '../../server/agent-models/adapters/opencode.ts';
import { enable, preview, restore } from '../../server/agent-models/engine/index.ts';
import { patchAsync } from '../../server/agent-models/engine/patch.ts';
import type { AgentContext, FileEdit, SwitchTarget } from '../../server/agent-models/types.ts';

const target: SwitchTarget = {
  linkBaseUrl: 'http://127.0.0.1:9876/',
  apiKey: randomUUID(),
  model: 'vendor/a.1',
  models: ['vendor/a.1', 'b'],
};

async function fixture(t: TestContext): Promise<AgentContext> {
  const home = await mkdtemp(join(tmpdir(), 'opentv-adapters-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return {
    home, env: {
      HOME: home, PATH: join(home, 'bin'),
      LOCALAPPDATA: join(home, 'local data'), APPDATA: join(home, 'roaming data'),
    }, platform: process.platform === 'win32' ? 'win32' : 'linux',
    async readText(file) {
      try {
        return await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    exists: async file => file.startsWith(home + sep) && await access(file).then(() => true, () => false), // fail-open: missing local file reports as non-existent
  };
}

async function put(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, { mode: 0o600 });
}

async function apply(ctx: AgentContext, plan: FileEdit) {
  assert.equal(plan.private, true);
  assert.equal(plan.edits.filter(edit => edit.secret).length, 1);
  assert.ok(plan.edits.every(edit => !!edit.secret === (edit.value === target.apiKey)));
  const text = await patchAsync(plan.format, await ctx.readText(plan.file) ?? '', plan.edits);
  await put(plan.file, text);
  return text;
}

test('version detection reads a local executable without requiring configuration', { skip: process.platform !== 'linux' }, async t => {
  const ctx = await fixture(t);
  await mkdir(join(ctx.home, 'bin'));
  for (const adapter of [opencode, hermes]) {
    const command = join(ctx.home, 'bin', adapter.id);
    await writeFile(command, '#!/bin/sh\n[ "$1" = "--version" ] && echo "v1.2.3"\n', { mode: 0o700 });
    const detected = await adapter.detect(ctx);
    assert.ok(detected.installed);
    assert.equal(detected.version, '1.2.3');
  }
});

test('engine redacts both keys, restricts permissions, restores prior settings and reports conflicts', async t => {
  for (const adapter of [opencode, hermes]) {
    const ctx = await fixture(t);
    const old = randomUUID();
    const plan = () => adapter.planEnable(ctx, target);
    const [{ file, format, edits }] = await plan();
    const original = await patchAsync(format, '', edits.map(edit => ({ ...edit, value: edit.secret ? old : 'original' })));
    await put(file, original);
    const verify = async () => (await adapter.verify(ctx, target)).ok;
    const { files, signature } = await preview(ctx.home, adapter.id, plan, target.apiKey);
    assert.ok(await ctx.readText(file) === original);
    await enable(ctx.home, adapter.id, target.model, plan, target.apiKey, signature, verify);
    const state = await readFile(join(ctx.home, '.opentv/agent-models/state.json'), 'utf8');
    for (const key of [old, target.apiKey]) assert.ok(!JSON.stringify(files).includes(key) && !state.includes(key));
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.ok(await verify());
    const changed = edits.find(edit => edit.path[0] === 'model' && edit.path.at(-1) !== 'provider')!;
    const current = await readFile(file, 'utf8');
    await put(file, await patchAsync(format, current, [{ path: changed.path, value: 'user-edit' }]));
    const conflicts = await restore(ctx.home, adapter.id);
    assert.deepEqual(conflicts.map(item => item.field), [changed.path.join('.')]);
    const restored = await readFile(file, 'utf8');
    assert.ok(restored.includes('user-edit') && restored.includes(old) && !restored.includes(target.apiKey));
  }
});

test('registered adapters detect an absent install, plan a new file and verify every field', async t => {
  for (const adapter of [opencode, hermes]) {
    const ctx = await fixture(t);
    assert.ok(ADAPTERS.includes(adapter));
    const detected = await adapter.detect(ctx);
    assert.equal(detected.installed, false);
    const plans = await adapter.planEnable(ctx, target);
    assert.equal(plans.length, 1);
    const [plan] = plans;
    assert.deepEqual(detected.configFiles, [plan.file]);
    assert.equal(await ctx.exists(plan.file), false);
    assert.equal((await adapter.verify(ctx, target)).ok, false);
    const text = await apply(ctx, plan);
    assert.equal((await adapter.detect(ctx)).installed, true);
    assert.ok((await adapter.verify(ctx, target)).ok);
    assert.ok((await adapter.verify(ctx, { ...target, model: 'b' })).problems.length);
    for (const edit of plan.edits) {
      await put(plan.file, await patchAsync(plan.format, text, [{ path: edit.path, value: 'changed' }]));
      const result = await adapter.verify(ctx, target);
      assert.ok(!result.ok && result.problems.includes(edit.path.join('.')));
      assert.ok(!JSON.stringify(result).includes(target.apiKey));
    }
  }
});

test('OpenCode selects directory and filename in order, keeping JSONC and other providers', async t => {
  const ctx = await fixture(t);
  if (process.platform !== 'win32') ctx.platform = 'darwin';
  assert.equal((await opencode.planEnable(ctx, target))[0].file, join(ctx.home, '.config/opencode/opencode.json'));
  ctx.env.XDG_CONFIG_HOME = join(ctx.home, 'xdg');
  assert.equal((await opencode.planEnable(ctx, target))[0].file, join(ctx.home, 'xdg/opencode/opencode.json'));
  const dir = ctx.env.OPENCODE_CONFIG_DIR = join(ctx.home, 'custom');
  const source = '{\n // keep me\n "provider": {"old": {"name": "Old"}}, "theme": "dark",\n}';
  await put(join(dir, 'config.json'), source);
  assert.equal((await opencode.planEnable(ctx, target))[0].file, join(dir, 'opencode.json'));
  assert.ok((await opencode.detect(ctx)).notes.some(note => note.includes('config.json')));
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const file = join(dir, name);
    await put(file, source);
    const [plan] = await opencode.planEnable(ctx, target);
    assert.equal(plan.file, file);
    assert.equal(await ctx.readText(file), source);
    const text = await apply(ctx, plan);
    assert.ok(text.includes('// keep me'));
    const config = parse(text, [], { allowTrailingComma: true });
    assert.equal(config.provider.old.name, 'Old');
    assert.equal(config.theme, 'dark');
    const go = config.provider['opentv-go'];
    assert.equal(go.npm, '@ai-sdk/openai-compatible');
    assert.equal(go.options.baseURL, 'http://127.0.0.1:9876/v1');
    assert.ok(go.options.apiKey === target.apiKey);
    assert.deepEqual(go.models, { 'vendor/a.1': { name: 'vendor/a.1' }, b: { name: 'b' } });
    assert.equal(config.model, 'opentv-go/vendor/a.1');
    assert.ok((await opencode.verify(ctx, target)).ok);
  }
});

test('OpenCode uses native settings for a v2 providers map', async t => {
  const ctx = await fixture(t);
  const file = join(ctx.home, '.config/opencode/opencode.json');
  await put(file, '{"providers":{"local":{}}}');
  const config = parse(await apply(ctx, (await opencode.planEnable(ctx, target))[0]));
  const go = config.providers['opentv-go'];
  assert.equal(go.package, '@opencode/ai/providers/openai-compatible');
  assert.ok(go.settings.apiKey === target.apiKey);
  assert.equal(go.settings.baseURL, 'http://127.0.0.1:9876/v1');
  assert.ok((await opencode.verify(ctx, target)).ok);
});

test('Hermes switches only the active profile and preserves unrelated YAML', async t => {
  const ctx = await fixture(t);
  const home = ctx.platform === 'win32' ? join(ctx.env.LOCALAPPDATA!, 'hermes') : join(ctx.home, '.hermes');
  const file = join(home, 'profiles/work/config.yaml');
  const original = '# my config\nmodel:\n  context_length: 4096\nproviders:\n  local: {}\nagent:\n  tools: [a, b]\n';
  await put(join(home, 'config.yaml'), original);
  await put(join(home, 'active_profile'), 'work\n');
  await put(file, original);
  const detection = await hermes.detect(ctx);
  assert.deepEqual(detection.configFiles, [file]);
  assert.ok(detection.notes.some(note => note.includes('profile')));
  const [plan] = await hermes.planEnable(ctx, target);
  assert.equal(plan.format, 'yaml');
  assert.equal(plan.file, file);
  assert.equal(await ctx.readText(file), original);
  const text = await apply(ctx, plan);
  assert.ok(text.includes('# my config'));
  const config = parseDocument(text).toJS();
  assert.deepEqual(config.model, { context_length: 4096, provider: 'opentv-go', default: target.model });
  assert.deepEqual(config.agent.tools, ['a', 'b']);
  assert.deepEqual(config.providers.local, {});
  const go = config.providers['opentv-go'];
  assert.equal(go.api_mode, 'chat_completions');
  assert.equal(go.base_url, 'http://127.0.0.1:9876/v1');
  assert.ok(go.api_key === target.apiKey);
  assert.ok((await hermes.verify(ctx, target)).ok);
  assert.equal(await ctx.readText(join(home, 'config.yaml')), original);
  ctx.env.HERMES_HOME = join(home, 'profiles/pinned');
  assert.equal((await hermes.planEnable(ctx, target))[0].file, join(home, 'profiles/pinned/config.yaml'));
});

test('platform-specific config locations use Windows separators and LocalAppData', async () => {
  const ctx: AgentContext = {
    platform: 'win32', home: 'C:\\Users\\dev', env: {}, exists: async () => false, readText: async () => null,
  };
  assert.equal((await opencode.detect(ctx)).configFiles[0], 'C:\\Users\\dev\\.config\\opencode\\opencode.json');
  assert.equal((await hermes.detect(ctx)).configFiles[0], 'C:\\Users\\dev\\AppData\\Local\\hermes\\config.yaml');
  ctx.env.PATH = ' "C:\\bin" ; "D:\\npm" ';
  ctx.exists = async file => file === 'D:\\npm\\opencode.cmd' || file === 'C:\\bin\\hermes.exe';
  assert.ok((await opencode.detect(ctx)).installed);
  assert.ok((await hermes.detect(ctx)).installed);
  ctx.env.LOCALAPPDATA = 'D:\\Local';
  assert.equal((await hermes.detect(ctx)).configFiles[0], 'D:\\Local\\hermes\\config.yaml');
  ctx.env.HERMES_DATA_DIR_SUFFIX = '-portable';
  ctx.readText = async file => file === 'D:\\Local\\hermes-portable\\active_profile' ? '\uFEFFwork\r\n' : null;
  ctx.exists = async file => file === 'D:\\Local\\hermes-portable\\profiles\\work';
  assert.equal((await hermes.detect(ctx)).configFiles[0], 'D:\\Local\\hermes-portable\\profiles\\work\\config.yaml');
  ctx.env.HERMES_HOME = 'D:\\custom';
  assert.equal((await hermes.detect(ctx)).configFiles[0], 'D:\\custom\\config.yaml');
});

test('invalid files and unsafe profile markers fail closed without exposing source text', async t => {
  const ctx = await fixture(t);
  for (const [adapter, input] of [
    [opencode, '{"disabled_providers":["opentv-go"]}'],
    [opencode, '{"provider": []}'],
    [hermes, 'model: example'],
    [hermes, '_config_version: 11'],
    [hermes, 'providers: []'],
    [opencode, '{"broken": "' + target.apiKey],
    [hermes, 'broken: ["' + target.apiKey],
  ] as const) {
    const [file] = (await adapter.detect(ctx)).configFiles;
    await put(file, input);
    const detection = await adapter.detect(ctx);
    assert.ok(detection.unsupportedReason);
    await assert.rejects(adapter.planEnable(ctx, target), error => !String(error).includes(target.apiKey));
    const result = await adapter.verify(ctx, target);
    assert.ok(!result.ok && !JSON.stringify([detection, result]).includes(target.apiKey));
  }
  const home = ctx.platform === 'win32' ? join(ctx.env.LOCALAPPDATA!, 'hermes') : join(ctx.home, '.hermes');
  await put(join(home, 'config.yaml'), '{}');
  await put(join(home, 'active_profile'), '../../elsewhere');
  await assert.rejects(hermes.planEnable(ctx, target));
  assert.ok((await hermes.detect(ctx)).unsupportedReason);
});

test('OpenCode honors explicit config, surfaces policies and rejects inline overrides', async t => {
  const ctx = await fixture(t);
  ctx.env.OPENCODE_CONFIG = 'relative.json';
  assert.match((await opencode.detect(ctx)).unsupportedReason!, /OPENCODE_CONFIG/);
  const file = ctx.env.OPENCODE_CONFIG = join(ctx.home, 'private', 'different.jsonc');
  await put(file, '{"providers":{},"policies":[{"action":"provider.use","effect":"deny"}]}');
  const info = await opencode.detect(ctx);
  assert.ok(info.notes.some(note => note.includes('provider.use')));
  assert.equal((await opencode.planEnable(ctx, target))[0].file, file);
  ctx.env.OPENCODE_CONFIG_CONTENT = target.apiKey;
  const blocked = await opencode.detect(ctx);
  assert.match(blocked.unsupportedReason!, /OPENCODE_CONFIG_CONTENT/);
  assert.ok(!JSON.stringify(blocked).includes(target.apiKey));
  await assert.rejects(opencode.planEnable(ctx, target), /OPENCODE_CONFIG_CONTENT/);
});

test('Hermes accepts nullable mappings and harmless warnings and normalizes profile paths', async t => {
  const ctx = await fixture(t);
  ctx.env.HERMES_HOME = 'relative';
  const invalid = await hermes.detect(ctx);
  assert.equal(invalid.installed, false);
  assert.match(invalid.unsupportedReason!, /绝对路径/);
  ctx.env.HERMES_HOME = '~/base/../hermes';
  const file = join(ctx.home, 'hermes', 'config.yaml');
  await put(file, 'model:\nproviders:\nextra: !custom example\n');
  assert.equal((await hermes.detect(ctx)).unsupportedReason, undefined);
  assert.equal((await hermes.planEnable(ctx, target))[0].file, file);
  ctx.platform = 'win32';
  ctx.env.HERMES_HOME = 'D:\\Profiles\\Work';
  ctx.readText = async file => file.endsWith('active_profile') ? 'unexpected' : null;
  assert.equal((await hermes.planEnable(ctx, target))[0].file, 'D:\\Profiles\\Work\\config.yaml');
});

test('Hermes projects the full catalog, removes stale routing and restores prior provider values', async t => {
  const ctx = await fixture(t);
  const file = (await hermes.planEnable(ctx, target))[0].file;
  const obsolete = ['api', 'url', 'key_env', 'api_key_env', 'key_cmd'];
  const old = randomUUID();
  const source = 'providers:\n  opentv-go:\n    enabled: false\n    models:\n      b: {context_length: 1000}\n'
    + obsolete.map(key => '    ' + key + ': ' + old + '\n').join('');
  await put(file, source);
  const plan = () => hermes.planEnable(ctx, target);
  const result = await preview(ctx.home, 'hermes', plan, target.apiKey);
  assert.ok(!JSON.stringify(result).includes(old));
  await enable(ctx.home, 'hermes', target.model, plan, target.apiKey, result.signature,
    async () => (await hermes.verify(ctx, target)).ok);
  const text = await readFile(file, 'utf8');
  const go = parseDocument(text).toJS().providers['opentv-go'];
  assert.ok(go.enabled && go.default_model === target.model);
  assert.deepEqual(go.models, { b: { context_length: 1000 }, 'vendor/a.1': {} });
  for (const key of obsolete) {
    assert.ok(!Object.hasOwn(go, key));
    await put(file, await patchAsync('yaml', text, [{ path: ['providers', 'opentv-go', key], value: 'override' }]));
    assert.equal((await hermes.verify(ctx, target)).ok, false);
  }
  await put(file, text + '\ntheme: dark\n');
  assert.deepEqual(await restore(ctx.home, 'hermes'), []);
  const restored = parseDocument(await readFile(file, 'utf8')).toJS();
  assert.ok(!restored.providers['opentv-go'].enabled);
  assert.equal(restored.theme, 'dark');
  assert.ok(obsolete.every(key => restored.providers['opentv-go'][key] === old));
});
