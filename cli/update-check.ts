import { BRAND } from '../shared/brand.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OPENTV_INSTALLER_APP_VERSION } from '../server/mcp/hosts.ts';
import { resolveOpenTvHome } from '../server/mcp/runtime-state.ts';
import { discoverDesktopAppPath } from './open.ts';

export const OFFICIAL_DESKTOP_FEED_BASE = `https://github.com/${BRAND.repositorySlug}/releases/latest/download`;
export const OFFICIAL_RELEASES_URL = `https://github.com/${BRAND.repositorySlug}/releases/latest`;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 2_500;

export interface ClientUpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseDate?: string;
  desktopInstalled: boolean;
  desktopAppPath?: string;
  downloadUrl: string;
  releasesUrl: string;
  checkedAt?: string;
  cached: boolean;
  offlineOrSkipped?: boolean;
  updateHint?: string;
}

interface UpdateCacheRecord {
  feedUrl: string;
  latestVersion: string;
  releaseDate?: string;
  checkedAt: string;
}

export function getDesktopDownloadUrl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version?: string,
): string {
  const cleanVersion = version?.trim().replace(/^v/i, '');
  if (!cleanVersion || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleanVersion)) {
    return OFFICIAL_RELEASES_URL;
  }
  const tagBase = `https://github.com/${BRAND.repositorySlug}/releases/download/v${cleanVersion}`;
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? `${tagBase}/${BRAND.artifactPrefix}-${cleanVersion}-mac-arm64.dmg`
      : `${tagBase}/${BRAND.artifactPrefix}-${cleanVersion}-mac-x64.dmg`;
  }
  if (platform === 'win32') {
    return `${tagBase}/${BRAND.artifactPrefix}-${cleanVersion}-win-x64-setup.exe`;
  }
  return OFFICIAL_RELEASES_URL;
}

export function getUpdateFeedManifestUrl(
  platform: NodeJS.Platform = process.platform,
  feedBase = OFFICIAL_DESKTOP_FEED_BASE,
): string {
  const cleanBase = feedBase.replace(/\/+$/, '');
  if (platform === 'darwin') return `${cleanBase}/latest-mac.yml`;
  if (platform === 'win32') return `${cleanBase}/latest.yml`;
  return `${cleanBase}/latest-linux.yml`;
}

export function parseUpdateManifestYaml(text: string): { version?: string; releaseDate?: string } {
  const versionMatch = text.match(/^\s*version:\s*['"]?([0-9A-Za-z.+-]+)['"]?\s*$/m);
  const dateMatch = text.match(/^\s*releaseDate:\s*['"]?([^'"\r\n]+)['"]?\s*$/m);
  return {
    ...(versionMatch?.[1] ? { version: versionMatch[1].trim() } : {}),
    ...(dateMatch?.[1] ? { releaseDate: dateMatch[1].trim() } : {}),
  };
}

function parseSemverTuple(raw: string): { core: [number, number, number]; prerelease: string } | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    prerelease: m[4] ?? '',
  };
}

