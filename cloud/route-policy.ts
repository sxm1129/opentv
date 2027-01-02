import type { CloudTenantSettingsAdapter } from '../server/cloud-contracts.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import type { UserSettingsConfig } from '../shared/types.ts';
import {
  extractPersistedUiPreferences,
  parseUiPreferenceSource,
  UI_PREFERENCE_KEYS,
  type BootstrappedUiPreferences,
  type UiPreferenceKey,
  type UiPreferenceSources,
  type UiPreferenceWriteSource,
} from '../shared/ui-preferences.ts';
import { type PgPool, withTransaction } from './db.ts';
import type { CloudLogger } from './logger.ts';

export interface CloudCapabilities {
  remake: boolean;
  interactive: boolean;
  director3d: boolean;
  agent?: boolean;
  remoteMcp?: boolean;
}

export type RouteDecision =
  | {
      action: 'allow';
      handler:
        | 'auth'
        | 'health'
        | 'metrics'
        | 'cloud-session'
        | 'cloud-phase2'
        | 'cloud-billing'
        | 'cloud-webhook'
        | 'cloud-studio'
        | 'cloud-public'
        | 'cloud-sync'
        | 'cloud-apps'
        | 'cloud-collab'
        | 'cloud-ops'
        | 'cloud-v1'
        | 'mcp'
        | 'settings'
        | 'core';
    }
  | { action: 'deny'; status: 403 | 404; code: string; message: string };

const API = standaloneApiPrefix;
const UI_PREFERENCE_KEY_SET: ReadonlySet<string> = new Set(UI_PREFERENCE_KEYS);

const BLOCKED_API_PREFIXES: readonly string[] = [
  `${API}/mcp`,
  `${API}/agents`,
  `${API}/agent-models`,
  `${API}/local-h3`,
  `${API}/voice-companion`,
  `${API}/diagnostics`,
  `${API}/account`,
  `${API}/billing`,
  `${API}/projects/link`,
];

const READONLY_CATALOG_PREFIXES: readonly string[] = [
  `${API}/providers`,
  `${API}/templates`,
  `${API}/models`,
  `${API}/skills`,
];

const ALLOW_CORE_EXACT: ReadonlySet<string> = new Set([
  `${API}/runtime-config`,
  `${API}/projects`,
  `${API}/assets`,
  `${API}/materials`,
  `${API}/jobs`,
  `${API}/events`,
]);

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function normalizePath(raw: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // fail-open: treat malformed percent-encoding as non-existent route (404).
    return undefined;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('//')) return undefined;
  const parts = decoded.split('/');
  if (parts.some((segment) => segment === '..' || segment === '.')) return undefined;
  return decoded.length > 1 && decoded.endsWith('/') ? decoded.slice(0, -1) : decoded;
}

