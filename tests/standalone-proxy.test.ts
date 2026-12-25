import assert from 'node:assert/strict';
import test from 'node:test';
import { configureCompatibleProxy, proxyOptions } from '../server/providers/compatible-proxy.ts';
import {
  installStandaloneNetwork,
  parseMacosScutilProxyOutput,
  parseWindowsInternetSettingsProxyOutput,
} from '../server/system-proxy.ts';

function fakeProcess(env: NodeJS.ProcessEnv): NodeJS.Process {
  return { env, platform: 'darwin' } as NodeJS.Process;
}

test('standalone proxy parser reads a fixed macOS system proxy', () => {
  const parsed = parseMacosScutilProxyOutput(`
    HTTPEnable : 1
    HTTPProxy : 127.0.0.1
    HTTPPort : 7897
    HTTPSEnable : 1
    HTTPSProxy : 127.0.0.1
    HTTPSPort : 7897
    ExceptionsList : <array> {
      0 : *.local
    }
  `);
  assert.equal(parsed.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(parsed.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(parsed.NO_PROXY, '*.local');
});

test('standalone proxy parser reads a Windows system proxy', () => {
  const parsed = parseWindowsInternetSettingsProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride  REG_SZ    localhost;127.*
  `);
  assert.equal(parsed.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(parsed.HTTPS_PROXY, 'http://127.0.0.1:7897');
});

test('standalone network installs the system proxy unless desktop or an override owns it', async t => {
  t.after(() => configureCompatibleProxy({}));

  const installed = fakeProcess({});
  await installStandaloneNetwork(installed, async () => ({
    HTTP_PROXY: 'http://127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    NO_PROXY: '*.local',
  }));
  assert.equal(installed.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(installed.env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(proxyOptions?.httpsProxy, 'http://127.0.0.1:7897');

  const optedOut = fakeProcess({ OPENTV_NO_SYSTEM_PROXY: '1' });
  configureCompatibleProxy({});
  await installStandaloneNetwork(optedOut, async () => ({ HTTPS_PROXY: 'http://127.0.0.1:7897' }));
  assert.equal(optedOut.env.HTTPS_PROXY, undefined);
  assert.equal(proxyOptions?.httpsProxy, undefined);

  const overridden = fakeProcess({ HTTPS_PROXY: 'http://127.0.0.1:8000' });
  await installStandaloneNetwork(overridden, async () => ({ HTTPS_PROXY: 'http://127.0.0.1:7897' }));
  assert.equal(overridden.env.HTTPS_PROXY, 'http://127.0.0.1:8000');
  assert.equal(proxyOptions?.httpsProxy, 'http://127.0.0.1:8000');

  const desktop = fakeProcess({ OPENTV_DESKTOP_APP: '1' });
  configureCompatibleProxy({});
  await installStandaloneNetwork(desktop, async () => ({ HTTPS_PROXY: 'http://127.0.0.1:7897' }));
  assert.equal(desktop.env.HTTPS_PROXY, undefined);
  assert.equal(proxyOptions?.httpsProxy, undefined);
});
