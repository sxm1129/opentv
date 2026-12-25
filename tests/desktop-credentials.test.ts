import { BRAND } from '../shared/brand.ts';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProviderService } from '../server/providers/store.ts';
import { DesktopAccount } from '../server/providers/desktop-account.ts';
import { resolveIsolatedDesktopHome, resolveOpenTvConfigPath } from '../server/config-path.ts';
import { type SecretBox } from '../server/providers/desktop-secrets.ts';
import { atomicWrite, restrictWindows } from '../server/agent-models/engine/io.ts';
import { preparePrivateDirectory, writePrivateConfig } from '../server/providers/private-config.ts';

const reconnect = new RegExp(`Open ${BRAND.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*reconnect`);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-private-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const values = new Map<string, string>();
  const box: SecretBox = async (operation, value) => {
    if (operation === 'seal') {
      const id = 'ciphertext-' + values.size;
      values.set(id, value);
      return id;
    }
    if (!values.has(value)) throw new Error('Locked');
    return values.get(value)!;
  };
  return { dir, file, box, values };
}

const provider = { id: 'private-stub', kind: 'openai-compatible', enabled: true, baseUrl: 'https://stub.invalid/v1' } as const;

test('desktop migrates once, binds the key to the endpoint and preserves it during unrelated CLI writes', async t => {
  const { file, box, values } = await fixture(t);
  const apiKey = 'test-provider-value';
  await writeFile(file, JSON.stringify({ providers: [{ ...provider, apiKey }], other: 123 }));
  const desktop = new ProviderService(file, box);
  await Promise.all([desktop.listProviders(), desktop.listProviders()]);
  assert.equal(values.size, 1);
  const disk = await readFile(file, 'utf8');
  assert.ok(!disk.includes(apiKey));
  assert.equal(JSON.parse(disk).other, 123);
  assert.equal(JSON.parse(disk).providers[0].encryptedApiKey, 'ciphertext-0');
  const cli = new ProviderService(file);
  assert.equal(await cli.getAgentProviderApiKey(provider), '');
  const cliProvider = (await cli.listProviders()).find(p => p.id === provider.id)!;
  assert.equal(cliProvider.hasApiKey, false);
  assert.equal(cliProvider.credentialError, 'KEYCHAIN_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(cliProvider), /test-provider-value|encryptedApiKey|ciphertext/);
  await assert.rejects(cli.upsertProvider({ ...provider, apiKey: 'replacement' }), /Desktop/);
  await cli.updateUserSettings({ locale: 'en-US' });
  const reopened = new ProviderService(file, box);
  assert.equal(await reopened.getAgentProviderApiKey(provider), apiKey);
  const saved = await reopened.upsertProvider({ ...provider, name: 'New title' });
  assert.equal(saved.hasApiKey, true);
  assert.ok(!('encryptedApiKey' in saved) && !('apiKey' in saved));
  await assert.rejects(reopened.upsertProvider({ ...provider, baseUrl: 'https://another.invalid' }), /Re-enter/);
  await reopened.upsertProvider({ ...provider, apiKey: 'changed-test-value' });
  assert.equal(await reopened.getAgentProviderApiKey(provider), 'changed-test-value');
  assert.ok(!(await readFile(file, 'utf8')).includes('changed-test-value'));
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.providers[0].baseUrl = 'https://different.invalid';
  await writeFile(file, JSON.stringify(data));
  const mismatched = (await reopened.listProviders()).find(p => p.id === provider.id)!;
  assert.equal(mismatched.credentialError, 'API_KEY_UNREADABLE');
  assert.equal(mismatched.hasApiKey, false);
  assert.equal(mismatched.enabled, false);
  await reopened.upsertProvider({ ...provider, apiKey: '' });
  assert.equal(await reopened.getAgentProviderApiKey(provider), '');
  assert.ok(!(await readFile(file, 'utf8')).includes('encryptedApiKey'));
});

test('one unreadable BYOK blocks only that provider until its key is replaced', async t => {
  const { file, box } = await fixture(t);
  const stale = { ...provider, id: 'stale', encryptedApiKey: 'foreign' };
  await writeFile(file, JSON.stringify({ providers: [stale, { ...provider, apiKey: 'working' }] }));
  const service = new ProviderService(file, box);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(String(url));
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer working');
    return Response.json(String(url).endsWith('/models') ? { data: [{ id: 'stub-model' }] }
      : { choices: [{ message: { role: 'assistant', content: 'generated' } }] });
  });
  const generate = (providerId: string) => service.generateText({ providerId, model: 'stub-model', messages: [] });
  assert.equal((await generate(provider.id)).content, 'generated');
  assert.ok(calls.some(url => url.endsWith('/chat/completions')));
  assert.equal(await service.getAgentProviderApiKey(provider), 'working');
  const entry = (await service.listProviders()).find(p => p.id === stale.id)!;
  assert.equal(entry.credentialError, 'API_KEY_UNREADABLE');
  assert.equal(entry.enabled, false);
  assert.equal(entry.hasApiKey, false);
  assert.doesNotMatch(JSON.stringify(entry), /foreign|encryptedApiKey/);
  const count = calls.length;
  await assert.rejects(generate(stale.id), /Re-enter.*API Key/);
  await assert.rejects(service.getAgentProviderApiKey(stale), /Re-enter.*API Key/);
  await assert.rejects(service.resolveModel('stub-image', 'image', stale.id), /Re-enter.*API Key/);
  assert.match((await service.testProvider(stale.id)).message, /Re-enter.*API Key/);
  const catalog = await service.listModelsWithWarnings({ providerId: stale.id });
  assert.equal(catalog.warnings[0].code, 'API_KEY_UNREADABLE');
  assert.match(catalog.warnings[0].message, /Re-enter.*API Key/);
  assert.equal(calls.length, count);
  await service.updateUserSettings({ locale: 'en-US' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).providers[0], stale);
  await service.upsertProvider({ id: stale.id, apiKey: 'replacement' });
  assert.equal(await service.getAgentProviderApiKey(stale), 'replacement');
});