export function evaluateCloudRoute(
  method: string,
  rawPathname: string,
  searchParams: URLSearchParams,
  capabilities: CloudCapabilities,
): RouteDecision {
  const upperMethod = method.toUpperCase();
  const pathname = normalizePath(rawPathname);
  if (!pathname) {
    return { action: 'deny', status: 404, code: 'route_not_found', message: 'Route not found' };
  }
  if (matchesPrefix(pathname, '/auth')) {
    return { action: 'allow', handler: 'auth' };
  }
  if (matchesPrefix(pathname, '/mcp')) {
    return capabilities.remoteMcp === true
      ? { action: 'allow', handler: 'mcp' }
      : { action: 'deny', status: 403, code: 'route_disabled_in_cloud', message: 'MCP endpoint disabled in cloud mode' };
  }
  if (
    (pathname === `${API}/health` ||
      pathname === `${API}/health/live` ||
      pathname === `${API}/health/ready`) &&
    (upperMethod === 'GET' || upperMethod === 'HEAD')
  ) {
    return { action: 'allow', handler: 'health' };
  }
  if (pathname === `${API}/cloud/metrics` && upperMethod === 'GET') {
    return { action: 'allow', handler: 'metrics' };
  }
  if ((pathname === `${API}/cloud/session` || pathname === `${API}/cloud/ledger`) && upperMethod === 'GET') {
    return { action: 'allow', handler: 'cloud-session' };
  }
  if (matchesPrefix(pathname, `${API}/cloud/workspaces`)) {
    return { action: 'allow', handler: 'cloud-session' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (pathname === `${API}/cloud/pats` && (upperMethod === 'GET' || upperMethod === 'POST')) ||
      (/^\/cloud\/pats\/[^/]+$/.test(pathname.slice(API.length)) && upperMethod === 'DELETE') ||
      (/^\/cloud\/projects\/[^/]+\/assets\/(?:presign|commit)$/.test(pathname.slice(API.length)) && upperMethod === 'POST')
    )
  ) {
    return { action: 'allow', handler: 'cloud-phase2' };
  }
  if (pathname === `${API}/cloud/webhooks/stripe` && upperMethod === 'POST') {
    return { action: 'allow', handler: 'cloud-webhook' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (/^\/cloud\/public\/reviews\/[^/]+$/.test(pathname.slice(API.length)) && upperMethod === 'GET') ||
      (/^\/cloud\/public\/reviews\/[^/]+\/media$/.test(pathname.slice(API.length)) && (upperMethod === 'GET' || upperMethod === 'HEAD')) ||
      (/^\/cloud\/public\/reviews\/[^/]+\/comments$/.test(pathname.slice(API.length)) && upperMethod === 'POST') ||
      (/^\/cloud\/public\/reviews\/[^/]+\/status$/.test(pathname.slice(API.length)) && upperMethod === 'PATCH')
    )
  ) {
    return { action: 'allow', handler: 'cloud-public' };
  }
  if (
    (pathname === `${API}/cloud/wallet` && upperMethod === 'GET') ||
    (pathname === `${API}/cloud/billing/checkout` && upperMethod === 'POST')
  ) {
    return { action: 'allow', handler: 'cloud-billing' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (pathname === `${API}/cloud/series-entities` && (upperMethod === 'GET' || upperMethod === 'POST')) ||
      (/^\/cloud\/series-entities\/[^/]+$/.test(pathname.slice(API.length)) && (upperMethod === 'PUT' || upperMethod === 'DELETE')) ||
      (/^\/cloud\/projects\/[^/]+\/reviews$/.test(pathname.slice(API.length)) && (upperMethod === 'GET' || upperMethod === 'POST')) ||
      (/^\/cloud\/projects\/[^/]+\/reviews\/[^/]+$/.test(pathname.slice(API.length)) && upperMethod === 'DELETE')
    )
  ) {
    return { action: 'allow', handler: 'cloud-studio' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (/^\/cloud\/projects\/[^/]+\/sync\/manifest$/.test(pathname.slice(API.length)) && upperMethod === 'GET') ||
      (/^\/cloud\/projects\/[^/]+\/sync\/(?:diff|dedup|ack)$/.test(pathname.slice(API.length)) && upperMethod === 'POST')
    )
  ) {
    return { action: 'allow', handler: 'cloud-sync' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (pathname === `${API}/cloud/templates` && (upperMethod === 'GET' || upperMethod === 'POST')) ||
      (/^\/cloud\/templates\/[^/]+$/.test(pathname.slice(API.length)) && (upperMethod === 'GET' || upperMethod === 'DELETE')) ||
      (/^\/cloud\/templates\/[^/]+\/run$/.test(pathname.slice(API.length)) && upperMethod === 'POST')
    )
  ) {
    return { action: 'allow', handler: 'cloud-apps' };
  }
  if (
    pathname.startsWith(`${API}/`) &&
    (
      (/^\/cloud\/collab\/[^/]+\/[^/]+\/(?:state|events)$/.test(pathname.slice(API.length)) && upperMethod === 'GET') ||
      (/^\/cloud\/collab\/[^/]+\/[^/]+\/(?:ops|compact)$/.test(pathname.slice(API.length)) && upperMethod === 'POST') ||
      (/^\/cloud\/collab\/[^/]+\/[^/]+\/presence$/.test(pathname.slice(API.length)) && (upperMethod === 'POST' || upperMethod === 'DELETE'))
    )
  ) {
    return { action: 'allow', handler: 'cloud-collab' };
  }
  if (pathname === `${API}/cloud/ops/overview` && upperMethod === 'GET') {
    return { action: 'allow', handler: 'cloud-ops' };
  }
  if (
    (pathname === `${API}/v1/pricing` && upperMethod === 'GET') ||
    (pathname.startsWith(`${API}/`) &&
      /^\/v1\/workflows\/[^/]+\/run$/.test(pathname.slice(API.length)) &&
      upperMethod === 'POST')
  ) {
    return { action: 'allow', handler: 'cloud-v1' };
  }
  if (matchesPrefix(pathname, `${API}/cloud/admin`)) {
    return { action: 'deny', status: 403, code: 'admin_api_disabled', message: 'Use admin CLI in Phase 1' };
  }
  for (const blocked of BLOCKED_API_PREFIXES) {
    if (matchesPrefix(pathname, blocked)) {
      return { action: 'deny', status: 403, code: 'route_disabled_in_cloud', message: 'Endpoint disabled in cloud mode' };
    }
  }
  if (pathname === `${API}/settings` && (upperMethod === 'GET' || upperMethod === 'PATCH')) {
    return { action: 'allow', handler: 'settings' };
  }
  if (
    (pathname === `${API}/prompt/optimize` ||
      pathname === `${API}/prompt/translate` ||
      pathname === `${API}/models/estimate`) &&
    upperMethod === 'POST'
  ) {
    return { action: 'allow', handler: 'core' };
  }
  if (
    (pathname === `${API}/3d/sculta/status` || pathname === `${API}/3d/sculta/presets`) &&
    (upperMethod === 'GET' || upperMethod === 'HEAD')
  ) {
    return capabilities.director3d
      ? { action: 'allow', handler: 'core' }
      : { action: 'deny', status: 403, code: 'capability_disabled', message: '3D director is not enabled in this deployment' };
  }
  for (const catalog of READONLY_CATALOG_PREFIXES) {
    if (matchesPrefix(pathname, catalog)) {
      if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        return { action: 'deny', status: 403, code: 'catalog_read_only', message: 'Catalog mutations are disabled in cloud mode' };
      }
      if (searchParams.getAll('refresh').some((v) => v === 'true' || v === '1')) {
        return { action: 'deny', status: 403, code: 'catalog_refresh_disabled', message: 'Global catalog refresh is disabled in cloud mode' };
      }
      return { action: 'allow', handler: 'core' };
    }
  }
  if (matchesPrefix(pathname, `${API}/remake`)) {
    return capabilities.remake
      ? { action: 'allow', handler: 'core' }
      : { action: 'deny', status: 403, code: 'capability_disabled', message: 'Remake is not enabled in this deployment' };
  }
  if (matchesPrefix(pathname, `${API}/interactive`)) {
    if (!capabilities.interactive) {
      return { action: 'deny', status: 403, code: 'capability_disabled', message: 'Interactive mode is not enabled in this deployment' };
    }
    if (matchesPrefix(pathname, `${API}/interactive/templates`) && searchParams.getAll('refresh').some((v) => v === 'true' || v === '1')) {
      return { action: 'deny', status: 403, code: 'catalog_refresh_disabled', message: 'Global catalog refresh is disabled in cloud mode' };
    }
    return { action: 'allow', handler: 'core' };
  }
  if (/^\/projects\/[^/]+\/agent(?:\/|$)/.test(pathname.slice(API.length)) && pathname.startsWith(`${API}/`)) {
    return capabilities.agent === true
      ? { action: 'allow', handler: 'core' }
      : { action: 'deny', status: 403, code: 'route_disabled_in_cloud', message: 'Agent chat is disabled in Phase 1 cloud mode' };
  }
  if (/^\/projects\/[^/]+\/interactive(?:\/|$)/.test(pathname.slice(API.length)) && pathname.startsWith(`${API}/`)) {
    return capabilities.interactive
      ? { action: 'allow', handler: 'core' }
      : { action: 'deny', status: 403, code: 'capability_disabled', message: 'Interactive mode is not enabled in this deployment' };
  }
  if (/^\/[^/]+\/projects\/[^/]+\/3d(?:\/|$)/.test(pathname) && pathname.startsWith(`${API}/`)) {
    return capabilities.director3d
      ? { action: 'allow', handler: 'core' }
      : { action: 'deny', status: 403, code: 'capability_disabled', message: '3D director is not enabled in this deployment' };
  }
  if (
    ALLOW_CORE_EXACT.has(pathname) ||
    matchesPrefix(pathname, `${API}/projects`) ||
    matchesPrefix(pathname, `${API}/assets`) ||
    matchesPrefix(pathname, `${API}/materials`) ||
    matchesPrefix(pathname, `${API}/jobs`)
  ) {
    if (pathname === `${API}/events` && upperMethod !== 'GET') {
      return { action: 'deny', status: 404, code: 'route_not_found', message: 'Route not found' };
    }
    return { action: 'allow', handler: 'core' };
  }
  if (matchesPrefix(pathname, API)) {
    return { action: 'deny', status: 404, code: 'route_not_found', message: 'Route not found' };
  }
  return { action: 'deny', status: 404, code: 'route_not_found', message: 'Route not found' };
}