/** Returns > 0 if `a > b`, < 0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! !== pb.core[i]!) return pa.core[i]! - pb.core[i]!;
  }
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

async function readCache(cachePath: string, expectedFeedUrl: string): Promise<UpdateCacheRecord | null> {
  if (!existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(await readFile(cachePath, 'utf8')) as Partial<UpdateCacheRecord>;
    if (
      !raw ||
      raw.feedUrl !== expectedFeedUrl ||
      typeof raw.latestVersion !== 'string' ||
      typeof raw.checkedAt !== 'string'
    ) {
      return null;
    }
    const ageMs = Date.now() - Date.parse(raw.checkedAt);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > CACHE_TTL_MS) {
      return null;
    }
    return raw as UpdateCacheRecord;
  } catch {
    // fail-open: corrupt update cache is ignored and re-fetched when needed
    return null;
  }
}

function normalizeStoredAppVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  if (trimmed === '0.1.0') return undefined;
  return trimmed;
}

async function readCliStateAppVersion(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const cliStatePath = path.join(resolveOpenTvHome(env), 'cli-state.json');
  if (!existsSync(cliStatePath)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(cliStatePath, 'utf8')) as { appVersion?: unknown };
    return normalizeStoredAppVersion(parsed.appVersion);
  } catch { // fail-open: unreadable or corrupt cli-state.json falls back to default version
    return undefined;
  }
}

async function writeCache(cachePath: string, record: UpdateCacheRecord): Promise<void> {
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  } catch {
    // fail-open: cache persistence failure should never break CLI commands
  }
}

export async function checkClientUpdate(options: {
  currentVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  refresh?: boolean;
  feedBaseUrl?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<ClientUpdateCheckResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const currentVersion =
    options.currentVersion?.trim() ||
    env.OPENTV_APP_VERSION?.trim() ||
    (await readCliStateAppVersion(env)) ||
    OPENTV_INSTALLER_APP_VERSION;
  const desktopAppPath = await discoverDesktopAppPath({ env, platform }).catch(() => null); // fail-open: treat failed discovery as desktop app not installed
  const desktopInstalled = Boolean(desktopAppPath);

  const explicitFeedBase = options.feedBaseUrl?.trim() || env.OPENTV_UPDATE_FEED_URL?.trim();
  const feedBase = explicitFeedBase || OFFICIAL_DESKTOP_FEED_BASE;
  const manifestUrl = getUpdateFeedManifestUrl(platform, feedBase);

  const home = resolveOpenTvHome(env);
  const cachePath = path.join(home, 'update-check.json');
  const isTestWithoutOverride = Boolean((env.CI || env.NODE_TEST_CONTEXT) && !explicitFeedBase && !options.fetchImpl);

  const buildResult = (
    latestVersion: string | null,
    meta: { releaseDate?: string; checkedAt?: string; cached: boolean; offlineOrSkipped?: boolean },
  ): ClientUpdateCheckResult => {
    const downloadUrl = getDesktopDownloadUrl(platform, arch, latestVersion ?? undefined);
    const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
    let updateHint: string | undefined;
    if (updateAvailable && latestVersion) {
      updateHint = desktopInstalled
        ? `New ${BRAND.displayName} Desktop v${latestVersion} is available (current: v${currentVersion}). Update via ${BRAND.displayName} → Check for Updates, or download: ${downloadUrl}`
        : `${BRAND.displayName} Desktop v${latestVersion} is available. Download and install: ${downloadUrl}`;
    } else if (!desktopInstalled) {
      updateHint = `${BRAND.displayName} Desktop app was not detected locally. Download the latest client: ${downloadUrl}`;
    }
    return {
      currentVersion,
      latestVersion,
      updateAvailable,
      ...(meta.releaseDate ? { releaseDate: meta.releaseDate } : {}),
      desktopInstalled,
      ...(desktopAppPath ? { desktopAppPath } : {}),
      downloadUrl,
      releasesUrl: OFFICIAL_RELEASES_URL,
      ...(meta.checkedAt ? { checkedAt: meta.checkedAt } : {}),
      cached: meta.cached,
      ...(meta.offlineOrSkipped ? { offlineOrSkipped: true } : {}),
      ...(updateHint ? { updateHint } : {}),
    };
  };

  if (isTestWithoutOverride || env.OPENTV_DISABLE_UPDATE_CHECK === '1') {
    return buildResult(null, { cached: false, offlineOrSkipped: true });
  }

  if (!options.refresh) {
    const cached = await readCache(cachePath, manifestUrl);
    if (cached) {
      return buildResult(cached.latestVersion, {
        releaseDate: cached.releaseDate,
        checkedAt: cached.checkedAt,
        cached: true,
      });
    }
  }

  try {
    const doFetch = options.fetchImpl ?? fetch;
    const res = await doFetch(manifestUrl, {
      headers: { Accept: 'text/yaml, text/plain, */*' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return buildResult(null, { cached: false, offlineOrSkipped: true });
    }
    const text = await res.text();
    const parsed = parseUpdateManifestYaml(text);
    if (!parsed.version) {
      return buildResult(null, { cached: false, offlineOrSkipped: true });
    }
    const checkedAt = new Date().toISOString();
    await writeCache(cachePath, {
      feedUrl: manifestUrl,
      latestVersion: parsed.version,
      ...(parsed.releaseDate ? { releaseDate: parsed.releaseDate } : {}),
      checkedAt,
    });
    return buildResult(parsed.version, {
      releaseDate: parsed.releaseDate,
      checkedAt,
      cached: false,
    });
  } catch {
    // fail-open: offline / DNS / timeout must never block CLI usage
    return buildResult(null, { cached: false, offlineOrSkipped: true });
  }
}
