import type { Hono } from 'hono';
import path from 'node:path';
import {
  ALLOWED_SKILL_TEXT_EXTENSIONS,
  isSkillCategory,
  isSkillExecutionBoundary,
  isSkillMediaType,
  type SkillCategory,
  type SkillExecutionBoundary,
  type SkillMediaType,
  type SkillOrigin,
} from '../../shared/skill-catalog.ts';
import { observeConnection } from '../connection-tracking.ts';
import { cleanupLocalIntegrations } from '../mcp/cleanup.ts';
import type { StdioMcpTransportConfig } from '../mcp/doctor.ts';
import { validateLoopbackMcpEndpoint } from '../mcp/endpoint.ts';
import {
  inspectMcpHostStatuses,
  resolveExternalNodeRuntime,
  setupMcpHost,
  syncInstalledMcpHosts,
  uninstallMcpHost,
} from '../mcp/hosts.ts';
import type { McpSession } from '../mcp/session.ts';
import { waitForStartupMcpReady } from '../mcp/startup.ts';
import { mcpArgs } from '../paths.ts';
import type { SkillStore } from '../skills/store.ts';
import type { OpenTvTracker } from '../tracking.ts';

function resolveRequestOrigin(req: Request, fallbackUrl: string): string {
  const host = req.headers.get('host');
  if (!host) return fallbackUrl;
  const rawProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'http';
  return `${proto}://${host}`;
}

export interface SkillMarketplaceRouteDeps {
  skillStore: SkillStore;
  canRefreshCatalog: boolean;
  getStartupMcpReady: () => Promise<void>;
}

