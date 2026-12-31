import { BRAND } from '../../shared/brand.ts';
import { compareVersions, releaseTag } from '../../shared/desktop-version.ts';

export type UpdateChannel = 'stable' | 'test' | 'none';
const r2Origins = new Set(['https://releases.open-design.ai', 'https://releases-cn.open-design.ai']);
const githubAssetOrigins = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);

export function feedUrl(channel: UpdateChannel) {
  if (channel === 'stable') return 'https://github.com/' + BRAND.repositorySlug + '/releases/latest/download/';
  return 'https://releases.open-design.ai/opentv/desktop/' + channel + '/';
}

// Apply the same rules to every redirect. Keep the channel boundary intact
// across GitHub Releases redirects and legacy R2 CDN mirrors.
export function trustedUpdateUrl(value: string, channel: UpdateChannel) {
  const url = URL.parse(value);
  if (!url || channel === 'none' || url.protocol !== 'https:' || url.username || url.password ||
      url.hash || /%|\\/.test(url.pathname)) {
    return false;
  }
  const parts = url.pathname.split('/');
  if (parts.includes('..')) return false;
  if (r2Origins.has(url.origin)) {
    const channelPrefix = '/' + BRAND.internal.updateFeedPrefix + '/' + channel + '/';
    return url.pathname.startsWith(channelPrefix) && !parts.includes(channel === 'stable' ? 'test' : 'stable');
  }
  if (channel !== 'stable') return false;
  if (githubAssetOrigins.has(url.origin)) return url.pathname.length > 1;
  if (url.origin !== 'https://github.com') return false;
  const repoPrefix = '/' + BRAND.repositorySlug + '/releases/';
  if (!url.pathname.startsWith(repoPrefix)) return false;
  const rest = url.pathname.slice(repoPrefix.length);
  return /^latest\/download\/[^/]+$/.test(rest) || /^download\/v\d+\.\d+\.\d+\/[^/]+$/.test(rest);
}

export function validPayload(url: unknown, version: string, platform: NodeJS.Platform, arch = process.arch) {
  if (typeof url !== 'string') return false;
  const prefixed = url.startsWith(version + '/');
  const name = prefixed ? url.slice(version.length + 1) : url;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,239}$/.test(name) || name.includes('..')) return false;
  if (!prefixed && !name.includes('-' + version + '-')) return false;
  if (platform === 'win32') return name.endsWith('-win-' + arch + '-setup.exe');
  // The same manifest serves both architectures. MacUpdater selects the
  // native ZIP, including when running the x64 build under Rosetta.
  return platform === 'darwin' && /-mac-(arm64|x64)\.(zip|dmg)$/.test(name);
}

export function requiresUpdate(current: string, offered: string, floor: unknown) {
  return typeof floor === 'string' && floor.length <= 64 &&
    /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?$/.test(floor) &&
    releaseTag.test(current) && releaseTag.test(offered) &&
    compareVersions(floor, offered) <= 0 && compareVersions(current, floor) < 0;
}

export function requirePublisher(value: unknown) {
  const names = Array.isArray(value) ? value : [value];
  if (!names.length || !names.every(name => typeof name === 'string' && name.trim() && !/[*?]/.test(name))) {
    throw new Error('Missing update signing publisher');
  }
  return names as string[];
}

export function manualInstaller(channel: UpdateChannel, platform: NodeJS.Platform, arch: NodeJS.Architecture) {
  if (channel === 'stable') return 'https://github.com/' + BRAND.repositorySlug + '/releases/latest';
  // Windows currently publishes only the x64 installer, including for ARM emulation.
  const suffix = platform === 'darwin' ? 'mac-' + arch + '.dmg' :
    platform === 'win32' ? 'win-x64-setup.exe' : 'linux-x86_64.AppImage';
  return feedUrl(channel) + 'latest/' + BRAND.artifactPrefix + '-' + suffix;
}
