// Adapted from nexu-io/open-design packages/platform/src/proxy-env.ts
// (a23b2a34, Apache-2.0). Use async, bounded OS reads in the Electron main
// process. Chromium handles PAC, so keep bypass lists even without a fixed proxy.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const proxyKeys = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
// fetch uses bracketed IPv6 hosts, node:http compares the bare address.
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'];

function normalizeBypassToken(token: string): string[] {
  if (token === '<local>') return ['<local>', ...loopback, '.local'];
  if (token.startsWith('*.')) return [token.slice(1)];
  return [token];
}

// A malformed inherited value could otherwise break Node startup or the
// first fetch, including requests to localhost. Never log a credentialed URL.
function httpProxyEndpoint(raw: string): string | undefined {
  if (!raw || /[\r\n]/.test(raw)) return;
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.port === '0') return;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.username || url.password ? url.href : url.origin;
  } catch { // fail-open: malformed inherited proxy URL is ignored without logging
    return;
  }
}

// Later sources override earlier ones. Lowercase wins within each source,
// matching Node. Union bypass lists so a shell override cannot drop loopback.
export function mergeProxyAwareEnv(platform: NodeJS.Platform, ...sources: NodeJS.ProcessEnv[]): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  const bypass = new Set(loopback);
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (value == null) continue;
      const canonical = key.toUpperCase();
      if (canonical === 'NO_PROXY') {
        for (const token of value.split(/[,;\s]+/).filter(Boolean)) {
          for (const entry of normalizeBypassToken(token)) bypass.add(entry);
        }
      } else if (proxyKeys.has(canonical)) {
        const raw = (source[canonical.toLowerCase()] ?? value).trim();
        const endpoint = canonical === 'ALL_PROXY' ? raw : httpProxyEndpoint(raw);
        if (endpoint) merged[canonical] = endpoint;
        else delete merged[canonical];
      } else {
        merged[key] = value;
      }
    }
  }
  // Undici only recognizes a global wildcard when it is the entire value.
  merged.NO_PROXY = bypass.has('*') ? '*' : [...bypass].join(',');
  if (platform !== 'win32') {
    for (const key of proxyKeys) {
      if (merged[key]) merged[key.toLowerCase()] = merged[key];
    }
  }
  return merged;
}

// Node initializes its proxy agents at startup. Never feed them an invalid
// URI, a SOCKS endpoint, or credentials parsed out of a PAC response.
export function proxyUrl(authority: string, protocol = 'http'): string | undefined {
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

export async function resolveSystemProxyEnv(): Promise<NodeJS.ProcessEnv> {
  const run = promisify(execFile);
  const options = { timeout: 1500, windowsHide: true, maxBuffer: 128 * 1024 };
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/scutil', ['--proxy'], options);
      return parseMacosScutilProxyOutput(stdout);
    }
    if (process.platform === 'win32') {
      const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      const { stdout } = await run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], options);
      return parseWindowsInternetSettingsProxyOutput(stdout);
    }
  } catch {
    // fail-open: Chromium may still resolve a working proxy without access to OS tools.
  }
  return {};
}