export function registerSkillMarketplaceRoutes(api: Hono, deps: SkillMarketplaceRouteDeps): void {
  const { skillStore, canRefreshCatalog, getStartupMcpReady } = deps;

  // ==================== SKILL MARKETPLACE ====================

  api.get('/skills', async (c) => {
    const q = c.req.query('q') || undefined;
    const rawCat = c.req.query('category');
    const rawMedia = c.req.query('mediaType');
    const rawBoundary = c.req.query('boundary');
    const rawOrigin = c.req.query('origin');
    const enabledOnly = c.req.query('enabledOnly') === 'true';
    const refresh = canRefreshCatalog && c.req.query('refresh') === 'true';

    const category: SkillCategory | undefined =
      rawCat && isSkillCategory(rawCat) ? rawCat : undefined;
    const mediaType: SkillMediaType | undefined =
      rawMedia && isSkillMediaType(rawMedia) ? rawMedia : undefined;
    const boundary: SkillExecutionBoundary | undefined =
      rawBoundary && isSkillExecutionBoundary(rawBoundary) ? rawBoundary : undefined;
    const origin: SkillOrigin | undefined =
      rawOrigin === 'official' || rawOrigin === 'hosted' || rawOrigin === 'custom'
        ? rawOrigin
        : undefined;

    const result = await skillStore.listCatalog({
      q,
      category,
      mediaType,
      boundary,
      origin,
      enabledOnly,
      refresh,
    });
    return c.json(result);
  });

  api.post('/skills/sync', async (c) => {
    const result = await skillStore.listCatalog({ refresh: true });
    return c.json(result);
  });

  api.post('/skills/import', async (c) => {
    // fail-open: malformed JSON yields 400 sourceDir is required
    const body = (await c.req.json().catch(() => ({}))) as {
      sourceDir?: string;
      id?: string;
      category?: SkillCategory;
      mediaType?: SkillMediaType;
      executionBoundary?: SkillExecutionBoundary;
      force?: boolean;
    };
    if (!body.sourceDir || typeof body.sourceDir !== 'string') {
      return c.json({ error: 'sourceDir is required' }, 400);
    }
    const skill = await skillStore.importCustomSkill({
      sourceDir: body.sourceDir,
      id: body.id,
      category: body.category,
      mediaType: body.mediaType,
      executionBoundary: body.executionBoundary,
      force: body.force,
    });
    return c.json({ skill }, 201);
  });

  api.post('/skills/install', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return c.json({ error: 'JSON object body is required' }, 400);
    }
    const body = rawBody as {
      skillIds?: unknown;
      host?: unknown;
      force?: unknown;
    };
    let skillIds: string[] | undefined;
    if (body.skillIds !== undefined) {
      if (
        !Array.isArray(body.skillIds) ||
        body.skillIds.some((id) => typeof id !== 'string' || !id.trim())
      ) {
        return c.json({ error: 'skillIds must be an array of non-empty strings' }, 400);
      }
      skillIds = body.skillIds.map((id) => id.trim());
    }
    if (body.host !== undefined && typeof body.host !== 'string') {
      return c.json({ error: 'host must be a string' }, 400);
    }
    // Let startup finish any already-planned bundled copies before replacing an installation.
    await getStartupMcpReady();
    const result = await skillStore.installSkillsToHost({
      skillIds,
      host: body.host ?? 'agents',
      force: Boolean(body.force),
    });
    return c.json(result);
  });

  api.get('/skills/:id', async (c) => {
    const id = c.req.param('id');
    const filePath = c.req.query('file') || 'SKILL.md';
    const skill = await skillStore.getSkillDetail(id, filePath);
    return c.json({ skill });
  });

  api.get('/skills/:id/files', async (c) => {
    const id = c.req.param('id');
    const relPath = c.req.query('path') || 'SKILL.md';
    const { file, bytes } = await skillStore.readSkillFileBytes(id, relPath);
    const ext = path.extname(file.path).toLowerCase();
    const isBinary = !ALLOWED_SKILL_TEXT_EXTENSIONS.has(ext);
    return c.json({
      file,
      isBinary,
      content: isBinary
        ? `[Binary asset: ${file.path} (${bytes.byteLength} bytes)]`
        : bytes.toString('utf8'),
    });
  });

  api.get('/skills/:id/asset', async (c) => {
    const id = c.req.param('id');
    const relPath = c.req.query('path') || '';
    if (!relPath) {
      return c.json({ error: 'Query param "path" is required' }, 400);
    }
    const { file, bytes, contentType } = await skillStore.readSkillImageAsset(id, relPath);
    const etag = `"${file.sha256}"`;
    if (c.req.header('if-none-match') === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(bytes.byteLength),
        ETag: etag,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  });

  api.patch('/skills/:id', async (c) => {
    const id = c.req.param('id');
    // fail-open: malformed JSON yields 400 enabled boolean is required
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    if (typeof body.enabled !== 'boolean') {
      return c.json({ error: 'enabled boolean is required' }, 400);
    }
    const skill = await skillStore.setSkillEnabled(id, body.enabled);
    return c.json({ skill });
  });

  api.post('/skills/:id/install', async (c) => {
    const id = c.req.param('id');
    // fail-open: install body is optional and defaults to agents host
    const body = (await c.req.json().catch(() => ({}))) as {
      host?: string;
      force?: boolean;
    };
    // Let startup finish any already-planned bundled copies before replacing an installation.
    await getStartupMcpReady();
    const result = await skillStore.installSkillsToHost({
      skillIds: id === 'all' ? undefined : [id],
      host: body.host ?? 'agents',
      force: Boolean(body.force),
    });
    return c.json(result);
  });

  api.delete('/skills/:id', async (c) => {
    const id = c.req.param('id');
    await skillStore.deleteCustomSkill(id);
    return c.json({ ok: true });
  });
}

export interface McpIntegrationRouteDeps {
  repoRoot: string;
  projectsRoot: string;
  configPath?: string;
  env: NodeJS.ProcessEnv;
  skillStore: SkillStore;
  tracker: OpenTvTracker;
  shouldWriteRuntimeState: boolean;
  mcpToken?: string;
  getInitialPolicy: () => Promise<void> | undefined;
  getStartupMcpReady: () => Promise<void>;
  getCurrentBaseUrl: () => string;
  getHostedSkillsCatalogEnabled: () => boolean;
  session: () => McpSession | undefined;
  mcpHostOptions: () => {
    repoRoot: string;
    projectsDir: string;
    appVersion: string;
    session: McpSession | undefined;
  };
  getFailedMcpHosts: () => string[];
  setFailedMcpHosts: (hosts: string[]) => void;
  spliceNewMcpHosts: () => string[];
  filterNewMcpHosts: (host: string) => void;
  clearNewMcpHosts: () => void;
}

