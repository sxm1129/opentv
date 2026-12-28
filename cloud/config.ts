export type CloudEnv = Readonly<Record<string, string | undefined>>;

export interface CloudMasterKeyRing {
  currentVersion: number;
  keys: ReadonlyMap<number, Buffer>;
}

export interface CloudConfig {
  publicOrigin: string;
  trustedOrigins: readonly string[];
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
  const trustedRaw = env.OPENTV_TRUSTED_ORIGINS?.trim();
  const trustedOrigins = trustedRaw
    ? trustedRaw.split(',').map((item) => parseOrigin(item.trim(), 'OPENTV_TRUSTED_ORIGINS')).filter(Boolean)
    : [publicOrigin];
  const databaseUrl = required(env, 'DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new CloudConfigError('DATABASE_URL must use postgres:// or postgresql://');
  }
  const masterKeys = parseMasterKeyRing(env);
  const otpPepper = required(env, 'OPENTV_OTP_PEPPER');
  const adminToken = required(env, 'OPENTV_ADMIN_TOKEN');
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
    s3 = {
      endpoint: parseOrigin(required(env, 'S3_ENDPOINT'), 'S3_ENDPOINT'),
      region: required(env, 'S3_REGION'),
      bucket: required(env, 'S3_BUCKET'),
      accessKeyId: required(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY'),
      publicOrigin: parseOrigin(required(env, 'S3_PUBLIC_ORIGIN'), 'S3_PUBLIC_ORIGIN'),
      redirectReads: redirectReadsRaw,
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

  return {
    publicOrigin,
    trustedOrigins,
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
    },
  };
}
