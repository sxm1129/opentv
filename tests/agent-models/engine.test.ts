import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { drifted, enable, preview, restore } from '../../server/agent-models/engine/index.ts';
import { atomicWrite, hash, readBytes, restrictWindows, withConfigLock } from '../../server/agent-models/engine/io.ts';
import { parseConfig, parseConfigAsync, patch, patchAsync } from '../../server/agent-models/engine/patch.ts';
import { locked, snapshotName, Transaction } from '../../server/agent-models/engine/transaction.ts';
import { SwitchError } from '../../server/agent-models/error.ts';
import { setupMcpHost } from '../../server/mcp/hosts.ts';
import type { AgentId, FileEdit } from '../../server/agent-models/types.ts';

async function sandbox(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-engine-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('patch preserves comments, unrelated tables, quoted keys, inline values, YAML anchors and CRLF', async () => {
  const edits = [{ path: ['model'], value: 'new' }];
  const json = patch('jsonc', '{\r\n  // keep\r\n  "model": "old",\r\n  "other": 1,\r\n}', edits);
  assert.ok(json.includes('// keep\r\n'));
  assert.match(json, /"other": 1/);
  const removed = patch('jsonc', '{ "x": 1, // keep y\n "y": 2, }', [{ path: ['x'], value: undefined }]);
  assert.match(removed, /keep y/);
  assert.deepEqual(parseConfig('jsonc', patch('jsonc', removed, [{ path: ['y'], value: undefined }])), {});
  const toml = 'model  = "old"  # pinned\n[other]\ntext = """\nmodel = "old"\n"""\n';
  assert.equal(patch('toml', toml, edits), toml.replace('"old"', '"new"'));
  assert.equal(patch('toml', 'a = { "b.c" = 1, d = 2 }', [{ path: ['a', 'b.c'], value: 3 }]),
    'a = { "b.c" = 3, d = 2 }');
  const yaml = await patchAsync('yaml', '# keep\nmodel: old\ninfo: &base\n  x: 1\ncopy: *base\n', edits);
  assert.match(yaml, /# keep/);
  assert.match(yaml, /&base/);
  assert.match(yaml, /copy: \*base/);
  assert.throws(() => patch('json', '{"x":}', edits));
  assert.throws(() => patch('toml', 'x = [', edits));
  await assert.rejects(() => patchAsync('yaml', 'x: [', edits));
});

async function apply(home: string, edits: FileEdit[], ok = true, id: AgentId = 'codex') {
  const plan = async () => edits;
  const { signature } = await preview(home, id, plan, 'fixture');
  await enable(home, id, 'model', plan, 'fixture', signature, async () => ok);
}

for (const external of [false, true]) {
  test('provider table and deleted settings restore ' + (external ? 'around external edits' : 'byte for byte'), async t => {
    const home = await sandbox(t);
    const file = path.join(home, 'config.toml');
    const settings = path.join(home, 'settings.json');
    const other = path.join(home, 'new.json');
    const start = '# keep\r\nmodel = "first"\r\n[mcp_servers.x]\r\nenabled = true\r\n';
    const original = '{ "env": { "ANTHROPIC_MODEL": "old" }, "test": true }\n';
    await writeFile(file, start);
    await writeFile(settings, original);
    const provider = ['model_providers', 'opendesign'];
    const plan: FileEdit[] = [
      { file, format: 'toml', edits: [
        { path: ['model'], value: 'second' },
        { path: [...provider, 'name'], value: 'GO' },
        { path: [...provider, 'base_url'], value: 'local' },
      ] },
      { file: settings, format: 'json', edits: [
        { path: ['env', 'ANTHROPIC_MODEL'], value: undefined },
        { path: ['new', 'value'], value: true },
      ] },
      { file: other, format: 'json', edits: [{ path: ['added'], value: 1 }] },
    ];
    await apply(home, plan);
    const tx = new Transaction(home);
    const backup = tx.backup(snapshotName({ file, before: Buffer.from(start), after: '' }));
    assert.equal(await readFile(backup, 'utf8'), start);
    if (process.platform !== 'win32') {
      for (const name of [file, backup, tx.state]) assert.equal((await stat(name)).mode & 0o777, 0o600);
    }
    plan[0].edits[0].value = 'third';
    await apply(home, plan);
    if (external) {
      await writeFile(file, (await readFile(file, 'utf8')).replace('enabled = true', 'enabled = false'));
      await writeFile(settings, (await readFile(settings, 'utf8')) + '\n');
    }
    assert.deepEqual(await restore(home, 'codex'), []);
    assert.equal(await readBytes(other), null);
    if (external) {
      const restored = await readFile(file, 'utf8');
      assert.doesNotMatch(restored, /model_providers/);
      assert.deepEqual(parseConfig('toml', restored), parseConfig('toml', start.replace('true', 'false')));
      assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), JSON.parse(original));
    } else {
      assert.equal(await readFile(file, 'utf8'), start);
      assert.equal(await readFile(settings, 'utf8'), original);
    }
  });
}

