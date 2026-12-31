import { BRAND } from '../shared/brand.ts';
import { liveRuntimeSession } from '../server/mcp/session.ts';
import { loopbackFetch } from '../server/loopback-fetch.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AspectRatio, ModelDescriptor, ProjectMetadata, CanvasDocument } from '../shared/types.ts';
import type { WorkflowScope } from '../shared/workflow-scope.ts';
import type { RunReview } from '../shared/run-review.ts';
import { OPENTV_INSTALLER_APP_VERSION } from '../server/mcp/hosts.ts';
import { readRuntimeState, resolveRuntimeStatePath, type OpenTvRuntimeState } from '../server/mcp/runtime-state.ts';
import {
  callOpenTvMcpTool,
  createDefaultMcpDeps,
  listMcpToolCatalog,
  listMcpToolSchemas,
  type McpDeps,
  type McpToolCatalogEntry,
} from '../server/mcp/tools.ts';
import { REPO_ROOT } from '../server/paths.ts';
import { importProjectZip } from '../server/projects/archive.ts';
import { cancelPendingLogin, getCachedAccountUserId } from '../server/providers/opendesign.ts';
import { getProviderService, loadLocalEnvOnce } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { reviewRun } from '../server/workflows/run-review.ts';
import { CLI_EXIT, CliError, classifyToolErrorExitCode, type CliExitCode } from './args.ts';

export type CliTransportMode = 'http' | 'local';