export type CloudWorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';

export function isPersonalSettingsPatchOnly(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every((key) => UI_PREFERENCE_KEY_SET.has(key));
}

export function isRoleAllowedForRoute(
  role: string,
  method: string,
  pathname: string,
  options?: { settingsBody?: unknown },
): boolean {
  const normalized = normalizePath(pathname);
  if (!normalized) return false;
  if (role === 'owner' || role === 'admin' || role === 'editor') return true;
  if (role === 'viewer') {
    const upperMethod = method.toUpperCase();
    if (upperMethod === 'GET' || upperMethod === 'HEAD') return true;
    if (upperMethod === 'PATCH' && normalized === `${API}/settings`) {
      return isPersonalSettingsPatchOnly(options?.settingsBody);
    }
    return false;
  }
  return false;
}

export function rejectsProjectRootDir(body: unknown): boolean {
  return Boolean(body && typeof body === 'object' && 'rootDir' in body && (body as { rootDir?: unknown }).rootDir !== undefined);
}

export const HEALTH_PG_TIMEOUT_MS = 1500;

export async function checkPgHealth(
  pool: PgPool,
  logger: CloudLogger,
  timeoutMs = HEALTH_PG_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  try {
    const queryPromise = Promise.resolve().then(() => pool.query('SELECT 1'));
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('pg_health_timeout')), timeoutMs);
      timer.unref?.();
    });
    queryPromise.catch((err: unknown) => {
      if (settled) {
        logger.warn({
          event: 'PG_HEALTH_CHECK_LATE_ERROR',
          errorCategory: err instanceof Error ? err.name : 'pg_health_error',
        });
      }
    });
    await Promise.race([queryPromise, timeoutPromise]);
    return true;
  } catch (err: unknown) {
    logger.warn({
      event: 'PG_HEALTH_CHECK_FAILED',
      errorCategory: err instanceof Error ? err.name : 'pg_health_error',
    });
    return false;
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
  }
}