export function registerMcpIntegrationRoutes(api: Hono, deps: McpIntegrationRouteDeps): void {
  const {
    repoRoot,
    projectsRoot,
    configPath,
    env,
    skillStore,
    tracker,
    shouldWriteRuntimeState,
    mcpToken,
    getInitialPolicy,
    getStartupMcpReady,
    getCurrentBaseUrl,
    getHostedSkillsCatalogEnabled,
    session,
    mcpHostOptions,
    getFailedMcpHosts,
    setFailedMcpHosts,
    spliceNewMcpHosts,
    filterNewMcpHosts,
    clearNewMcpHosts,
  } = deps;

  api.get('/mcp/config', async (c) => {
    if (shouldWriteRuntimeState) await getInitialPolicy();
    const startupReady = getStartupMcpReady();
    await (mcpToken ? startupReady : waitForStartupMcpReady(startupReady));
    const baseUrl = getCurrentBaseUrl();
    const origin = mcpToken ? baseUrl : resolveRequestOrigin(c.req.raw, baseUrl);
    const { listMcpResourceCatalogAsync } = await import('../mcp/tools.ts');
    const { getClientConfigs } = await import('../mcp/http.ts');
    const resources = await listMcpResourceCatalogAsync(skillStore);
    const baseConfig = getClientConfigs(origin, repoRoot, resources, session());
    if (mcpToken) c.header('Cache-Control', 'no-store');
    const statusReport = await inspectMcpHostStatuses({
      ...mcpHostOptions(),
      endpoint: baseConfig.endpoint,
    });
    return c.json({
      ...baseConfig,
      translocated: statusReport.translocated,
      availableSkills: statusReport.availableSkills,
      appVersion: statusReport.appVersion,
      lastSyncedAt: statusReport.lastSyncedAt,
      lastAutoConnectAt: statusReport.lastAutoConnectAt,
      autoConnectedHosts: statusReport.autoConnectedHosts,
      dismissedHosts: statusReport.dismissedHosts,
      hostStatuses: statusReport.hosts,
      failedHosts: getFailedMcpHosts(),
      newHosts: spliceNewMcpHosts(),
      clients: baseConfig.clients.map((client) => ({
        ...client,
        connection: statusReport.hosts[client.hostId],
      })),
    });
  });

  // Only our own MCP probes need desktop catalog verification. Keep these
  // settings out of external agent environments and persisted host entries.
  const probeStdio = async (transport: StdioMcpTransportConfig) => {
    const packaged = env.OPENTV_DESKTOP_APP === '1' && env.OPENTV_DESKTOP_PACKAGED === '1';
    const probeEnv = {
      ...(packaged && { OPENTV_DESKTOP_APP: '1', OPENTV_DESKTOP_PACKAGED: '1' }),
      ...(env.OPENTV_SKILLS_SOURCE && { OPENTV_SKILLS_SOURCE: env.OPENTV_SKILLS_SOURCE }),
      ...transport.env,
    };
    return (await import('../mcp/doctor.ts')).checkStdioMcpTransport({ ...transport, env: probeEnv }, {
      hostedSkillsCatalogEnabled: getHostedSkillsCatalogEnabled(),
    });
  };

  api.post('/mcp/check', async (c) => {
    const baseUrl = getCurrentBaseUrl();
    const origin = mcpToken ? baseUrl : resolveRequestOrigin(c.req.raw, baseUrl);
    // fail-open: check body is optional and defaults to mode both
    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: 'both' | 'http' | 'stdio';
      endpoint?: string;
    };
    const mode = body.mode ?? 'both';
    if (mode !== 'both' && mode !== 'http' && mode !== 'stdio') {
      return c.json({ error: 'Invalid mode; expected both, http, or stdio' }, 400);
    }
    const defaultEndpoint = `${origin.replace(/\/+$/, '')}/mcp`;
    const endpoint = body.endpoint?.trim()
      ? validateLoopbackMcpEndpoint(body.endpoint.trim())
      : defaultEndpoint;
    const nodeRuntime = resolveExternalNodeRuntime();
    const [httpCheck, stdioCheck] = await observeConnection(tracker, c.req.raw, 'mcp_check', () => Promise.all([
      mode === 'stdio' ? Promise.resolve(null) : import('../mcp/doctor.ts').then(({ checkHttpMcpEndpoint }) => checkHttpMcpEndpoint(endpoint, { session: session() })),
      mode === 'http'
        ? Promise.resolve(null)
        : probeStdio({
            type: 'stdio',
            command: nodeRuntime.command,
            args: mcpArgs(),
            cwd: repoRoot,
            env: {
              ...nodeRuntime.env,
              OPENTV_PROJECTS_DIR: projectsRoot,
              ...(configPath ? { OPENTV_CONFIG_PATH: configPath } : {}),
            },
          }),
    ]), (checks) => checks.every((check) => !check || check.ok));
    const ok = (httpCheck ? httpCheck.ok : true) && (stdioCheck ? stdioCheck.ok : true);
    return c.json({ ok, endpoint, http: httpCheck, stdio: stdioCheck, checkedAt: new Date().toISOString() });
  });

  api.post('/mcp/setup', async (c) => {
    const baseUrl = getCurrentBaseUrl();
    const origin = mcpToken ? baseUrl : resolveRequestOrigin(c.req.raw, baseUrl);
    // fail-open: malformed JSON yields 400 host is required
    const body = (await c.req.json().catch(() => ({}))) as {
      host?: string;
      transport?: 'stdio' | 'http';
      installSkills?: boolean;
      dryRun?: boolean;
      force?: boolean;
      launcherOnly?: boolean;
      verify?: boolean;
    };
    if (!body.host || typeof body.host !== 'string') {
      return c.json({ error: 'host is required (e.g. codex, claude, claude-desktop, agy, cursor, opencode, hermes)' }, 400);
    }
    if (body.transport !== undefined && body.transport !== 'stdio' && body.transport !== 'http') {
      return c.json({ error: 'Invalid transport; expected "stdio" or "http"' }, 400);
    }
    await getStartupMcpReady();
    const host = body.host;
    const setup = async () => {
      const result = await setupMcpHost({
        session: session(),
        host,
        transport: body.transport ?? 'stdio',
        endpoint: `${origin.replace(/\/+$/, '')}/mcp`,
        repoRoot,
        projectsDir: projectsRoot,
        installSkills: body.installSkills ?? true,
        dryRun: body.dryRun ?? false,
        force: body.force ?? false,
        launcherOnly: body.launcherOnly ?? false,
      });
      let verification = null;
      if (body.verify !== false && !result.dryRun) {
        verification =
          result.transport === 'http'
            ? await import('../mcp/doctor.ts').then(({ checkHttpMcpEndpoint }) => checkHttpMcpEndpoint(result.endpoint, { session: session() }))
            : await probeStdio(result.transportConfig as StdioMcpTransportConfig);
      }
      if (!result.dryRun && !body.launcherOnly && verification?.ok !== false) {
        setFailedMcpHosts(getFailedMcpHosts().filter((h) => h !== result.host));
      }
      return { setup: result, verification };
    };
    return c.json(await observeConnection(tracker, c.req.raw, body.dryRun ? undefined : 'mcp_setup', setup,
      (result) => result.setup.ok && (result.verification?.ok ?? true)));
  });

  api.post('/mcp/uninstall', async (c) => {
    // fail-open: malformed JSON yields 400 host is required
    const body = (await c.req.json().catch(() => ({}))) as {
      host?: string;
      removeSkills?: boolean;
      force?: boolean;
    };
    if (!body.host || typeof body.host !== 'string') {
      return c.json({ error: 'host is required (e.g. codex, claude, claude-desktop, agy, cursor, opencode, hermes)' }, 400);
    }
    await getStartupMcpReady();
    const uninstall = await uninstallMcpHost({
      host: body.host,
      repoRoot,
      removeSkills: body.removeSkills ?? true,
      force: body.force ?? false,
    });
    setFailedMcpHosts(getFailedMcpHosts().filter((h) => h !== uninstall.host));
    filterNewMcpHosts(uninstall.host);
    return c.json({ ok: true, uninstall });
  });

  api.post('/mcp/cleanup', async (c) => {
    // fail-open: malformed JSON fails closed to 403 confirmation required
    if (env.OPENTV_DESKTOP_APP !== '1' || (await c.req.json<{ confirm?: boolean }>().catch(() => null))?.confirm !== true) {
      return c.json({ error: 'Desktop cleanup confirmation required.' }, 403);
    }
    await getStartupMcpReady();
    const result = await cleanupLocalIntegrations();
    setFailedMcpHosts(result.failedHosts);
    clearNewMcpHosts();
    return c.json(result);
  });

  api.post('/mcp/sync', async (c) => {
    await getStartupMcpReady();
    const sync = await observeConnection(tracker, c.req.raw, 'mcp_sync', () => syncInstalledMcpHosts(mcpHostOptions()), (result) => result.failedHosts?.length ? false : result.synced || undefined);
    setFailedMcpHosts(sync.failedHosts ?? []);
    return c.json({ ok: true, sync });
  });
}
