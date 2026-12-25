import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import roots from '../desktop/config/runtime-config-roots.json' with { type: 'json' };
import { nextSequence, publishConfig } from '../scripts/release/runtime-config.ts';
import { RuntimeConfigStore } from '../server/signed-config/store.ts';
import { parseEd25519PublicKey, verifyRevocations, verifySignedConfigEnvelope, type Channel } from '../server/signed-config/verifier.ts';
import { defaultRuntimeConfig } from '../shared/runtime-config.ts';

const cli = resolve('scripts/sign-desktop-config.ts');
const workflow = parse(readFileSync('.github/workflows/desktop-signed-config.yml', 'utf8'));
const payload = { product: 'opentv', channel: 'test', ...defaultRuntimeConfig, notices: [{ en: 'Hello', zh: '你好' }] };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  const save = (name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data));
  const phrase = randomBytes(32).toString('hex');
  writeFileSync(join(dir, 'pass'), phrase + '\r\n', { mode: 0o600 });
  const encrypted = ['--passphrase-file', 'pass'];
  function run(ok: boolean, ...args: string[]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: dir, encoding: 'utf8' });
    if (result.error) throw result.error;
    const logs = result.stdout + result.stderr;
    assert.ok(!logs.includes(phrase) && !logs.includes('PRIVATE KEY'));
    assert.equal(result.status, ok ? 0 : 1, args[0]);
    if (args[0] !== 'verify') assert.equal(result.stdout, '');
  }
  function keygen(name: string, encrypt: boolean, ok = true) {
    run(ok, 'keygen', '--private-out', name, '--public-out', name + '.pub', '--spki-out', name + '.spki',
      ...(encrypt ? encrypted : []));
  }
  keygen('root', true);
  const pin = read('root.spki').trim();
  save('roots.json', { test: pin, stable: pin });
  save('payload.json', payload);
  const issue = ['issue-cert', '--key-id', 'day-1', '--root-key', 'root', '--daily-pub', 'daily.pub', ...encrypted];
  const revoke = ['sign-revocations', '--root-key', 'root', ...encrypted];
  const sign = ['sign', '--daily-key', 'daily', '--cert', 'cert.json', '--channel', 'test',
    '--payload', 'payload.json', '--sequence', '7', '--out', 'test.json'];
  return { dir, read, save, run, keygen, pin, issue, revoke, sign, encrypted };
}

test('desktop pins are distinct, canonical Ed25519 public keys', () => {
  const stable = parseEd25519PublicKey(roots.stable);
  const testKey = parseEd25519PublicKey(roots.test);
  assert.ok(!stable.equals(testKey));
});