test('hash change at publication retries from current bytes', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config');
  await writeFile(file, 'old');
  let attempts = 0;
  await locked(home, async (tx, agents) => {
    const before = await readFile(file);
    if (++attempts === 1) await writeFile(file, 'external');
    await tx.commit(agents, {}, [{ file, before, after: before.toString() + ' updated' }]);
  });
  assert.equal(attempts, 2);
  assert.equal(await readFile(file, 'utf8'), 'external updated');
});

test('unversioned pending writes roll back on startup, including newly created files', async t => {
  const home = await sandbox(t);
  const tx = new Transaction(home);
  const file = path.join(home, 'config');
  const before = Buffer.from('before');
  const snapshot = snapshotName({ file, before, after: 'after' });
  await atomicWrite(tx.backup(snapshot), before);
  await writeFile(tx.state, JSON.stringify({ agents: {}, pending: [
    { file, before: hash(before), after: hash('after'), snapshot },
    { file: file + '-new', before: null, after: hash('after'), snapshot: '' },
  ] }));
  await writeFile(file, 'after');
  await writeFile(file + '-new', 'after');
  await locked(home, async () => undefined);
  assert.equal(await readFile(file, 'utf8'), 'before');
  assert.equal(await readBytes(file + '-new'), null);
  assert.deepEqual(JSON.parse(await readFile(tx.state, 'utf8')), { version: 1, agents: {} });
});

test('failed verification rolls back all writes', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'one');
  await writeFile(file, '{}');
  await assert.rejects(apply(home, [file, file + '-new'].map(file => ({
    file, format: 'json', edits: [{ path: ['model'], value: 'go' }],
  })), false), { code: 'write_failed' });
  assert.equal(await readFile(file, 'utf8'), '{}');
  assert.equal(await readBytes(file + '-new'), null);
});

test('MCP host setup waits for the agent transaction in another process', async t => {
  const home = await sandbox(t);
  const file = path.join(home, '.codex', 'config.toml');
  const moduleUrl = new URL('../../server/mcp/hosts.ts', import.meta.url).href;
  const script = `
    import { setupMcpHost } from ${JSON.stringify(moduleUrl)};
    process.stdout.write('ready');
    await setupMcpHost({ host: 'codex', transport: 'http', installSkills: false });
  `;
  const exited = await locked(home, async () => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = once(child, 'exit');
    await Promise.race([once(child.stdout, 'data'), done]);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(child.exitCode, null);
    assert.equal(await readBytes(file), null);
    await atomicWrite(file, 'model = "keep"\n');
    return { done };
  });
  assert.equal((await exited.done)[0], 0);
  const text = await readFile(file, 'utf8');
  assert.match(text, /model = "keep"/);
  assert.match(text, /\[mcp_servers.opentv\]/);
});

test('Windows permissions use the current SID and pass paths as literal arguments', async () => {
  const file = 'C:\\User Data\\config & settings.json';
  const calls: string[][] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([path.win32.basename(cmd), ...args]);
    return { stdout: '"sample","S-1-5-21-123"' };
  };
  await restrictWindows(file, run);
  await restrictWindows(file, run);
  assert.deepEqual(calls, [
    ['whoami.exe', '/user', '/fo', 'csv', '/nh'],
    ['icacls.exe', file, '/grant:r', '*S-1-5-21-123:F'],
    ['icacls.exe', file, '/inheritance:r'],
    ['icacls.exe', file, '/grant:r', '*S-1-5-21-123:F'],
    ['icacls.exe', file, '/inheritance:r'],
  ]);
});

test('deleted config drifts even for deletions alone and restore never resurrects it', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'settings.json');
  await writeFile(file, '{"model":"old"}');
  await apply(home, [{ file, format: 'json', edits: [{ path: ['model'], value: undefined }] }]);
  await rm(file);
  assert.equal(await drifted((await new Transaction(home).readState()).agents.codex!.files), true);
  const conflicts = await restore(home, 'all');
  assert.deepEqual(conflicts.map(c => [c.field, c.written]), [['model', '(deleted)']]);
  assert.equal(await readBytes(file), null);
});