export interface CliClientOptions {
  forceLocal?: boolean;
  serverUrl?: string;
  projectsRoot?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HealthProbeResult {
  alive: boolean;
  origin: string;
  runtime: OpenTvRuntimeState | null;
}

export async function probeOriginHealth(origin: string, timeoutMs = 1_500): Promise<boolean> {
  try {
    const send = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ? loopbackFetch : fetch;
    const res = await send(`${origin.replace(/\/+$/, '')}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok && res.headers.get('X-OpenTV-Auth') !== 'required';
  } catch { // fail-open: unreachable or timed-out Studio origin reports unhealthy
    return false;
  }
}

export async function detectLiveRuntime(
  options: { serverUrl?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<HealthProbeResult | null> {
  const env = options.env ?? process.env;
  const explicitUrl = options.serverUrl?.trim() || env.OPENTV_SERVER_URL?.trim();
  const runtime = await readRuntimeState(resolveRuntimeStatePath(env)).catch(() => null); // fail-open: missing or unreadable runtime state falls back to explicit URL or local mode

  const origin = (explicitUrl || runtime?.origin)?.replace(/\/+$/, '');
  if (!origin) return null;
  const matching = runtime?.origin === origin ? runtime : null;
  const alive = matching?.apiToken || matching?.mcpToken
    ? await liveRuntimeSession(matching) : await probeOriginHealth(origin);
  return alive ? { alive: true, origin, runtime: matching } : null;
}

export class CliClient {
  readonly mode: CliTransportMode;
  readonly origin: string | null;
  readonly runtime: OpenTvRuntimeState | null;

  private readonly options: CliClientOptions;
  private localDeps: McpDeps | null = null;
  private tracker: OpenTvTracker | null = null;
  private mcpSessionId: string | null = null;
  private rpcSeq = 1;

  private constructor(
    mode: CliTransportMode,
    origin: string | null,
    runtime: OpenTvRuntimeState | null,
    options: CliClientOptions,
  ) {
    this.mode = mode;
    this.origin = origin;
    this.runtime = runtime;
    this.options = options;
  }

  static async connect(options: CliClientOptions = {}): Promise<CliClient> {
    if (!options.forceLocal) {
      const live = await detectLiveRuntime({
        serverUrl: options.serverUrl,
        env: options.env,
      });
      if (live) {
        return new CliClient('http', live.origin, live.runtime, options);
      }
    }
    return new CliClient('local', null, null, options);
  }

  private getLocalDeps(): McpDeps {
    if (this.localDeps) return this.localDeps;
    loadLocalEnvOnce(REPO_ROOT);
    const configPath = this.options.configPath ?? getProviderService().configPath;
    this.tracker = new OpenTvTracker({
      configFilePath: configPath,
      configDir: path.dirname(configPath),
      env: this.options.env,
      sdkName: 'tracert-mcp-stdio',
      getUserId: getCachedAccountUserId,
    });
    this.localDeps = createDefaultMcpDeps({
      projectsRoot: this.options.projectsRoot,
      configPath: this.options.configPath,
      tracker: this.tracker,
      transport: 'stdio',
    });
    return this.localDeps;
  }

  listToolCatalog(): McpToolCatalogEntry[] {
    return listMcpToolCatalog();
  }

  listToolSchemas(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return listMcpToolSchemas(false) as Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;
  }

  private async request(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    const runtime = this.runtime;
    if (runtime && runtime.origin === this.origin && runtime.origin === 'http://127.0.0.1:' + runtime.port) {
      if ((runtime.apiToken || runtime.mcpToken) && !await liveRuntimeSession(runtime)) {
        throw new CliError('STUDIO_INSTANCE_CHANGED', 'Studio instance changed. Reconnect before retrying.');
      }
      if (url === runtime.origin + '/mcp' && runtime.mcpToken) headers.set('Authorization', 'Bearer ' + runtime.mcpToken);
      if (url.startsWith(runtime.origin + standaloneApiPrefix + '/') && runtime.apiToken) headers.set('X-OpenTV-Token', runtime.apiToken);
      return loopbackFetch(url, { ...init, headers });
    }
    return fetch(url, { ...init, headers, redirect: 'error' });
  }

  private async ensureHttpSession(): Promise<string | null> {
    if (this.mcpSessionId || !this.origin) return this.mcpSessionId;
    const clientVersion =
      this.options.env?.OPENTV_APP_VERSION?.trim() ||
      process.env.OPENTV_APP_VERSION?.trim() ||
      OPENTV_INSTALLER_APP_VERSION;
    const res = await this.request(`${this.origin}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.rpcSeq++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'opentv-cli', version: clientVersion },
        },
      }),
    });
    if (!res.ok) {
      throw new CliError('HTTP_MCP_ERROR', `Failed to initialize HTTP MCP session (HTTP ${res.status}).`);
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.mcpSessionId = sid;
    return this.mcpSessionId;
  }

  async callTool<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.mode === 'http' && this.origin) {
      const sessionId = await this.ensureHttpSession();
      const res = await this.request(`${this.origin}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.rpcSeq++,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => ''); // fail-open: omit unreadable error body from HTTP error message
        throw new CliError(
          'HTTP_MCP_ERROR',
          `MCP tool "${name}" failed with HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`,
        );
      }
      const rpc = (await res.json()) as {
        error?: { code?: number; message?: string };
        result?: {
          isError?: boolean;
          content?: Array<{ type: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        };
      };
      if (rpc.error) {
        throw new CliError('MCP_RPC_ERROR', rpc.error.message || `Tool "${name}" failed.`);
      }
      const result = rpc.result;
      if (!result) {
        throw new CliError('MCP_EMPTY_RESULT', `Tool "${name}" returned an empty response.`);
      }
      if (result.isError) {
        const structured = result.structuredContent;
        const text = result.content?.[0]?.text || String(structured?.error ?? `Tool "${name}" failed.`);
        const code = typeof structured?.code === 'string' ? structured.code : 'TOOL_ERROR';
        const hint = typeof structured?.hint === 'string' ? structured.hint : undefined;
        throw new CliError(code, text, {
          exitCode: classifyToolErrorExitCode(text, code),
          hint,
          details: structured,
        });
      }
      if (result.structuredContent && typeof result.structuredContent === 'object') {
        return result.structuredContent as T;
      }
      const text = result.content?.[0]?.text ?? '{}';
      try {
        return JSON.parse(text) as T;
      } catch {
        return { text } as unknown as T;
      }
    }

    const deps = this.getLocalDeps();
    const res = await callOpenTvMcpTool(name, args, deps);
    if (res.isError) {
      const structured = res.structuredContent;
      const text = res.content[0]?.text || String(structured?.error ?? `Tool "${name}" failed.`);
      const code = typeof structured?.code === 'string' ? structured.code : 'TOOL_ERROR';
      const hint = typeof structured?.hint === 'string' ? structured.hint : undefined;
      throw new CliError(code, text, {
        exitCode: classifyToolErrorExitCode(text, code),
        hint,
        details: structured,
      });
    }
    return (res.structuredContent ?? {}) as T;
  }

  async getAccountDetails(refresh = false): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/status?refresh=${refresh ? 'true' : 'false'}`);
      if (res.ok) {
        const data = (await res.json()) as { account?: Record<string, unknown> };
        if (data.account) return data.account;
      }
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.getAccountStatus(refresh)) as unknown as Record<string, unknown>;
  }

  async getAccountBalanceUsd(): Promise<number | null> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/balance`);
      if (res.ok) {
        const data = (await res.json()) as { availableUsd?: number | null };
        return typeof data.availableUsd === 'number' ? data.availableUsd : null;
      }
    }
    const deps = this.getLocalDeps();
    return await deps.providers.getAccountBalanceUsd().catch(() => null); // fail-open: unavailable account balance reports null
  }

  async logoutAccount(): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/logout`, { method: 'POST' });
      if (!res.ok) {
        throw new CliError('LOGOUT_FAILED', `Failed to sign out (HTTP ${res.status}).`);
      }
      const data = (await res.json()) as { account?: Record<string, unknown> };
      return data.account ?? { signedIn: false };
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.logoutAccount()) as unknown as Record<string, unknown>;
  }

  async switchWorkspace(workspaceId: string): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId }),
      });
      const payload = (await res.json().catch(() => ({}))) as { account?: Record<string, unknown>; error?: string }; // fail-open: non-JSON response falls back to HTTP status error
      if (!res.ok) {
        throw new CliError('WORKSPACE_SWITCH_FAILED', payload.error || `Failed to switch workspace (HTTP ${res.status}).`);
      }
      return payload.account ?? {};
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.setActiveOpenDesignWorkspace(workspaceId)) as unknown as Record<string, unknown>;
  }

  async reviewCanvasRun(
    projectId: string,
    canvasId: string,
    scope: WorkflowScope,
    revision: string,
  ): Promise<RunReview> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(
        `${this.origin}/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/run-review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...scope, expectedRevision: revision }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as RunReview & { error?: string; code?: string }; // fail-open: non-JSON response falls back to HTTP status error
      if (!res.ok) {
        throw new CliError(
          payload.code || 'RUN_REVIEW_FAILED',
          payload.error || `Run review failed (HTTP ${res.status}).`,
          { exitCode: classifyToolErrorExitCode(payload.error || '', payload.code) },
        );
      }
      return payload;
    }

    const deps = this.getLocalDeps();
    const models: ModelDescriptor[] = await deps.providers.listModels();
    return await reviewRun(deps.projectStore, projectId, canvasId, scope, revision, models, () => true);
  }

  async importProjectArchive(
    zipPath: string,
    name?: string,
  ): Promise<{ project: ProjectMetadata; canvas: CanvasDocument; missingAssets?: unknown[] }> {
    const resolved = path.resolve(zipPath);
    const bytes = await readFile(resolved);
    if (this.mode === 'http' && this.origin) {
      const query = new URLSearchParams({ wait: '1' });
      if (name) query.set('name', name);
      const res = await this.request(`${this.origin}/api/projects/import?${query.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: new Uint8Array(bytes),
      });
      const payload = (await res.json().catch(() => ({}))) as { // fail-open: non-JSON response falls back to HTTP status error
        project?: ProjectMetadata;
        canvas?: CanvasDocument;
        missingAssets?: unknown[];
        error?: string;
      };
      if (!res.ok || !payload.project || !payload.canvas) {
        throw new CliError('IMPORT_FAILED', payload.error || `Failed to import archive (HTTP ${res.status}).`);
      }
      return {
        project: payload.project,
        canvas: payload.canvas,
        ...(payload.missingAssets ? { missingAssets: payload.missingAssets } : {}),
      };
    }

    const deps = this.getLocalDeps();
    return await importProjectZip(deps.projectStore, bytes, { name });
  }

  async resolveProjectRootDir(projectId: string): Promise<string | undefined> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/projects/${encodeURIComponent(projectId)}`).catch(() => null); // fail-open: HTTP lookup failure falls back to opentv_list_projects
      if (res?.ok) {
        const data = (await res.json().catch(() => null)) as { project?: { rootDir?: string } } | null; // fail-open: non-JSON project payload falls back to opentv_list_projects
        if (typeof data?.project?.rootDir === 'string' && data.project.rootDir) {
          return data.project.rootDir;
        }
      }
    }
    const listed = await this.callTool<{ projects?: Array<{ id: string; rootDir?: string }> }>('opentv_list_projects', {
      limit: 200,
    });
    return listed.projects?.find((p) => p.id === projectId)?.rootDir;
  }

  async ensureQuickProject(aspectRatio?: AspectRatio): Promise<{
    projectId: string;
    canvasId: string;
    created: boolean;
  }> {
    const listed = await this.callTool<{
      projects?: Array<{ id: string; name?: string; activeCanvasId?: string; tags?: string[] }>;
    }>('opentv_list_projects', { limit: 200 });
    const existing = listed.projects?.find(
      (p) =>
        (Array.isArray(p.tags) && p.tags.includes('cli-quick')) ||
        p.name === 'Quick Studio',
    );
    if (existing) {
      const canvasesRes = await this.callTool<{
        activeCanvasId?: string;
        canvases?: Array<{ id: string }>;
      }>('opentv_list_canvases', { projectId: existing.id });
      const canvasId = canvasesRes.activeCanvasId || existing.activeCanvasId || canvasesRes.canvases?.[0]?.id;
      if (canvasId) {
        return { projectId: existing.id, canvasId, created: false };
      }
    }
    const created = await this.callTool<{
      project?: { id: string; activeCanvasId?: string };
      canvas?: { id: string };
    }>('opentv_create_project', {
      name: 'Quick Studio',
      kind: 'video',
      aspectRatio: aspectRatio || '9:16',
      description: `Auto-created workspace for ${BRAND.displayName} CLI quick generations.`,
      tags: ['cli-quick'],
    });
    const projectId = created.project?.id;
    const canvasId = created.canvas?.id || created.project?.activeCanvasId;
    if (!projectId || !canvasId) {
      throw new CliError('QUICK_PROJECT_FAILED', 'Failed to initialize Quick Studio project.');
    }
    return { projectId, canvasId, created: true };
  }

  async close(): Promise<void> {
    if (this.mcpSessionId && this.origin) {
      await this.request(`${this.origin}/mcp`, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': this.mcpSessionId },
        signal: AbortSignal.timeout(1_000),
      }).catch(() => undefined); // fail-open: best-effort HTTP MCP session teardown
      this.mcpSessionId = null;
    }
    if (this.localDeps) {
      cancelPendingLogin();
    }
    if (this.tracker) {
      await this.tracker.shutdown(1_500).catch(() => undefined); // fail-open: best-effort telemetry flush on CLI shutdown
      this.tracker = null;
    }
  }
}

export function formatExitError(error: unknown): {
  code: string;
  message: string;
  exitCode: CliExitCode;
  hint?: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: error.message,
      exitCode: error.exitCode,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'INTERNAL_ERROR',
    message,
    exitCode: CLI_EXIT.ERROR,
  };
}