test('pinned channels start with defaults and silently throttle missing config responses', async t => {
  const home = mkdtempSync(join(tmpdir(), 'opentv-missing-config-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const warnings = t.mock.method(console, 'warn', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  for (const channel of ['test', 'stable'] as const) {
    let now = Date.now();
    const urls: string[] = [];
    const response = Promise.withResolvers<Response>();
    const store = new RuntimeConfigStore({ home, channel, rootSpki: roots[channel], now: () => now,
      fetcher: async url => {
        urls.push(String(url));
        return response.promise;
      },
    });
    store.start();
    t.after(() => store.close());
    assert.deepEqual(store.current(), defaultRuntimeConfig);
    response.resolve(new Response(null, { status: 404 }));
    await store.refresh();
    await store.refresh();
    assert.deepEqual(urls, ['https://releases.open-design.ai/opentv/desktop/config/' + channel + '.json']);
    assert.deepEqual(store.current(), defaultRuntimeConfig);
    now += 30 * 60_000;
    await store.refresh();
    assert.equal(urls.length, 2);
    assert.deepEqual(store.current(), defaultRuntimeConfig);
  }
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal(errors.mock.callCount(), 0);
});

test('channel payloads ship the exact built-in defaults', () => {
  for (const channel of ['test', 'stable']) {
    assert.deepEqual(JSON.parse(readFileSync('desktop/config/runtime-config/' + channel + '.payload.json', 'utf8')),
      { product: 'opentv', channel, ...defaultRuntimeConfig });
  }
});

test('keygen rejects occupied and overlapping paths without leaving a private key', t => {
  const { dir, run, read } = fixture(t);
  const original = read('root.spki');
  for (const spki of ['root.spki', './new-key', 'new.pub']) {
    run(false, 'keygen', '--private-out', 'new-key', '--public-out', 'new.pub', '--spki-out', spki);
    assert.equal(existsSync(join(dir, 'new-key')), false);
    assert.equal(existsSync(join(dir, 'new.pub')), false);
  }
  assert.equal(read('root.spki'), original);
  run(false, 'keygen', '--private-out', 'new-key', '--public-out', 'new.pub', '--spki-out', 'missing/key.spki');
  assert.equal(existsSync(join(dir, 'new-key')), false);
});

test('encrypted root and daily CLI round trip through the desktop store and verifier', async t => {
  const { dir, read, save, run, keygen, pin, issue, revoke, sign, encrypted } = fixture(t);
  keygen('daily', true);
  for (const key of ['daily', 'root']) {
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, key)).mode & 0o777, 0o600);
    assert.ok(read(key).startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----'));
    assert.ok(parseEd25519PublicKey(read(key + '.spki').trim()).equals(createPublicKey(read(key + '.pub'))));
  }
  keygen('root', false, false);
  run(false, 'sign-revocations', '--root-key', 'root', '--revoked', 'day-0', '--out', 'bad.json');
  run(false, ...issue.map(s => s === 'daily.pub' ? 'root.pub' : s), '--out', 'same-key.json');
  run(true, ...issue, '--ttl-hours', '24', '--out', 'cert.json');
  run(true, ...revoke, '--revoked', 'day-0', '--out', 'old.json');
  run(true, ...sign, ...encrypted, '--revocations', 'old.json');
  const signed = JSON.parse(read('test.json'));
  const store = new RuntimeConfigStore({ home: dir, channel: 'test', rootSpki: pin, fetcher: async () => Response.json(signed) });
  await store.refresh();
  assert.deepEqual(store.current().notices, payload.notices);
  await store.close();

  function check(expected: boolean, config: unknown, channel: Channel = 'test', minimum = 7, rootPin = pin) {
    const root = parseEd25519PublicKey(rootPin);
    const now = Date.now();
    const verify = () => verifySignedConfigEnvelope(config, root, channel, now, new Set(verifyRevocations(config, root, now)), minimum);
    if (expected) assert.doesNotThrow(verify);
    else assert.throws(verify);
    save('check.json', config);
    save('check-roots.json', { [channel]: rootPin });
    run(expected, 'verify', '--channel', channel, '--roots', 'check-roots.json', '--config', 'check.json',
      '--min-sequence', String(minimum));
  }
  check(true, signed);
  writeFileSync(join(dir, 'oversized.json'), read('test.json') + ' '.repeat(65536));
  run(false, 'verify', '--channel', 'test', '--roots', 'roots.json', '--config', 'oversized.json');
  check(false, { ...signed, payload: { ...payload, notices: [] } });
  check(false, signed, 'stable');
  check(false, signed, 'test', 8);
  check(false, signed, 'test', 7, read('daily.spki').trim());
  run(true, ...issue, '--not-before', new Date(Date.now() - 3600_000).toISOString(),
    '--not-after', new Date(Date.now() - 60_000).toISOString(), '--out', 'expired.json');
  const expired = { ...signed, certificate: JSON.parse(read('expired.json')) };
  check(false, expired);
  run(true, ...revoke, '--revoked', 'day-0,day-1', '--out', 'revoked.json');
  check(false, { ...signed, revocations: JSON.parse(read('revoked.json')) });
  check(false, { ...signed, revocations: { ...signed.revocations, revokedKeyIds: [] } });

  // A renewal still has to advance past the last authenticated, expired release.
  assert.equal(await nextSequence('test', pin, dir, async () => Response.json(expired)), 8);
  await assert.rejects(nextSequence('test', pin, dir, async () => Response.json({ ...signed, sequence: 8 })));
});

test('sign rejects unknown nested fields, bad bounds, mismatched keys and invalid sequences before writing', t => {
  const { read, save, run, keygen, issue, sign } = fixture(t);
  keygen('daily', false);
  assert.ok(read('daily').startsWith('-----BEGIN PRIVATE KEY-----'));
  run(true, ...issue, '--out', 'cert.json');
  for (const fields of [
    { product: 'other' }, { channel: 'stable' }, { unknown: true }, { featureFlags: { pricingPageEnable: true } },
    { notices: [{ en: 'Hello', url: 'invalid' }] }, { notices: [{ en: ' ' }] }, { recommendedMinVersion: '1.2' },
  ]) {
    save('payload.json', { ...payload, ...fields });
    run(false, ...sign);
  }
  save('payload.json', payload);
  for (const sequence of ['0', '1.5', '9007199254740992']) run(false, ...sign.map(s => s === '7' ? sequence : s));
  keygen('other', false);
  run(false, ...sign.map(s => s === 'daily' ? 'other' : s));
  run(true, ...sign);
});