test('deletion does not claim an empty container created later by the user', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'settings.json');
  await writeFile(file, '{}');
  await apply(home, [{ file, format: 'json', edits: [{ path: ['env', 'old'], value: undefined }] }]);
  await writeFile(file, '{"env":{}}');
  assert.deepEqual(await restore(home, 'all'), []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { env: {} });
});

test('restore all isolates invalid input and still restores another agent', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'broken.json');
  const other = path.join(home, 'other.json');
  const edits = [{ path: ['model'], value: 'go' }];
  await apply(home, [{ file, format: 'json', edits }]);
  const plan = async (): Promise<FileEdit[]> => [{ file: other, format: 'json', edits }];
  const { signature } = await preview(home, 'claude', plan, 'fixture');
  await enable(home, 'claude', 'go', plan, 'fixture', signature, async () => true);
  await writeFile(file, '{');
  assert.deepEqual(await restore(home, 'all'), [{ agent: 'codex', file, field: 'model', written: 'go' }]);
  assert.equal(await readBytes(other), null);
  assert.equal(await readFile(file, 'utf8'), '{');
});

test('a shared file staged for deletion stays deleted during restore all', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'shared.json');
  const plan = async (): Promise<FileEdit[]> => [{ file, format: 'json', edits: [{ path: ['a'], value: 1 }] }];
  await apply(home, await plan());
  const { signature } = await preview(home, 'claude', plan, 'fixture');
  await enable(home, 'claude', 'go', plan, 'fixture', signature, async () => true);
  assert.deepEqual((await restore(home, 'all')).map(c => c.agent), ['claude']);
  assert.equal(await readBytes(file), null);
});

test('field restore recovers deleted headers and tokens and overwritten TOML secrets then removes backups', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'settings.json');
  const config = path.join(home, 'config.toml');
  const original = { gateway: { customHeaders: { auth: 'original-header' } },
    env: { ANTHROPIC_API_KEY: 'original-key', ANTHROPIC_AUTH_TOKEN: 'original-token' } };
  const toml = '[model_providers.opendesign]\nexperimental_bearer_token = "original-token"\n[model_providers]\n';
  await writeFile(file, JSON.stringify(original));
  await writeFile(config, toml);
  const provider = ['model_providers', 'opendesign'];
  await apply(home, [
    { file, format: 'json', private: true, edits: [
      ['gateway', 'customHeaders'], ['env', 'ANTHROPIC_API_KEY'], ['env', 'ANTHROPIC_AUTH_TOKEN'],
    ].map(path => ({ path, secret: true, value: undefined })) },
    { file: config, format: 'toml', private: true, edits: [
      { path: [...provider, 'experimental_bearer_token'], value: 'fixture', secret: true },
      { path: [...provider, 'name'], value: 'go' },
    ] },
  ]);
  const tx = new Transaction(home);
  assert.doesNotMatch(await readFile(tx.state, 'utf8'), /original-|fixture/);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), user: true }));
  await writeFile(config, 'user = true\n' + await readFile(config, 'utf8'));
  assert.deepEqual(await restore(home, 'all'), []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...original, user: true });
  assert.deepEqual(parseConfig('toml', await readFile(config, 'utf8')), parseConfig('toml', 'user = true\n' + toml));
  assert.deepEqual(await readdir(tx.backup('')), []);
});

test('missing secret snapshot keeps the entire file and its state for retry', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'settings.json');
  await writeFile(file, '{"token":"old","model":"old"}');
  await apply(home, [{ file, format: 'json', edits: [
    { path: ['model'], value: 'go' }, { path: ['token'], secret: true, value: undefined },
  ] }]);
  const tx = new Transaction(home);
  const original = await tx.readState();
  await rm(tx.backup(original.agents.codex!.files[0].baseline!));
  const changed = '{"model":"go","user":true}';
  await writeFile(file, changed);
  assert.deepEqual((await restore(home, 'all')).map(c => c.written), ['••••••']);
  assert.equal(await readFile(file, 'utf8'), changed);
  assert.deepEqual(await tx.readState(), original);
});