export async function handleCloudReadyRequest(input: {
  pool: PgPool;
  logger: CloudLogger;
  draining: boolean;
}): Promise<{ body: { ok: boolean }; status: 200 | 503 }> {
  if (input.draining) return { body: { ok: false }, status: 503 };
  const ok = await checkPgHealth(input.pool, input.logger);
  return { body: { ok }, status: ok ? 200 : 503 };
}

export async function handleCloudHealthRequest(input: {
  pool: PgPool;
  logger: CloudLogger;
  draining: boolean;
  hasCookieToken: boolean;
  resolveAuthenticated: () => Promise<boolean>;
  fetchUpstream: () => Promise<Response>;
}): Promise<{ body: Record<string, unknown>; status: 200 | 503 }> {
  if (input.draining) return { body: { ok: false }, status: 503 };
  if (!(await checkPgHealth(input.pool, input.logger))) return { body: { ok: false }, status: 503 };
  let authenticated = false;
  if (input.hasCookieToken) {
    try {
      authenticated = await input.resolveAuthenticated();
    } catch (err: unknown) {
      input.logger.warn({
        event: 'PG_HEALTH_SESSION_CHECK_FAILED',
        errorCategory: err instanceof Error ? err.name : 'pg_health_error',
      });
      return { body: { ok: false }, status: 503 };
    }
  }
  const upstreamRes = await input.fetchUpstream();
  const upstream = await upstreamRes.json().catch(() => ({ ok: false })) as Record<string, unknown>;
  return {
    body: filterCloudHealthPayload(authenticated, upstream),
    status: upstreamRes.ok ? 200 : 503,
  };
}