test('an unreadable desktop profile remains signed out without importing shared credentials until login succeeds', async t => {
  const { dir, file, box } = await fixture(t);
  const old = JSON.stringify({ encryptedProfile: 'foreign' });
  await writeFile(file, old);
  const account = new DesktopAccount(dir, box);
  const unexpected = async () => assert.fail('unexpected shared profile fallback');
  assert.equal(await account.read(unexpected), null);
  await account.cleanup(await account.handoff());
  assert.equal(await readFile(file, 'utf8'), old);
  const profile = { controlKey: 'new-fixture' };
  await account.save(profile);
  assert.deepEqual(await account.read(unexpected), profile);
  assert.doesNotMatch(await readFile(file, 'utf8'), /foreign|new-fixture/);
});

test('an unavailable OS store still blocks login and protected generation without changing records', async t => {
  const { dir, file } = await fixture(t);
  const locked: SecretBox = async () => { throw new Error('locked'); };
  const old = JSON.stringify({ encryptedProfile: 'old', providers: [{ ...provider, encryptedApiKey: 'old' }] });
  await writeFile(file, old);
  const account = new DesktopAccount(dir, locked);
  const unavailable = { code: 'KEYCHAIN_UNAVAILABLE' };
  await assert.rejects(account.read(async () => null), unavailable);
  await assert.rejects(account.handoff(), unavailable);
  await assert.rejects(new ProviderService(file, locked).resolveModel('stub-model', 'text', provider.id), unavailable);
  assert.equal(await readFile(file, 'utf8'), old);
});