test('manual publication is main-only, dry by default, and checks the channel pin before signing', async t => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const { inputs } = workflow.on.workflow_dispatch;
  assert.deepEqual(inputs.channel.options, ['test', 'stable']);
  assert.equal(inputs.publish.type, 'boolean');
  assert.equal(inputs.publish.default, false);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const job = workflow.jobs.sign;
  assert.equal(job.if, "github.repository_id == '1501536807' && github.ref == 'refs/heads/main'");
  const steps: { uses?: string; run?: string; if?: string; env?: Record<string, string> }[] = job.steps;
  assert.match(steps[0].run!, /test "\$GITHUB_REF" = refs\/heads\/main/);
  for (const step of steps) if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
  const index = (part: string) => steps.findIndex(step => (step.run ?? step.uses)?.includes(part));
  const order = ['runtime-config.ts next', 'sign-desktop-config.ts sign', 'sign-desktop-config.ts verify', 'upload-artifact', 'runtime-config.ts publish'].map(index);
  assert.ok(order.every((n, i) => n >= 0 && (!i || n > order[i - 1])));
  assert.match(steps[order[2]].run!, /--roots desktop\/config\/runtime-config-roots.json/);
  assert.equal(steps[order[4]].if, 'inputs.publish == true');
  assert.doesNotMatch(JSON.stringify(steps.slice(0, order[4])), /CLOUDFLARE_R2/);
  const { dir, pin } = fixture(t);
  await assert.rejects(nextSequence('test', null, dir, async () => assert.fail('null pin must stop before fetch')), /Missing pinned/);
  assert.equal(await nextSequence('stable', pin, dir, async (url, options) => {
    assert.equal(url, 'https://releases.open-design.ai/opentv/desktop/config/stable.json');
    assert.equal(options?.redirect, 'error');
    return new Response(null, { status: 404 });
  }), 1);
  for (const status of [200, 302, 503]) {
    await assert.rejects(nextSequence('test', pin, dir, async () => new Response('{}', { status })));
  }
});

test('workflow signs without exposing the private file and conditionally puts only the verified JSON', t => {
  const { dir, read, run, keygen, issue, revoke, save, pin } = fixture(t);
  keygen('daily', false);
  run(true, ...issue, '--out', 'cert.json');
  const env = { ...process.env, CHANNEL: 'test', RUNNER_TEMP: dir, KEY_PEM: read('daily'),
    CERT_JSON: read('cert.json'), REVOCATIONS_JSON: '', NEXT: '1' };
  const steps: { run?: string }[] = workflow.jobs.sign.steps;
  const shell = (command: string) => spawnSync('bash', ['-eo', 'pipefail', '-c', command], { env, encoding: 'utf8' });
  const signCommand = steps.find(s => s.run?.includes('sign-desktop-config.ts sign'))!.run!;
  // Newer CI shells tolerate a bare empty array under set -u, unlike macOS Bash 3.2.
  assert.ok(signCommand.includes('${extra[@]+"${extra[@]}"}'));
  function signStep() {
    const signing = shell(signCommand);
    assert.ok(!(signing.stdout + signing.stderr).includes('PRIVATE KEY'));
    assert.equal(signing.status, 0);
  }
  signStep();
  assert.equal(JSON.parse(read('test.json')).revocations, undefined);
  const verify = steps.find(s => s.run?.includes('sign-desktop-config.ts verify'))!.run!;
  assert.equal(shell(verify.replace('desktop/config/runtime-config-roots.json', '"$RUNNER_TEMP/roots.json"')).status, 0);
  const written: unknown[] = [];
  const put = (...args: unknown[]) => { written.push(args); };
  publishConfig('test', pin, dir, { get: () => undefined, put });
  assert.deepEqual(written, [['opentv/desktop/config/test.json', join(dir, 'test.json'), undefined,
    { contentType: 'application/json', cacheControl: 'no-cache' }]]);
  // A cached public 404 can race a successful first write at the origin.
  assert.throws(() => publishConfig('test', pin, dir, { get: () => 'etag', put }), /Public and R2 configs differ/);
  save('live.json', JSON.parse(read('test.json')));
  save('previous.json', {});
  assert.throws(() => publishConfig('test', pin, dir, { get: () => 'etag', put }), /differ/);
  save('previous.json', JSON.parse(read('test.json')));
  assert.throws(() => publishConfig('test', pin, dir, { get: () => 'etag', put }), /sequence/);
  run(true, ...revoke, '--revoked', 'day-0', '--out', 'revocations.json');
  env.REVOCATIONS_JSON = read('revocations.json');
  env.NEXT = '2';
  rmSync(join(dir, 'test.json'));
  signStep();
  const next = JSON.parse(read('test.json'));
  assert.deepEqual(next.revocations, JSON.parse(env.REVOCATIONS_JSON));
  assert.throws(() => publishConfig('test', pin, dir, { get: () => undefined, put }), /disappeared/);

  // Revocations have their own root signature, independent of the payload.
  const old = { ...JSON.parse(read('live.json')), revocations: next.revocations };
  save('live.json', old);
  save('previous.json', old);
  delete next.revocations;
  save('test.json', next);
  assert.throws(() => publishConfig('test', pin, dir, { get: () => 'etag', put }), /Preserve all previously revoked/);
  assert.equal(written.length, 1);
});

test('only stable runtime config signing waits for runtime-config-stable approval', () => {
  const environment = (channel: string) => new Function('inputs', 'return ' + workflow.jobs.sign.environment.slice(3, -2))({ channel });
  assert.equal(environment('stable'), 'runtime-config-stable');
  assert.equal(environment('test'), '');
});
