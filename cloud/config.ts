import { isIP, isIPv4, isIPv6 } from 'node:net';

export type CloudEnv = Readonly<Record<string, string | undefined>>;

export interface ParsedIpCidr {
  family: 4 | 6;
  bytes: Uint8Array;
  prefix: number;
}

function parseIpv4Bytes(addr: string): Uint8Array | undefined {
  if (!isIPv4(addr)) return undefined;
  return Uint8Array.from(addr.split('.').map((octet) => Number(octet)));
}

function parseIpv6Bytes(addr: string): Uint8Array | undefined {
  if (!isIPv6(addr)) return undefined;
  let normalized = addr.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.includes('.')) {
    const v4 = parseIpv4Bytes(normalized.slice(lastColon + 1));
    if (!v4) return undefined;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return undefined;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const value = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isIpv4MappedIpv6Bytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

export function normalizeIpAddress(raw: string): string {
  const addr = raw.trim().toLowerCase();
  if (!addr) return '';
  if (isIPv4(addr)) return addr;
  const bytes = parseIpv6Bytes(addr);
  if (bytes && isIpv4MappedIpv6Bytes(bytes)) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  return addr;
}

export function parseTrustedProxyCidr(raw: string): ParsedIpCidr | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split('/');
  if (parts.length > 2) return undefined;
  const addrPart = parts[0];
  const family = isIP(addrPart);
  if (family !== 4 && family !== 6) return undefined;
  const maxPrefix = family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (parts.length === 2) {
    if (!/^(?:0|[1-9]\d*)$/.test(parts[1])) return undefined;
    prefix = Number(parts[1]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return undefined;
  }
  if (family === 4) {
    const bytes = parseIpv4Bytes(addrPart);
    return bytes ? { family: 4, bytes, prefix } : undefined;
  }
  const bytes = parseIpv6Bytes(addrPart);
  if (!bytes) return undefined;
  if (isIpv4MappedIpv6Bytes(bytes) && prefix >= 96) {
    return { family: 4, bytes: bytes.slice(12, 16), prefix: prefix - 96 };
  }
  return { family: 6, bytes, prefix };
}

function bytesMatchPrefix(a: Uint8Array, b: Uint8Array, prefix: number): boolean {
  const fullBytes = Math.floor(prefix / 8);
  for (let i = 0; i < fullBytes; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  const rem = prefix % 8;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return (a[fullBytes] & mask) === (b[fullBytes] & mask);
}

export function ipMatchesTrustedProxy(rawAddr: string, cidrs: readonly ParsedIpCidr[]): boolean {
  if (cidrs.length === 0) return false;
  const normalized = normalizeIpAddress(rawAddr);
  const family = isIP(normalized);
  if (family !== 4 && family !== 6) return false;
  const bytes = family === 4 ? parseIpv4Bytes(normalized) : parseIpv6Bytes(normalized);
  if (!bytes) return false;
  for (const cidr of cidrs) {
    if (cidr.family !== family) continue;
    if (bytesMatchPrefix(bytes, cidr.bytes, cidr.prefix)) return true;
  }
  return false;
}

export interface CloudMasterKeyRing {
  currentVersion: number;
  keys: ReadonlyMap<number, Buffer>;
}

export interface CloudConfig {
  publicOrigin: string;
  trustedOrigins: readonly string[];
  /** Parsed from OPENTV_TRUSTED_PROXY_IPS; loadCloudConfig always populates this (default []). */
  trustedProxyIps?: readonly string[];
  requireTrustedProxy?: boolean;
  /** Parsed from OPENTV_CLOUD_ENABLE_TEAMS; loadCloudConfig always populates this (default false). */
  enableTeams?: boolean;
  /** Parsed from OPENTV_CLOUD_ENABLE_AGENT; loadCloudConfig always populates this (default false). */
  enableAgent?: boolean;
  /** Parsed from OPENTV_CLOUD_ENABLE_REMOTE_MCP; loadCloudConfig always populates this (default false). */
  enableRemoteMcp?: boolean;
  /** Parsed from OPENTV_CLOUD_KEY_PROVISIONER (fallback OPENTV_KEY_PROVISIONER); default 'pooled'. */
  keyProvisioner?: 'pooled' | 'master';
  /** Optional master upstream API key when keyProvisioner='master'. */
  masterKeyApiKey?: string;
  /** Optional Stripe webhook signing secret for /api/cloud/webhooks/stripe. */
  stripeWebhookSecret?: string;
  /** Parsed from OPENTV_CLOUD_RUNTIME_MODE; loadCloudConfig always populates this (default 'all'). */
  runtimeMode?: 'all' | 'api' | 'worker-ai' | 'worker-ffmpeg';
  databaseUrl: string;
  masterKeys: CloudMasterKeyRing;
  otpPepper: string;
  adminToken: string;
  billingTimeZone: string;
  projectsDir: string;
  configPath: string;
  maxFfmpeg: number;
  maxRemote: number;
  localCacheMaxGb: number;
  s3?: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    publicOrigin: string;
    redirectReads: 'auto' | '1' | '0';
    /** Parsed from S3_FORCE_PATH_STYLE; loadCloudConfig always populates this (default false). */
    forcePathStyle?: boolean;
    /** Parsed from S3_PUBLIC_ORIGIN_INCLUDES_BUCKET; loadCloudConfig always populates this (default 'auto'). */
    publicOriginIncludesBucket?: 'auto' | '1' | '0';
  };
  cloudEvict: boolean;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    from: string;
  };
  listenHost: string;
  listenPort: number;
  supportUrl?: string;
  capabilities: {
    remake: boolean;
    interactive: boolean;
    director3d: boolean;
    agent?: boolean;
    remoteMcp?: boolean;
  };
}