export function filterCloudHealthPayload(
  authenticated: boolean,
  upstream: Record<string, unknown>,
): Record<string, unknown> {
  if (!authenticated) return { ok: Boolean(upstream.ok) };
  return {
    ok: Boolean(upstream.ok),
    version: upstream.version,
    ffmpegAvailable: Boolean(upstream.ffmpegAvailable),
    ffprobeAvailable: Boolean(upstream.ffprobeAvailable),
  };
}

interface StoredTenantPrefs {
  ui?: Record<string, unknown>;
  sources?: Record<string, unknown>;
}

const DEFAULT_TENANT_SETTINGS: UserSettingsConfig = {
  permissionMode: 'auto',
  followUpBehavior: 'steer',
  autoGenerateMultimodal: true,
  defaultAspectRatio: '16:9',
  defaultResolution: '720p',
  customAgentModels: {},
  telemetryEnabled: false,
};

function mergeDefaultModels(raw: unknown): Partial<UserSettingsConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: Partial<UserSettingsConfig> = {};
  if (rec.defaultModels && typeof rec.defaultModels === 'object' && !Array.isArray(rec.defaultModels)) {
    const dm = rec.defaultModels as Record<string, unknown>;
    const defaultModels: NonNullable<UserSettingsConfig['defaultModels']> = {};
    if (typeof dm.text === 'string') defaultModels.text = dm.text;
    if (typeof dm.image === 'string') defaultModels.image = dm.image;
    if (typeof dm.video === 'string') defaultModels.video = dm.video;
    if (typeof dm.audio === 'string') defaultModels.audio = dm.audio;
    if (Object.keys(defaultModels).length > 0) out.defaultModels = defaultModels;
  }
  if (typeof rec.defaultAspectRatio === 'string') out.defaultAspectRatio = rec.defaultAspectRatio as UserSettingsConfig['defaultAspectRatio'];
  if (rec.defaultResolution === '720p' || rec.defaultResolution === '1080p') out.defaultResolution = rec.defaultResolution;
  if (typeof rec.autoGenerateMultimodal === 'boolean') out.autoGenerateMultimodal = rec.autoGenerateMultimodal;
  return out;
}