test('TOML table replacements preserve prefixes, empty headers and unrelated siblings', () => {
  const input = '[a.b]\r\nx=1\r\n[other]\r\nz=3\r\n[a.b.child]\r\ny=2\r\n';
  const replace = (value: unknown) => patch('toml', input, [{ path: ['a', 'b'], value }]);
  assert.match(replace({ nested: { flag: true } }), /\[a\.b\.nested\]\r\nflag = true/);
  assert.match(replace({}), /\[a\.b\]\r\n/);
  assert.deepEqual(parseConfig('toml', replace(undefined)), parseConfig('toml', '[other]\nz=3'));
  assert.throws(() => patch('toml', '[[a]]\nx=1\n', [{ path: ['a', 0, 'x'], value: 2 }]), /array of TOML/);
  const inline = patch('toml', 'a = {}', [{ path: ['a'], value: { x: 1, omit: undefined } }]);
  assert.equal(inline, 'a = { x = 1 }');
});

test('whole TOML table edit restores nested original after unrelated changes', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config.toml');
  const before = '[a.b]\nx=1\n[a.b.child]\ny=2\n';
  await writeFile(file, before);
  await apply(home, [{ file, format: 'toml', edits: [{ path: ['a', 'b'], value: {} }] }]);
  await writeFile(file, 'user = 1\n' + await readFile(file, 'utf8'));
  assert.deepEqual(await restore(home, 'all'), []);
  assert.deepEqual(parseConfig('toml', await readFile(file, 'utf8')), parseConfig('toml', 'user = 1\n' + before));
});

test('YAML promotes null parents, tolerates warnings and restores null around user edits', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config.yaml');
  await writeFile(file, '\uFEFFproviders:\r\nlegacy: !custom value\r\n');
  await apply(home, [{ file, format: 'yaml', edits: [
    { path: ['providers', 'go', 'model'], value: 'go' },
    { path: ['providers', 'go', 'url'], value: 'local' },
  ] }]);
  const changed = await readFile(file, 'utf8');
  assert.match(changed, /^\uFEFFproviders:\r\n/);
  assert.doesNotMatch(changed, /\r\r/);
  await writeFile(file, changed + 'user: true\r\n');
  assert.deepEqual(await restore(home, 'all'), []);
  assert.deepEqual(await parseConfigAsync('yaml', await readFile(file, 'utf8')), { providers: null, legacy: 'value', user: true });
});

test('rollback continues past a missing snapshot and retains only failed intents for retry', async t => {
  const home = await sandbox(t);
  const tx = new Transaction(home);
  const before = Buffer.from('before');
  const pending = await Promise.all(['one', 'two'].map(async name => {
    const file = path.join(home, name);
    await writeFile(file, 'after');
    return { file, before: hash(before), after: hash('after'), snapshot: snapshotName({ file, before, after: 'after' }) };
  }));
  await atomicWrite(tx.backup(pending[0].snapshot), before);
  await tx.save({ agents: {}, pending });
  await assert.rejects(tx.load(), { code: 'recovery_failed' });
  assert.equal(await readFile(pending[0].file, 'utf8'), 'before');
  assert.deepEqual((await tx.readState()).pending, [pending[1]]);
  await atomicWrite(tx.backup(pending[1].snapshot), before);
  await tx.load();
  assert.equal(await readFile(pending[1].file, 'utf8'), 'before');
  assert.equal((await tx.readState()).pending, undefined);
});

test('failure before intent publication cleans snapshots without rewriting state', async t => {
  const home = await sandbox(t);
  const tx = new Transaction(home);
  const file = path.join(home, 'config');
  const save = t.mock.method(tx, 'save', async () => { throw new Error('disk full'); });
  await assert.rejects(tx.commit({}, {}, [{ file, before: Buffer.from('before'), after: 'after' }]), /disk full/);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(await readdir(tx.backup('')), []);
});

test('compromised lock cannot publish or roll back under a lost lease', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config');
  let compromise: (() => void) | undefined;
  t.mock.method(lockfile, 'lock', async (_dir: string, options: lockfile.LockOptions) => {
    compromise = () => options.onCompromised!(new Error('lost'));
    return async () => {};
  });
  await assert.rejects(locked(home, async (tx, agents) => {
    await tx.commit(agents, {}, [{ file, before: null, after: 'new' }], async () => {
      assert.doesNotThrow(() => compromise!());
      return true;
    });
  }), { code: 'lock_lost' });
  const tx = new Transaction(home);
  assert.equal((await tx.readState()).pending?.length, 1);
  await tx.load();
  assert.equal(await readBytes(file), null);
});