export class CloudConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudConfigError';
  }
}

function required(env: CloudEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new CloudConfigError(`Missing required environment variable: ${key}`);
  return value;
}

function parsePositiveInt(raw: string | undefined, fallback: number, key: string): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new CloudConfigError(`Expected positive integer for ${key}`);
  }
  return parsed;
}

const MIN_PRODUCTION_SECRET_LENGTH = 32;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === 'localhost') return true;
  const addr = normalizeIpAddress(normalized);
  if (isIPv4(addr)) return addr.startsWith('127.');
  const v6 = parseIpv6Bytes(addr);
  if (!v6) return false;
  for (let i = 0; i < 15; i += 1) {
    if (v6[i] !== 0) return false;
  }
  return v6[15] === 1;
}

function parseOrigin(raw: string, key: string): string {
  if (!URL.canParse(raw)) throw new CloudConfigError(`Invalid URL for ${key}`);
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CloudConfigError(`Unsupported protocol for ${key}`);
  }
  return url.origin;
}

export function parseMasterKeyRing(env: CloudEnv): CloudMasterKeyRing {
  const currentB64 = required(env, 'OPENTV_MASTER_KEY');
  const currentKey = Buffer.from(currentB64, 'base64');
  if (currentKey.length !== 32) {
    throw new CloudConfigError('OPENTV_MASTER_KEY must decode to exactly 32 bytes');
  }
  const currentVersion = parsePositiveInt(env.OPENTV_MASTER_KEY_VERSION, 1, 'OPENTV_MASTER_KEY_VERSION');
  const keys = new Map<number, Buffer>([[currentVersion, currentKey]]);
  const legacyRaw = env.OPENTV_MASTER_KEYS_LEGACY?.trim();
  if (legacyRaw) {
    for (const pair of legacyRaw.split(',')) {
      const sep = pair.indexOf(':');
      if (sep <= 0) throw new CloudConfigError('OPENTV_MASTER_KEYS_LEGACY entries must be <version>:<base64>');
      const version = parsePositiveInt(pair.slice(0, sep), 0, 'OPENTV_MASTER_KEYS_LEGACY');
      const key = Buffer.from(pair.slice(sep + 1).trim(), 'base64');
      if (key.length !== 32) {
        throw new CloudConfigError(`Legacy master key v${version} must decode to 32 bytes`);
      }
      if (keys.has(version)) {
        throw new CloudConfigError(`Duplicate master key version in OPENTV_MASTER_KEYS_LEGACY: ${version}`);
      }
      keys.set(version, key);
    }
  }
  return { currentVersion, keys };
}

