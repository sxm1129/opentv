import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveNativeLocale } from './i18n.ts';
import type { ApiEnvironment } from '../../shared/api-environment.ts';
import { resolveOpenTvConfigPath } from '../../server/config-path.ts';
import { extractConfigUiPreferences, parseUiLocale, type UiLocale, type PersistedUiPreferences, type UiThemeMode } from '../../shared/ui-preferences.ts';

export function resolveDesktopConfigPath(options: {
  candidateHome?: string;
  apiEnv?: ApiEnvironment;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  appRoot?: string;
} = {}): string {
  return resolveOpenTvConfigPath({ ...options, cwd: options.appRoot });
}

export function readPersistedDesktopPreferences(options: {
  configPath?: string;
  candidateHome?: string;
  apiEnv?: ApiEnvironment;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  appRoot?: string;
} = {}): PersistedUiPreferences {
  const target = options.configPath || resolveDesktopConfigPath(options);
  try {
    const raw = readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return extractConfigUiPreferences(parsed);
  } catch {
    // fail-open: missing or corrupt config falls back to the renderer defaults.
    return {};
  }
}

// Snapshot before Chromium and the sidecar can create files. Only the renderer
// can see origin-scoped localStorage, so this is a fallback, never a config write.
export function desktopLocaleFallback(profile: string, config: string, apiEnv: ApiEnvironment, warm: boolean) {
  const marker = path.join(profile, 'first-locale-' + apiEnv);
  try {
    const pending = parseUiLocale(readFileSync(marker, 'utf8'));
    if (pending && pending !== 'system') return { locale: pending, resume: true };
  } catch {
    // fail-open: pre-migration profiles have no first-launch marker.
  }
  const existing = warm || existsSync(config) || existsSync(path.join(profile, 'Local Storage')) ||
    existsSync(path.join(profile, 'Partitions', 'opentv-candidate-' + apiEnv, 'Local Storage'));
  // The same window can reload after incidental storage writes but before
  // the first settings PATCH. Its launch arguments must still carry the pin.
  return { locale: existing ? 'zh-CN' : 'system', resume: !existing } as const;
}

// Electron exposes getLocale only after ready. Pin a fresh choice even if
// startup is interrupted before the renderer can persist it via settings.
export function pinFirstLocale(profile: string, apiEnv: ApiEnvironment, system: () => string): UiLocale {
  const locale = resolveNativeLocale('system', system);
  try {
    writeFileSync(path.join(profile, 'first-locale-' + apiEnv), locale, { flag: 'wx', mode: 0o600 });
  } catch {
    // fail-open: a read-only profile can still use the settings API.
  }
  return locale;
}

export function resolveDesktopStartupTheme(
  savedTheme: UiThemeMode | undefined,
  systemShouldUseDarkColors: boolean,
): { resolved: 'light' | 'dark'; themeSource: UiThemeMode } {
  if (savedTheme === 'light') {
    return { resolved: 'light', themeSource: 'light' };
  }
  if (savedTheme === 'dark') {
    return { resolved: 'dark', themeSource: 'dark' };
  }
  if (savedTheme === 'system') {
    return {
      resolved: systemShouldUseDarkColors ? 'dark' : 'light',
      themeSource: 'system',
    };
  }
  // When no theme is persisted yet, match the app's default dark canvas background
  // while leaving nativeTheme.themeSource as 'system' so prefers-color-scheme stays accurate.
  return { resolved: 'dark', themeSource: 'system' };
}
