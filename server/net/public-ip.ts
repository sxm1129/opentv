import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export const BLOCKED_IPV4_SUBNETS: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
];

const blocked = new BlockList();
for (const range of BLOCKED_IPV4_SUBNETS) {
  const [ip, bits] = range.split('/');
  blocked.addSubnet(ip, Number(bits), 'ipv4');
}

// Allow only globally routed IPv6 unicast, excluding transition and documentation ranges.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const) {
  blocked.addSubnet(ip, bits, 'ipv6');
}

export type DnsResolver = (
  hostname: string,
  options: { all: true; order: 'ipv4first' },
) => Promise<Array<{ address: string; family: number }>>;

export type UrlPolicy = 'public-https' | 'public-http-or-https' | 'same-origin-or-public';

export interface PublicUrlOptions {
  policy?: UrlPolicy;
  /** Required when policy is 'same-origin-or-public' to allow loopback/LAN solely for that origin. */
  allowedOrigin?: string;
  /** Allow explicit ports < 1024 other than 80/443 (defaults to false). */
  allowNonStandardLowPorts?: boolean;
  /** Optional origin allowlist for strict callers such as schema fetches. */
  allowedOrigins?: readonly string[];
  /** Custom error factory for domain-specific error types. */
  makeError?: (reason: string) => Error;
  resolve?: DnsResolver;
}

export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return !host || /(?:^|\.)(?:localhost|local|internal)$/.test(host);
}

const fakeIpV4 = new BlockList();
fakeIpV4.addSubnet('198.18.0.0', 15, 'ipv4');

export function isFakeIpV4(address: string): boolean {
  const normalized = normalizeHostname(address);
  return isIP(normalized) === 4 && fakeIpV4.check(normalized, 'ipv4');
}

export function isIpBlocked(address: string): boolean {
  const normalized = normalizeHostname(address);
  const family = isIP(normalized);
  if (family === 4) return blocked.check(normalized, 'ipv4');
  if (family === 6) return !globalV6.check(normalized, 'ipv6') || blocked.check(normalized, 'ipv6');
  return true;
}

function defaultUnsafeError(reason: string): Error {
  return new Error(`Unsafe URL rejected: ${reason}`);
}

function checkSyntax(raw: string, opts: PublicUrlOptions): { url: URL; host: string; sameOrigin: boolean } {
  const makeError = opts.makeError ?? defaultUnsafeError;
  const policy = opts.policy ?? 'public-http-or-https';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw makeError('URL is malformed.');
  }
  const allowedProtocols = policy === 'public-https' ? ['https:'] : ['http:', 'https:'];
  if (!allowedProtocols.includes(url.protocol) || url.username || url.password) {
    throw makeError(policy === 'public-https' ? 'URL must be a public https address.' : 'URL must be a public http or https address.');
  }
  if (opts.allowedOrigins?.length && !opts.allowedOrigins.includes(url.origin)) {
    throw makeError('URL origin is not allowed.');
  }
  const sameOrigin = policy === 'same-origin-or-public' && Boolean(opts.allowedOrigin) && url.origin === opts.allowedOrigin;
  const host = normalizeHostname(url.hostname);
  if (sameOrigin) {
    return { url, host, sameOrigin: true };
  }
  if (isBlockedHostname(host)) {
    throw makeError('URL host is not a public address.');
  }
  const port = Number(url.port);
  if (!opts.allowNonStandardLowPorts && url.port && port !== 80 && port !== 443 && port < 1024) {
    throw makeError('URL port is not allowed.');
  }
  if (isIP(host) && isIpBlocked(host)) {
    throw makeError('URL IP is not a public address.');
  }
  return { url, host, sameOrigin: false };
}

export function assertPublicUrlSyntax(raw: string, opts: PublicUrlOptions = {}): { url: URL; host: string; sameOrigin: boolean } {
  return checkSyntax(raw, opts);
}

export async function resolveAndValidatePublicUrl(
  raw: string,
  opts: PublicUrlOptions = {},
): Promise<{ url: URL; address?: string; family?: 4 | 6; sameOrigin: boolean }> {
  const { url, host, sameOrigin } = checkSyntax(raw, opts);
  if (sameOrigin) {
    return { url, sameOrigin: true };
  }
  const makeError = opts.makeError ?? defaultUnsafeError;
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url, address: host, family: literalFamily, sameOrigin: false };
  }
  const resolve = opts.resolve ?? ((name, options) => dns.lookup(name, options));
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolve(host, { all: true, order: 'ipv4first' });
  } catch {
    throw makeError('URL host could not be resolved.');
  }
  if (!addresses.length || addresses.some((entry) => isIpBlocked(entry.address))) {
    throw makeError('URL host resolved to a non-public address.');
  }
  const first = addresses[0];
  const family = isIP(first.address);
  if (family !== 4 && family !== 6) {
    throw makeError('URL host resolved to an invalid IP family.');
  }
  return { url, address: first.address, family, sameOrigin: false };
}

export function envProxyForUrl(url: URL, env: NodeJS.ProcessEnv | undefined): string | undefined {
  if (!env || env.NODE_USE_ENV_PROXY !== '1') return undefined;
  const httpProxy = (env.http_proxy ?? env.HTTP_PROXY ?? '').trim();
  const httpsProxy = (env.https_proxy ?? env.HTTPS_PROXY ?? '').trim();
  // Match undici EnvHttpProxyAgent: https falls back to HTTP_PROXY when HTTPS_PROXY is unset.
  const targetProxy = url.protocol === 'https:' ? (httpsProxy || httpProxy) : httpProxy;
  if (!targetProxy) return undefined;
  if (shouldBypassProxy(url, env.no_proxy ?? env.NO_PROXY ?? '')) return undefined;
  return targetProxy;
}

export function shouldBypassProxy(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy?.trim()) return false;
  const host = normalizeHostname(url.hostname);
  const port = Number.parseInt(url.port || (url.protocol === 'https:' ? '443' : '80'), 10);
  for (const rawEntry of noProxy.split(/[\s,]+/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    let patternHost = entry;
    let patternPort = 0;
    const ipv6WithPort = /^\[(.+)\]:(\d+)$/.exec(entry);
    if (ipv6WithPort) {
      patternHost = ipv6WithPort[1];
      patternPort = Number.parseInt(ipv6WithPort[2], 10);
    } else {
      const unbracketed = entry.replace(/^\[(.+)\]$/, '$1');
      const colonCount = (unbracketed.match(/:/g) || []).length;
      const hostPort = colonCount === 1 ? /^(.+):(\d+)$/.exec(unbracketed) : null;
      patternHost = hostPort ? hostPort[1] : unbracketed;
      patternPort = hostPort ? Number.parseInt(hostPort[2], 10) : 0;
    }
    if (patternPort && patternPort !== port) continue;
    if (patternHost === '*') return true;
    const wildcard = patternHost.startsWith('*.');
    const cleaned = patternHost.replace(/^\*?\./, '').replace(/\.+$/, '');
    if (!cleaned) continue;
    if (!wildcard && host === cleaned) return true;
    if (isIP(host) === 0 && host.endsWith(`.${cleaned}`)) return true;
  }
  return false;
}