export function createPgTenantSettingsAdapter(
  pool: PgPool,
  userId: string,
  workspaceId: string,
  adapterOptions?: { role?: CloudWorkspaceRole },
): CloudTenantSettingsAdapter {
  const loadRows = async () => {
    const [uRes, wRes] = await Promise.all([
      pool.query<{ settings_json: unknown }>('SELECT settings_json FROM users WHERE id = $1 LIMIT 1', [userId]),
      pool.query<{ default_models_json: unknown }>('SELECT default_models_json FROM workspaces WHERE id = $1 LIMIT 1', [workspaceId]),
    ]);
    return {
      userPrefs: (uRes.rows[0]?.settings_json ?? {}) as StoredTenantPrefs,
      workspaceModels: wRes.rows[0]?.default_models_json,
    };
  };

  const toBootstrapped = (raw: StoredTenantPrefs): BootstrappedUiPreferences => {
    const values = extractPersistedUiPreferences(raw.ui ?? raw);
    const sources: UiPreferenceSources = {};
    const storedSources = raw.sources && typeof raw.sources === 'object' ? raw.sources : {};
    for (const key of UI_PREFERENCE_KEYS) {
      const parsed = parseUiPreferenceSource(storedSources[key]);
      if (parsed && values[key] !== undefined) sources[key] = parsed;
    }
    return { values, sources };
  };

  const toSettings = (userPrefs: StoredTenantPrefs, workspaceModels: unknown): UserSettingsConfig => {
    const ui = extractPersistedUiPreferences(userPrefs.ui ?? userPrefs);
    return {
      ...DEFAULT_TENANT_SETTINGS,
      ...mergeDefaultModels(workspaceModels),
      ...ui,
      telemetryEnabled: false,
    };
  };

  return {
    async getUserSettings() {
      const { userPrefs, workspaceModels } = await loadRows();
      return toSettings(userPrefs, workspaceModels);
    },

    async getBootstrappedUiPreferences() {
      const { userPrefs } = await loadRows();
      return toBootstrapped(userPrefs);
    },

    async updateUserSettings(
      patch: Partial<UserSettingsConfig> & { usageOnly?: boolean },
      options?: { uiPreferenceSource?: UiPreferenceWriteSource },
    ) {
      const patchModels = mergeDefaultModels(patch);
      const hasWorkspacePatch = Object.keys(patchModels).length > 0;
      if (adapterOptions?.role === 'viewer' && Object.keys(patch).some((key) => !UI_PREFERENCE_KEY_SET.has(key))) {
        throw Object.assign(new Error('Insufficient workspace role for workspace settings'), {
          status: 403,
          code: 'role_forbidden',
        });
      }
      return withTransaction(pool, async (client) => {
        const uRes = await client.query<{ settings_json: unknown }>(
          'SELECT settings_json FROM users WHERE id = $1 FOR UPDATE',
          [userId],
        );
        const wRes = hasWorkspacePatch
          ? await client.query<{ default_models_json: unknown }>(
              'SELECT default_models_json FROM workspaces WHERE id = $1 FOR UPDATE',
              [workspaceId],
            )
          : await client.query<{ default_models_json: unknown }>(
              'SELECT default_models_json FROM workspaces WHERE id = $1 LIMIT 1',
              [workspaceId],
            );
        if (uRes.rowCount === 0 || wRes.rowCount === 0) {
          throw new Error('Tenant settings record not found');
        }
        const rawUser = (uRes.rows[0]?.settings_json ?? {}) as StoredTenantPrefs;
        const nextUi: Record<string, unknown> = { ...rawUser.ui };
        const nextSources: Record<string, unknown> = { ...rawUser.sources };
        const extractedPatch = extractPersistedUiPreferences(patch);
        const writeSource = options?.uiPreferenceSource;
        const sourceValue = writeSource === 'migrated' || writeSource === 'legacy-locale' ? 'migrated' : 'explicit';
        for (const key of Object.keys(extractedPatch) as UiPreferenceKey[]) {
          const isConditional = writeSource === 'migrated' || writeSource === 'initial-locale' || writeSource === 'legacy-locale';
          if (isConditional && nextUi[key] !== undefined) continue;
          nextUi[key] = extractedPatch[key];
          nextSources[key] = sourceValue;
        }
        const nextUserPrefs: StoredTenantPrefs = { ui: nextUi, sources: nextSources };
        await client.query(
          'UPDATE users SET settings_json = $2::jsonb WHERE id = $1',
          [userId, JSON.stringify(nextUserPrefs)],
        );
        const currentModels = mergeDefaultModels(wRes.rows[0]?.default_models_json);
        let nextModels: Partial<UserSettingsConfig> = currentModels;
        if (hasWorkspacePatch) {
          nextModels = {
            ...currentModels,
            ...patchModels,
            ...((currentModels.defaultModels || patchModels.defaultModels)
              ? { defaultModels: { ...currentModels.defaultModels, ...patchModels.defaultModels } }
              : {}),
          };
          await client.query(
            'UPDATE workspaces SET default_models_json = $2::jsonb WHERE id = $1',
            [workspaceId, JSON.stringify(nextModels)],
          );
        }
        return toSettings(nextUserPrefs, nextModels);
      });
    },
  };
}