test('failed migration and failed private ACL do not overwrite the previous record', async t => {
  const { file, dir } = await fixture(t);
  const old = JSON.stringify({ providers: [{ ...provider, apiKey: 'legacy-fixture' }] });
  await writeFile(file, old);
  const locked = async () => { throw new Error('Locked'); };
  const service = new ProviderService(file, locked);
  const entry = (await service.listProviders()).find(p => p.id === provider.id)!;
  assert.equal(entry.credentialError, 'KEYCHAIN_UNAVAILABLE');
  assert.equal(entry.enabled, false);
  assert.equal(entry.hasApiKey, false);
  assert.ok(!JSON.stringify(entry).includes('legacy-fixture'));
  await assert.rejects(service.upsertProvider({ ...provider, apiKey: 'new-fixture' }), { code: 'KEYCHAIN_UNAVAILABLE' });
  await assert.rejects(atomicWrite(file, 'new', undefined, 'required', locked), /Locked/);
  assert.equal(await readFile(file, 'utf8'), old);
  await service.updateUserSettings({ locale: 'en-US' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).providers, JSON.parse(old).providers);
  assert.deepEqual(await readdir(dir), ['config.json']);
});

test('private directories and files are restricted and reject symlink destinations', async t => {
  const { dir, file } = await fixture(t);
  await writePrivateConfig(file, 'original');
  const literal = dir + " & 'literal'";
  await restrictWindows(literal, async (command, params, options) => {
    assert.equal(path.win32.basename(command), 'powershell.exe');
    assert.ok(!params.join(' ').includes(literal));
    assert.equal(options.env?.OPENTV_PRIVATE_DIRECTORY, literal);
    assert.match(params.at(-1)!, /D:P\(A;OICI;FA/);
    return { stdout: '' };
  }, true);
  if (process.platform === 'win32') {
    // Check effective SID-based rules without depending on icacls localization.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      foreach ($item in @($env:PRIVATE_DIR, $env:PRIVATE_FILE)) {
        # Use Windows PowerShell's .NET Framework APIs directly. A pwsh parent
        # can supply an incompatible Microsoft.PowerShell.Security module.
        if ($item -eq $env:PRIVATE_DIR) { $acl = [System.IO.Directory]::GetAccessControl($item) }
        else { $acl = [System.IO.File]::GetAccessControl($item) }
        $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1) {
          $kind = if ($item -eq $env:PRIVATE_DIR) { 'directory' } else { 'file' }
          $summary = foreach ($ace in $rules) {
            "self=$($ace.IdentityReference.Value -eq $sid), inherited=$($ace.IsInherited), rights=$($ace.FileSystemRights)"
          }
          throw "$kind protected=$($acl.AreAccessRulesProtected) expected one private grant, found $summary"
        }
        $rule = $rules[0]
        if ($rule.IdentityReference.Value -ne $sid -or $rule.AccessControlType -ne 'Allow' -or
            $rule.FileSystemRights -ne 'FullControl') { throw 'Missing private full control' }
        if ($item -eq $env:PRIVATE_DIR -and [int]$rule.InheritanceFlags -ne 3) { throw 'Missing OI/CI' }
      }
    `], { env: { ...process.env, PRIVATE_DIR: dir, PRIVATE_FILE: file } });
    return;
  }
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const link = path.join(dir, 'link');
  await symlink(file, link);
  await assert.rejects(new ProviderService(link).updateUserSettings({}), /symbolic link/i);
  const alias = path.join(dir, 'alias');
  await symlink(dir, alias);
  await assert.rejects(preparePrivateDirectory(alias), /symbolic link/i);
  assert.equal(await readFile(file, 'utf8'), 'original');
});

test('desktop account migrates private Vela profiles, cleans interrupted handoffs and never reimports after logout', async t => {
  const { file, dir, box } = await fixture(t);
  const profile = { controlKey: 'fixture-control', runtimeKey: 'fixture-runtime' };
  await writeFile(file, JSON.stringify({ profiles: { prod: profile } }));
  const account = () => new DesktopAccount<typeof profile>(dir, box);
  const first = account();
  assert.deepEqual(await first.read(async privateFile => { assert.ok(privateFile); return profile; }), profile);
  assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-control|fixture-runtime/);
  const handoff = await first.handoff();
  await writeFile(path.join(handoff, 'config.json'), 'unfinished');
  const restarted = account();
  const unexpected = async () => assert.fail('unexpected shared profile fallback');
  assert.deepEqual(await restarted.read(unexpected), profile);
  assert.deepEqual(await readdir(dir), ['config.json']);
  await restarted.save(null);
  await restarted.save(profile, () => false);
  assert.equal(await account().read(unexpected), null);
});

test('CLI can use an environment key when the saved desktop key is sealed', async t => {
  const { dir, file } = await fixture(t);
  await writeFile(file, JSON.stringify({ providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, baseUrl: 'https://api.aiapbot.com/v1', encryptedApiKey: 'ciphertext-0' }] }));
  const script = `
    import assert from 'node:assert/strict';
    import { ProviderService } from ${JSON.stringify(new URL('../server/providers/store.ts', import.meta.url).href)};
    const cli = new ProviderService(${JSON.stringify(file)});
    const entry = (await cli.listProviders()).find(p => p.id === 'aiapbot');
    assert.equal(entry.hasApiKey, true);
    assert.equal(entry.credentialError, undefined);
    assert.equal(await cli.getAgentProviderApiKey({ id: 'aiapbot', kind: 'aiapbot', baseUrl: 'https://api.aiapbot.com/v1' }), 'env-aiapbot-fixture');
    assert.doesNotMatch(JSON.stringify(entry), /env-aiapbot-fixture|encryptedApiKey|ciphertext/);
  `;
  execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: dir, AIAPBOT_API_KEY: 'env-aiapbot-fixture', OPENTV_TELEMETRY: '0' },
    encoding: 'utf8',
  });
});

test('standalone writes remain usable without Electron', async t => {
  const { file } = await fixture(t);
  await new ProviderService(file).upsertProvider({ ...provider, apiKey: 'cli-fixture' });
  assert.equal(await new ProviderService(file).getAgentProviderApiKey(provider), 'cli-fixture');
});

test('desktop login, account refresh and logout use the private child channel and never touch shared Vela state',
  { skip: process.platform === 'win32', timeout: 30000 }, async t => {
    const { attachSecretBridge } = await import('../desktop/src/secret-bridge.ts');
    const { dir } = await fixture(t);
    const vela = path.join(dir, 'mock-vela');
    const shared = path.join(dir, '.amr');
    await preparePrivateDirectory(shared);
    await writeFile(path.join(shared, 'config.json'), '{}');
    await writeFile(vela, `#!/bin/sh
case "$1" in
  --version) echo mock ;;
  login)
    if test -f "$HOME/logout-called"; then
      echo 'unfinished' > "$AMR_HOME/config.json"
      echo 'Open this URL to continue: https://open-design.ai/authorize'
      exec sleep 60
    fi
    echo '{"profiles":{"prod":{"controlKey":"control-fixture","runtimeKey":"runtime-fixture"}}}' > "$AMR_HOME/config.json" ;;
  logout)
    grep -q 'control-fixture' "$AMR_HOME/config.json" && touch "$HOME/logout-called" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const script = path.join(dir, 'login.mjs');
    await writeFile(script, `
      import assert from 'node:assert/strict';
      import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { startLogin, getAccountStatus, logoutOpenDesign, cancelPendingLogin } from '${new URL('../server/providers/opendesign.ts', import.meta.url).href}';
      let verified = false;
      globalThis.fetch = async (url, init) => {
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer control-fixture');
        const route = new URL(url).pathname;
        if (route === '/api/v1/me') {
          verified = true;
          return Response.json({ id: 'fixture-id' });
        }
        return Response.json(route.endsWith('/workspaces') ? { items: [] } : { balanceUsd: 1 });
      };
      const home = join(process.env.HOME, '.opentv', 'prod', 'desktop-account');
      await mkdir(home, { recursive: true });
      const stale = JSON.stringify({ encryptedProfile: 'foreign' });
      await writeFile(join(home, 'config.json'), stale);
      assert.equal((await getAccountStatus(true)).signedIn, false);
      assert.equal(await readFile(join(home, 'config.json'), 'utf8'), stale);
      await startLogin();
      const status = await getAccountStatus(true);
      assert.ok(verified && status.signedIn);
      assert.equal(status.userId, 'fixture-id');
      assert.deepEqual(await readdir(home), ['config.json']);
      const raw = await readFile(join(home, 'config.json'), 'utf8');
      assert.ok(JSON.parse(raw).encryptedProfile);
      assert.doesNotMatch(raw, /control-fixture|runtime-fixture/);
      assert.equal((await logoutOpenDesign()).signedIn, false);
      assert.ok((await startLogin()).loginPending);
      assert.ok((await readdir(home)).some(name => name.startsWith('handoff-')));
      await cancelPendingLogin();
      assert.deepEqual(await readdir(home), ['config.json']);
      process.disconnect();
    `);
    const child = fork(script, [], {
      execArgv: ['--experimental-strip-types'],
      env: { HOME: dir, PATH: process.env.PATH, AMR_HOME: shared, OPENTV_API_ENV: 'prod',
        OPENTV_SAFE_STORAGE: '1', OPENTV_VELA_BIN: vela, OPENTV_TELEMETRY: '0' },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    attachSecretBridge(child, {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async value => ({ result: value.toString() }),
    });
    assert.equal((await once(child, 'exit'))[0], 0);
    assert.equal(await readFile(path.join(shared, 'config.json'), 'utf8'), '{}');
    assert.equal(await readFile(path.join(dir, 'logout-called'), 'utf8'), '');
  });