export function loadCloudConfig(
  env: CloudEnv,
  options: { requireS3?: boolean; requireSmtp?: boolean } = {},
): CloudConfig {
  const publicOrigin = parseOrigin(required(env, 'OPENTV_PUBLIC_ORIGIN'), 'OPENTV_PUBLIC_ORIGIN');
  const publicOriginUrl = new URL(publicOrigin);
  if (publicOriginUrl.protocol === 'http:' && !isLoopbackHostname(publicOriginUrl.hostname)) {
    throw new CloudConfigError('OPENTV_PUBLIC_ORIGIN must use https:// for non-loopback hosts');
  }
  const isProduction = env.NODE_ENV?.trim().toLowerCase() === 'production';
  const trustedRaw = env.OPENTV_TRUSTED_ORIGINS?.trim();
  const trustedOrigins = trustedRaw
    ? trustedRaw.split(',').map((item) => parseOrigin(item.trim(), 'OPENTV_TRUSTED_ORIGINS')).filter(Boolean)
    : [publicOrigin];
  const trustedProxyRaw = env.OPENTV_TRUSTED_PROXY_IPS?.trim();
  const trustedProxyIps = trustedProxyRaw
    ? trustedProxyRaw.split(',').map((item) => item.trim()).filter(Boolean)
    : [];
  for (const entry of trustedProxyIps) {
    if (!parseTrustedProxyCidr(entry)) {
      throw new CloudConfigError(`Invalid IP or CIDR in OPENTV_TRUSTED_PROXY_IPS: ${entry}`);
    }
  }
  const requireTrustedProxy = env.OPENTV_REQUIRE_TRUSTED_PROXY?.trim() === '1';
  if (isProduction && requireTrustedProxy && trustedProxyIps.length === 0) {
    throw new CloudConfigError(
      'OPENTV_TRUSTED_PROXY_IPS is required when NODE_ENV=production and OPENTV_REQUIRE_TRUSTED_PROXY=1',
    );
  }
  const databaseUrl = required(env, 'DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new CloudConfigError('DATABASE_URL must use postgres:// or postgresql://');
  }
  const masterKeys = parseMasterKeyRing(env);
  const otpPepper = required(env, 'OPENTV_OTP_PEPPER');
  const adminToken = required(env, 'OPENTV_ADMIN_TOKEN');
  if (isProduction) {
    if (otpPepper.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new CloudConfigError(`OPENTV_OTP_PEPPER must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters when NODE_ENV=production`);
    }
    if (adminToken.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new CloudConfigError(`OPENTV_ADMIN_TOKEN must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters when NODE_ENV=production`);
    }
  }
  const billingTimeZone = env.OPENTV_BILLING_TZ?.trim() || 'Asia/Shanghai';
  // Validate IANA timezone eagerly at startup
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: billingTimeZone }).format(new Date(0));
  } catch {
    throw new CloudConfigError(`Invalid OPENTV_BILLING_TZ: ${billingTimeZone}`);
  }
  const projectsDir = env.OPENTV_PROJECTS_DIR?.trim() || '/data/opentv';
  const configPath = env.OPENTV_CONFIG_PATH?.trim() || '/data/opentv/config/empty-readonly.json';
  const maxFfmpeg = parsePositiveInt(env.OPENTV_CLOUD_MAX_FFMPEG, 2, 'OPENTV_CLOUD_MAX_FFMPEG');
  const maxRemote = parsePositiveInt(env.OPENTV_CLOUD_MAX_REMOTE, 20, 'OPENTV_CLOUD_MAX_REMOTE');
  const localCacheMaxGb = parsePositiveInt(env.OPENTV_LOCAL_CACHE_MAX_GB, 30, 'OPENTV_LOCAL_CACHE_MAX_GB');
  const listenHost = env.OPENTV_CLOUD_HOST?.trim() || '0.0.0.0';
  const listenPort = parsePositiveInt(env.OPENTV_PORT || env.PORT, 41730, 'OPENTV_PORT');

  let s3: CloudConfig['s3'];
  if (options.requireS3 || env.S3_BUCKET?.trim()) {
    const redirectReadsRaw = (env.OPENTV_S3_REDIRECT_READS?.trim() || 'auto').toLowerCase();
    if (redirectReadsRaw !== 'auto' && redirectReadsRaw !== '1' && redirectReadsRaw !== '0') {
      throw new CloudConfigError('OPENTV_S3_REDIRECT_READS must be auto, 1, or 0');
    }
    const forcePathStyleRaw = env.S3_FORCE_PATH_STYLE?.trim();
    if (forcePathStyleRaw && forcePathStyleRaw !== '1' && forcePathStyleRaw !== '0') {
      throw new CloudConfigError('S3_FORCE_PATH_STYLE must be 1 or 0');
    }
    const publicOriginIncludesBucketRaw = (env.S3_PUBLIC_ORIGIN_INCLUDES_BUCKET?.trim() || 'auto').toLowerCase();
    if (
      publicOriginIncludesBucketRaw !== 'auto' &&
      publicOriginIncludesBucketRaw !== '1' &&
      publicOriginIncludesBucketRaw !== '0'
    ) {
      throw new CloudConfigError('S3_PUBLIC_ORIGIN_INCLUDES_BUCKET must be auto, 1, or 0');
    }
    s3 = {
      endpoint: parseOrigin(required(env, 'S3_ENDPOINT'), 'S3_ENDPOINT'),
      region: required(env, 'S3_REGION'),
      bucket: required(env, 'S3_BUCKET'),
      accessKeyId: required(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY'),
      publicOrigin: parseOrigin(required(env, 'S3_PUBLIC_ORIGIN'), 'S3_PUBLIC_ORIGIN'),
      redirectReads: redirectReadsRaw,
      forcePathStyle: forcePathStyleRaw === '1',
      publicOriginIncludesBucket: publicOriginIncludesBucketRaw,
    };
  }

  let smtp: CloudConfig['smtp'];
  if (options.requireSmtp || env.SMTP_HOST?.trim()) {
    smtp = {
      host: required(env, 'SMTP_HOST'),
      port: parsePositiveInt(env.SMTP_PORT, 465, 'SMTP_PORT'),
      secure: (env.SMTP_SECURE?.trim() || '1') !== '0',
      user: required(env, 'SMTP_USER'),
      pass: required(env, 'SMTP_PASS'),
      from: required(env, 'SMTP_FROM'),
    };
  }

  const enableAgent = env.OPENTV_CLOUD_ENABLE_AGENT?.trim() === '1';
  const enableRemoteMcp = env.OPENTV_CLOUD_ENABLE_REMOTE_MCP?.trim() === '1';
  const keyProvisionerRaw = (
    env.OPENTV_CLOUD_KEY_PROVISIONER?.trim() ||
    env.OPENTV_KEY_PROVISIONER?.trim() ||
    'pooled'
  ).toLowerCase();
  if (keyProvisionerRaw !== 'pooled' && keyProvisionerRaw !== 'master') {
    throw new CloudConfigError('OPENTV_CLOUD_KEY_PROVISIONER must be pooled or master');
  }
  const masterKeyApiKey = env.OPENTV_MASTER_KEY_API_KEY?.trim() || undefined;
  const stripeWebhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
  const runtimeModeRaw = (env.OPENTV_CLOUD_RUNTIME_MODE?.trim() || 'all').toLowerCase();
  if (
    runtimeModeRaw !== 'all' &&
    runtimeModeRaw !== 'api' &&
    runtimeModeRaw !== 'worker-ai' &&
    runtimeModeRaw !== 'worker-ffmpeg'
  ) {
    throw new CloudConfigError('OPENTV_CLOUD_RUNTIME_MODE must be all, api, worker-ai, or worker-ffmpeg');
  }

  return {
    publicOrigin,
    trustedOrigins,
    trustedProxyIps,
    requireTrustedProxy,
    enableTeams: env.OPENTV_CLOUD_ENABLE_TEAMS?.trim() === '1',
    enableAgent,
    enableRemoteMcp,
    keyProvisioner: keyProvisionerRaw,
    ...(masterKeyApiKey ? { masterKeyApiKey } : {}),
    ...(stripeWebhookSecret ? { stripeWebhookSecret } : {}),
    runtimeMode: runtimeModeRaw,
    databaseUrl,
    masterKeys,
    otpPepper,
    adminToken,
    billingTimeZone,
    projectsDir,
    configPath,
    maxFfmpeg,
    maxRemote,
    localCacheMaxGb,
    s3,
    cloudEvict: env.OPENTV_CLOUD_EVICT?.trim() === '1',
    smtp,
    listenHost,
    listenPort,
    ...(env.OPENTV_SUPPORT_URL?.trim() ? { supportUrl: (() => {
      const raw = env.OPENTV_SUPPORT_URL!.trim();
      if (!URL.canParse(raw)) throw new CloudConfigError('Invalid URL for OPENTV_SUPPORT_URL');
      const u = new URL(raw);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new CloudConfigError('Unsupported protocol for OPENTV_SUPPORT_URL');
      return u.href;
    })() } : {}),
    capabilities: {
      remake: env.OPENTV_CLOUD_ENABLE_REMAKE?.trim() === '1',
      interactive: env.OPENTV_CLOUD_ENABLE_INTERACTIVE?.trim() === '1',
      director3d: env.OPENTV_CLOUD_ENABLE_3D?.trim() === '1',
      agent: enableAgent,
      remoteMcp: enableRemoteMcp,
    },
  };
}