test('transient rename failures recheck the config and clean up temporary files', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config');
  await writeFile(file, 'old');
  t.mock.property(process, 'platform', 'win32');
  const rename = t.mock.method(fs, 'rename', async () => {
    await writeFile(file, 'external');
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  let checks = 0;
  await assert.rejects(atomicWrite(file, 'new', async () => {
    checks++;
    if (await readFile(file, 'utf8') !== 'old') throw new Error('changed');
  }), /changed/);
  assert.equal(checks, 2);
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(await readdir(home), ['config']);
  assert.equal(await readFile(file, 'utf8'), 'external');
});

test('MCP dry run does not acquire a lock or create state', async t => {
  const home = await sandbox(t);
  const lock = t.mock.method(lockfile, 'lock');
  await setupMcpHost({ host: 'codex', transport: 'http', installSkills: false, dryRun: true,
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  assert.equal(lock.mock.callCount(), 0);
  assert.deepEqual(await readdir(home), []);
});

test('an unrelated root TOML assignment leaves top-level arrays of tables intact', () => {
  const tables = '[[array]]\nname = "first"\n[[array]]\nname = "second"\n';
  const input = 'model = "old"\n' + tables;
  assert.equal(patch('toml', input, [{ path: ['model'], value: 'go' }]), 'model = "go"\n' + tables);
  assert.equal(patch('toml', tables, [{ path: ['model'], value: 'go' }]), 'model = "go"\n' + tables);
});

test('restore all isolates a config replaced by a directory and keeps its fields for retry', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config.json');
  const other = path.join(home, 'other.json');
  const edits = [{ path: ['model'], value: 'go' }, { path: ['provider'], value: 'example' }];
  await apply(home, [{ file, format: 'json', edits }]);
  await apply(home, [{ file: other, format: 'json', edits }], true, 'claude');
  const tx = new Transaction(home);
  const saved = (await tx.readState()).agents.codex;
  await rm(file);
  await mkdir(file);
  const conflicts = await restore(home, 'all');
  assert.deepEqual(conflicts.map(c => [c.agent, c.field]), [['codex', 'model'], ['codex', 'provider']]);
  assert.ok((await stat(file)).isDirectory());
  assert.equal(await readBytes(other), null);
  assert.deepEqual((await tx.readState()).agents, { codex: saved });
});

test('restore all masks a missing secret snapshot conflict and restores the other agent', async t => {
  const home = await sandbox(t);
  const file = path.join(home, 'config.json');
  const other = path.join(home, 'other.json');
  await writeFile(file, '{"token":"old","model":"old"}');
  await apply(home, [{ file, format: 'json', edits: [
    { path: ['token'], secret: true, value: 'fixture' }, { path: ['model'], value: 'go' },
  ] }]);
  await apply(home, [{ file: other, format: 'json', edits: [{ path: ['model'], value: 'go' }] }], true, 'claude');
  const tx = new Transaction(home);
  const saved = (await tx.readState()).agents.codex!;
  const switched = await readFile(file, 'utf8');
  await rm(tx.backup(saved.files[0].baseline!));
  const conflicts = await restore(home, 'all');
  assert.deepEqual(conflicts, [{ agent: 'codex', file, field: 'token', current: '••••••', written: '••••••' }]);
  assert.ok(await readFile(file, 'utf8') === switched);
  assert.equal(await readBytes(other), null);
  assert.deepEqual((await tx.readState()).agents, { codex: saved });
});

test('reading state again drops malformed peers from the previous read', async t => {
  const home = await sandbox(t);
  const tx = new Transaction(home);
  await atomicWrite(tx.state, '{"agents":{"codex":null}}');
  await tx.readState('status');
  assert.deepEqual(tx.invalid, { codex: null });
  await writeFile(tx.state, '{"agents":{}}');
  await tx.readState('status');
  assert.deepEqual(tx.invalid, {});
});

test('release failure reports lock loss only when work succeeded', async t => {
  const home = await sandbox(t);
  t.mock.method(lockfile, 'lock', async () => async () => { throw new Error('release failed'); });
  const original = new SwitchError('conflict');
  await assert.rejects(withConfigLock(home, async () => { throw original; }), error => error === original);
  await assert.rejects(withConfigLock(home, async () => true), { code: 'lock_lost' });
});

test('rollback stops immediately on lock loss without publishing a new intent', async t => {
  const home = await sandbox(t);
  const tx = new Transaction(home);
  const file = path.join(home, 'config.json');
  await writeFile(file, 'changed');
  t.mock.method(tx, 'snapshot', async () => { throw new SwitchError('lock_lost'); });
  const pending = [{ file, before: hash('old'), after: hash('changed'), snapshot: hash(file) + '-' + hash('old') }];
  await assert.rejects(tx.rollback({ agents: {}, pending }), { code: 'lock_lost' });
  assert.equal(await readBytes(tx.state), null);
  assert.equal(await readFile(file, 'utf8'), 'changed');
});