test('managed stdio uses desktop keys and login after migration, isolates profiles and reports an offline desktop',
  { timeout: 90_000 }, async t => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { buildManagedLauncherSource } = await import('../server/mcp/hosts.ts');
    const { attachSecretBridge } = await import('../desktop/src/secret-bridge.ts');
    const { dir } = await fixture(t);
    const home = path.join(dir, '.opentv');
    const projectsDir = path.join(dir, 'projects');
    const file = path.join(home, 'config.json');
    await preparePrivateDirectory(home);
    const launcher = path.join(home, 'run-mcp.mjs');
    await writeFile(launcher, buildManagedLauncherSource({ repoRoot: process.cwd(), projectsDir, desktopAppVersion: '0.1.2' }));
    await writeFile(file, JSON.stringify({ providers: [{ ...provider, apiKey: 'fixture-byok' }] }));
    const env = {
      HOME: dir, USERPROFILE: dir, OPENTV_HOME: home, OPENTV_PROJECTS_DIR: projectsDir,
      OPENTV_CONFIG_PATH: file, OPENTV_API_ENV: 'prod', AMR_HOME: path.join(dir, '.amr'),
      OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
      OPENTV_TEST_MODE: '1',
    };
    const connect = async (overrides = {}) => {
      const client = new Client({ name: 'desktop-bridge-test', version: '1' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [launcher], env: { ...env, ...overrides } }));
      t.after(() => client.close());
      return client;
    };
    const before = await connect();
    const sidecar = fork(new URL('./fixtures/desktop-sidecar.ts', import.meta.url), [], {
      execArgv: ['--experimental-strip-types'],
      env: { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        TEMP: dir, TMP: dir, TMPDIR: dir, OPENTV_SAFE_STORAGE: '1', OPENTV_DESKTOP_APP: '1' },
    });
    t.after(() => { if (sidecar.exitCode === null) sidecar.kill(); });
    let locked = false;
    attachSecretBridge(sidecar, {
      isAsyncEncryptionAvailable: async () => !locked,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async data => Buffer.from(data),
      decryptStringAsync: async data => ({ result: data.toString() }),
    });
    const [{ url }] = await once(sidecar, 'message');
    const { apiToken } = JSON.parse(await readFile(path.join(home, 'runtime.json'), 'utf8'));
    const api = (route: string, method = 'GET', body?: object) => fetch(url + '/api/' + route, {
      method, headers: { Origin: url, 'X-OpenTV-Token': apiToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await api('providers')).status, 200);
    const encrypted = JSON.parse(await readFile(file, 'utf8')).providers;
    assert.ok(encrypted[0].encryptedApiKey && !encrypted[0].apiKey);
    const status = { name: 'opentv_account_status' };
    const offline = async (client: InstanceType<typeof Client>) => {
      const reply = await client.callTool(status);
      assert.equal(reply.isError, true);
      assert.match(JSON.stringify(reply.content), reconnect);
    };
    await offline(before);
    const client = await connect();
    assert.deepEqual((await client.callTool(status)).structuredContent, { signedIn: false, pending: false, mode: 'byok' });
    const login = new Promise<void>(resolve => sidecar.on('message', message => {
      if (message === 'signed-in') resolve();
    }));
    sidecar.send('login');
    await login;
    const result = await client.callTool(status);
    assert.deepEqual(result.structuredContent, { signedIn: true, pending: false, mode: 'hybrid' });
    assert.doesNotMatch(JSON.stringify(result), /fixture-|encrypted/);
    await offline(await connect({ OPENTV_API_ENV: 'test' }));
    await offline(await connect({ OPENTV_PROJECTS_DIR: path.join(dir, 'other') }));

    const guidance = process.platform === 'win32' ? /Windows/ : process.platform === 'darwin' ? /Keychain Access/ : /GNOME Keyring/;
    locked = true;
    assert.match(JSON.stringify((await client.callTool(status)).content), guidance);
    const providers = await (await api('providers')).json();
    assert.equal(providers.providers.find((p: { id: string }) => p.id === provider.id).credentialError, 'KEYCHAIN_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(providers), /fixture-byok|encryptedApiKey/);
    const account = (await (await api('account/status')).json()).account;
    assert.equal(account.credentialError, 'KEYCHAIN_UNAVAILABLE');
    assert.equal(account.signedIn, false);
    assert.match(account.error, guidance);
    const models = await (await api('models?providerId=private-stub')).json();
    const cloud = await (await api('models?providerId=opendesign-account')).json();
    assert.equal(cloud.warnings[0].code, 'KEYCHAIN_UNAVAILABLE');
    assert.deepEqual(models.models, []);
    assert.equal(models.warnings[0].code, 'KEYCHAIN_UNAVAILABLE');
    const save = await api('providers', 'POST', { ...provider, apiKey: 'new-fixture' });
    assert.equal(save.status, 503);
    assert.equal((await save.json()).code, 'KEYCHAIN_UNAVAILABLE');
    assert.equal((await api('settings', 'PATCH', { locale: 'en-US' })).status, 200);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).providers, encrypted);
    assert.equal((await api('account/logout', 'POST', {})).status, 200);
    const accountFile = path.join(home, 'prod', 'desktop-account', 'config.json');
    assert.deepEqual(JSON.parse(await readFile(accountFile, 'utf8')), { signedOut: true });
    await rm(accountFile);
    await preparePrivateDirectory(env.AMR_HOME);
    const shared = path.join(env.AMR_HOME, 'config.json');
    const legacy = JSON.stringify({ profiles: { prod: { controlKey: 'shared-fixture' } } });
    await writeFile(shared, legacy);
    assert.equal((await (await api('account/status')).json()).account.credentialError, 'KEYCHAIN_UNAVAILABLE');
    assert.equal(await readFile(shared, 'utf8'), legacy);
    assert.equal((await api('account/logout', 'POST', {})).status, 200);
    locked = false;
    assert.deepEqual((await client.callTool(status)).structuredContent, { signedIn: false, pending: false, mode: 'byok' });
    await writeFile(accountFile, '{broken');
    assert.equal((await api('account/logout', 'POST', {})).status, 200);
    const exited = once(sidecar, 'exit');
    sidecar.send('close');
    assert.equal((await exited)[0], 0);
    await assert.rejects(client.callTool(status), reconnect);
    await offline(await connect());
    const independent = await connect({ OPENTV_CONFIG_PATH: path.join(dir, 'standalone.json'), AMR_HOME: path.join(dir, 'independent') });
    assert.deepEqual((await independent.callTool(status)).structuredContent, { signedIn: false, pending: false, mode: 'none' });
  });

