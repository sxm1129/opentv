import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { configureCompatibleProxy } from './providers/compatible-proxy.ts';

const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'];

function httpProxyEndpoint(raw: string): string | undefined {
  if (!raw || /[\r\n]/.test(raw)) return;
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.port === '0') return;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.username || url.password ? url.href : url.origin;
  } catch {
    // fail-open: a malformed proxy URL is treated as absent.
    return;
  }
}

function proxyUrl(authority: string, protocol = 'http'): string | undefined {
  if (!authority || /[\s@/?#\\]/.test(authority)) return;
  const ipv6 = authority.match(/^([a-f0-9:]*:[a-f0-9:]*):(\d+)$/i);
  if (ipv6) authority = `[${ipv6[1]}]:${ipv6[2]}`;
  return httpProxyEndpoint(`${protocol}://${authority}`);
}

export function parseMacosScutilProxyOutput(stdout: string): NodeJS.ProcessEnv {
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of stdout.split(/\r?\n/).map(line => line.trim())) {
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) inExceptions = true;
    else if (line === '}') inExceptions = false;
    else if (inExceptions) {
      const match = line.match(/^\d+\s*:\s*(.+)$/);
      if (match) exceptions.push(match[1]);
    } else {
      const match = line.match(/^(\w+)\s*:\s*(.+)$/);
      if (match) scalars.set(match[1], match[2]);
    }
  }
  function endpoint(kind: string) {
    const host = scalars.get(kind + 'Proxy');
    const port = scalars.get(kind + 'Port');
    if (scalars.get(kind + 'Enable') === '1' && host && port) return proxyUrl(`${host}:${port}`);
  }
  if (scalars.get('ExcludeSimpleHostnames') === '1') exceptions.push('<local>');
  return { HTTP_PROXY: endpoint('HTTP'), HTTPS_PROXY: endpoint('HTTPS'), NO_PROXY: exceptions.join(',') };
}

export function parseWindowsInternetSettingsProxyOutput(stdout: string): NodeJS.ProcessEnv {
  function value(name: string) {
    return stdout.match(new RegExp(`^[ \\t]*${name}[ \\t]+REG_\\w+[ \\t]+(.+)$`, 'im'))?.[1].trim() ?? '';
  }
  const result: NodeJS.ProcessEnv = { NO_PROXY: value('ProxyOverride') };
  if (!/^(1|0x1)$/i.test(value('ProxyEnable'))) return result;
  const server = value('ProxyServer');
  function endpoint(raw: string) {
    const match = raw.match(/^(https?):\/\/(.+)$/i);
    return match ? proxyUrl(match[2], match[1]) : proxyUrl(raw);
  }
  if (server.includes('=')) {
    for (const segment of server.split(';')) {
      const [kind, raw] = segment.trim().split('=');
      if (raw && /^(http|https)$/i.test(kind)) result[kind.toUpperCase() + '_PROXY'] = endpoint(raw.trim());
    }
  } else {
    result.HTTP_PROXY = result.HTTPS_PROXY = endpoint(server);
  }
  return result;
}

export async function resolveSystemProxyEnv(
  platform = process.platform,
  run = promisify(execFile),
  env: NodeJS.ProcessEnv = {},
): Promise<NodeJS.ProcessEnv> {
  const options = { timeout: 1500, windowsHide: true, maxBuffer: 128 * 1024 };
  try {
    if (platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/scutil', ['--proxy'], options);
      return parseMacosScutilProxyOutput(String(stdout));
    }
    if (platform === 'win32') {
      const reg = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      const { stdout } = await run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], options);
      return parseWindowsInternetSettingsProxyOutput(String(stdout));
    }
  } catch {
    // fail-open: keep startup going when the OS proxy tools are unavailable.
  }
  return {};
}

function applyProxyEnv(env: NodeJS.ProcessEnv, next: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const value = next[key];
    if (!value) continue;
    env[key] = value;
    if (platform !== 'win32') env[key.toLowerCase()] = value;
  }
  const bypass = new Set(loopback);
  for (const token of (env.NO_PROXY ?? env.no_proxy ?? '').split(/[,;\s]+/).filter(Boolean)) {
    bypass.add(token === '<local>' ? 'localhost' : token.startsWith('*.') ? token.slice(1) : token);
  }
  env.NO_PROXY = [...bypass].join(',');
  if (platform !== 'win32') env.no_proxy = env.NO_PROXY;
}

export async function installStandaloneNetwork(
  parent: NodeJS.Process = process,
  resolve = resolveSystemProxyEnv,
): Promise<void> {
  const { env } = parent;
  if (env.OPENTV_DESKTOP_APP === '1' || env.OPENTV_NO_SYSTEM_PROXY === '1') return;
  const existing = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!existing) applyProxyEnv(env, await resolve(parent.platform, promisify(execFile), env), parent.platform);
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)) return;
  env.NODE_USE_ENV_PROXY = '1';
  const { setGlobalProxyFromEnv } = http as typeof http & {
    setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => () => void;
  };
  try {
    setGlobalProxyFromEnv?.(env);
  } catch {
    console.warn('[opentv] system proxy installation failed');
  }
  configureCompatibleProxy(env);
}