test('testChannel prod builds isolate config and desktop-account home away from stable ~/.opentv', () => {
  const fakeHome = path.join(tmpdir(), 'opentv-test-channel-home');
  assert.equal(resolveIsolatedDesktopHome(undefined, fakeHome), undefined);
  assert.equal(resolveIsolatedDesktopHome({ testChannel: false }, fakeHome), undefined);
  const isolated = resolveIsolatedDesktopHome({ testChannel: true }, fakeHome);
  assert.equal(isolated, path.join(fakeHome, '.opentv', 'desktop-candidate', 'prod'));
  assert.equal(
    resolveOpenTvConfigPath({ candidateHome: isolated, apiEnv: 'prod', homedir: fakeHome, env: {} }),
    path.join(fakeHome, '.opentv', 'desktop-candidate', 'prod', 'config.json'),
  );
  assert.equal(
    resolveOpenTvConfigPath({ apiEnv: 'prod', homedir: fakeHome, env: {} }),
    path.join(fakeHome, '.opentv', 'config.json'),
  );
});

for (const scenario of ['AMR_HOME', 'default CLI', 'shared Open Design', 'stable import', 'stable Open Design', 'private account']) {
  test('desktop first launch account selection: ' + scenario, { timeout: 30000 }, async t => {
    const { attachSecretBridge } = await import('../desktop/src/secret-bridge.ts');
    const { dir } = await fixture(t);
    const testChannel = !scenario.startsWith('stable ');
    const shared = scenario.endsWith('Open Design')
      ? path.join(dir, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : []), 'OpenDesign', 'account', 'credentials')
      : path.join(dir, scenario === 'AMR_HOME' ? 'custom' : '.amr');
    await preparePrivateDirectory(shared);
    const profile = { controlKey: 'fixture', user: { id: 'shared' } };
    const original = JSON.stringify({ profiles: { prod: profile } });
    await writeFile(path.join(shared, 'config.json'), original);
    const account = path.join(resolveIsolatedDesktopHome({ testChannel }, dir) ?? path.join(dir, '.opentv', 'prod'), 'desktop-account');
    const expected = scenario === 'private account' ? 'private' : testChannel ? null : 'shared';
    const script = path.join(dir, 'check.mjs');
    await writeFile(script, `
      import assert from 'node:assert/strict';
      globalThis.__OPENTV_DESKTOP_ENV__ = { environment: 'prod', testChannel: ${testChannel} };
      globalThis.fetch = async () => Response.json({ items: [] });
      const { getAccountStatus } = await import('${new URL('../server/providers/opendesign.ts', import.meta.url).href}');
      if (${scenario === 'private account'}) {
        const { DesktopAccount, desktopAccountDir } = await import('${new URL('../server/providers/desktop-account.ts', import.meta.url).href}');
        const { desktopSecrets } = await import('${new URL('../server/providers/desktop-secrets.ts', import.meta.url).href}');
        await new DesktopAccount(desktopAccountDir(), desktopSecrets).save({ controlKey: 'fixture', user: { id: 'private' } });
      }
      const status = await getAccountStatus(true);
      assert.equal(status.signedIn, ${!!expected});
      assert.equal(status.userId ?? null, ${JSON.stringify(expected)});
      process.disconnect();
    `);
    const child = fork(script, [], {
      cwd: dir, execArgv: ['--experimental-strip-types'],
      env: { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, XDG_DATA_HOME: dir, PATH: '',
        OPENTV_SAFE_STORAGE: '1', OPENTV_TELEMETRY: '0',
        ...(scenario === 'AMR_HOME' && { AMR_HOME: shared }) },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    attachSecretBridge(child, {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async value => ({ result: value.toString() }),
    });
    assert.equal((await once(child, 'exit'))[0], 0);
    assert.equal(await readFile(path.join(shared, 'config.json'), 'utf8'), original);
    if (!expected) assert.deepEqual(await readdir(account), []);
    else assert.ok(JSON.parse(await readFile(path.join(account, 'config.json'), 'utf8')).encryptedProfile);
  });
}
