import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import pg from 'pg';
import type {
  CloudProjectHooks,
  CloudProviderHooks,
  CloudServerOptions,
  CloudTenantCredential,
} from '../server/cloud-contracts.ts';
import { httpShutdown } from '../server/http-shutdown.ts';
import { createServer as createCoreServer, type OpenTvServerHandle } from '../server/index.ts';
import { peerSocket } from '../server/request-guard.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { loadCloudConfig, type CloudConfig } from './config.ts';
import { assertRuntimeDbRole, assertSchemaCurrent, createPgPool, type PgPool } from './db.ts';
import { createCloudLogger, type CloudLogger } from './logger.ts';
import { safeNextPath } from './auth/pages.ts';
import {
  CloudAuthService,
  readSessionTokenFromCookie,
  verifyCsrfToken,
  type CloudAuthSession,
} from './auth/service.ts';
import { createSmtpSender, type EmailSender } from './auth/smtp.ts';
import {
  extractClientIp,
  handleAuthRoute,
  isTrustedRequestOrigin,
  SlidingWindowLimiter,
} from './gateway-auth.ts';
import {
  BoundedUploadLimiter,
  computeTextActualMicroFromUsage,
  isApiOrControlPath,
  isHtmlNavigation,
  isSsePath,
  needsCredentialPrefetch,
  needsProjectOwnershipSync,
  normalizeGatewayPathname,
  readBoundedProjectCreateJson,
  redactCloudProjectResponse,
  resolveCloudBillingResolution,
  trackAbortController,
  wrapCloudSseResponse,
} from './gateway-helpers.ts';
import {
  createPgTenantSettingsAdapter,
  evaluateCloudRoute,
  handleCloudHealthRequest,
  isRoleAllowedForRoute,
  rejectsProjectRootDir,
} from './route-policy.ts';
import { PooledSubKeyProvisioner } from './keys/pool.ts';
import { renderCloudMetrics, verifyBearerAdminToken } from './metrics.ts';
import { handleCloudWorkspaceRoute } from './workspaces/service.ts';
import { isModelPriced, quoteOperation } from './billing/quote.ts';
import { deriveOpId, QuotaLedger } from './billing/ledger.ts';
import { S3Client } from './storage/s3-client.ts';
import { PgWorkspaceRegistry, startProjectDeletionReaper } from './storage/workspace-registry.ts';
import { PgJobScheduler, startOrphanRecoveryLoop } from './queue/pg-job-scheduler.ts';

const __filename = fileURLToPath(import.meta.url);
const API = standaloneApiPrefix;
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface CloudTenantContext {
  session: CloudAuthSession;
  workspaceId: string;
  userId: string;
  cachedCred?: CloudTenantCredential | null;
}

export interface CloudGatewayDeps {
  pool?: PgPool;
  s3?: S3Client;
  sendEmail?: EmailSender;
  logger?: CloudLogger;
  enableListener?: boolean;
  skipSchemaCheck?: boolean;
  skipRoleCheck?: boolean;
  skipDirProbe?: boolean;
  onJobFreed?: (payload: string) => void;
  webDistDir?: string;
  orphanRecoveryIntervalMs?: number;
  projectDeletionReapIntervalMs?: number;
}

export interface CloudGatewayHandle {
  app: Hono;
  server: Server;
  host: string;
  readonly port: number;
  readonly url: string;
  pool: PgPool;
  scheduler: PgJobScheduler;
  coreHandle: OpenTvServerHandle;
  getRedirectReadsEnabled: () => boolean;
  listen: (portOverride?: number, hostOverride?: string) => Promise<{ port: number; url: string }>;
  close: () => Promise<void>;
}

async function assertWritableDir(baseDir: string): Promise<void> {
  const workspacesDir = path.join(baseDir, 'workspaces');
  await mkdir(workspacesDir, { recursive: true });
  const probe = path.join(workspacesDir, `.probe-${randomUUID()}`);
  await writeFile(probe, 'ok', 'utf8');
  await unlink(probe);
}

function buildS3Client(config: CloudConfig): S3Client | undefined {
  if (!config.s3) return undefined;
  return new S3Client({
    endpoint: config.s3.endpoint,
    region: config.s3.region,
    bucket: config.s3.bucket,
    accessKeyId: config.s3.accessKeyId,
    secretAccessKey: config.s3.secretAccessKey,
    publicOrigin: config.s3.publicOrigin,
  });
}

export async function createCloudGateway(
  config: CloudConfig,
  deps: CloudGatewayDeps = {},
): Promise<CloudGatewayHandle> {
  const logger = deps.logger ?? createCloudLogger();
  const ownsPool = !deps.pool;
  const pool = deps.pool ?? createPgPool(config.databaseUrl);
  if (!deps.skipSchemaCheck) await assertSchemaCurrent(pool);
  if (!deps.skipRoleCheck) await assertRuntimeDbRole(pool);
  if (!deps.skipDirProbe) await assertWritableDir(config.projectsDir);

  const s3 = deps.s3 ?? buildS3Client(config);
  if (!s3) throw new Error('S3 configuration is required to start cloud gateway');

  let redirectReadsEnabled = false;
  if (config.s3?.redirectReads === '1') {
    redirectReadsEnabled = true;
  } else if (config.s3?.redirectReads === '0') {
    redirectReadsEnabled = false;
  } else {
    const probe = await s3.probeCorsRedirect(config.trustedOrigins, AbortSignal.timeout(10_000));
    if (probe.ok) {
      redirectReadsEnabled = true;
    } else {
      redirectReadsEnabled = false;
      logger.warn({ event: 'S3_CORS_FALLBACK', errorCategory: probe.reason ?? 'cors_probe_failed' });
    }
  }

  const trustedOrigins = new Set(config.trustedOrigins);
  const sendEmail = deps.sendEmail ?? (config.smtp
    ? createSmtpSender(config.smtp)
    : async () => { throw new Error('SMTP is not configured'); });
  const authService = new CloudAuthService({
    pool,
    otpPepper: config.otpPepper,
    publicOrigin: config.publicOrigin,
    sendEmail,
    logger,
  });
  const keyPool = new PooledSubKeyProvisioner(pool, config.masterKeys);
  const ledger = new QuotaLedger(pool, config.billingTimeZone, logger);
  const registry = new PgWorkspaceRegistry({
    pool,
    baseProjectsRoot: config.projectsDir,
    s3,
    redirectReadsEnabled: () => redirectReadsEnabled,
    evictionEnabled: () => config.cloudEvict, logger,
  });
  const scheduler = new PgJobScheduler({ pool });

  const tenantAls = new AsyncLocalStorage<CloudTenantContext>();
  const reqContextMap = new WeakMap<Request, CloudTenantContext>();
  const projectHooksCache = new Map<string, CloudProjectHooks>();

  const requireTenant = (): CloudTenantContext => {
    const ctx = tenantAls.getStore();
    if (!ctx) throw new Error('Cloud tenant context is missing');
    return ctx;
  };

  const getCachedHooks = (workspaceId: string, userId: string): CloudProjectHooks => {
    let hooks = projectHooksCache.get(workspaceId);
    if (!hooks) {
      hooks = registry.buildProjectHooks(workspaceId, userId);
      projectHooksCache.set(workspaceId, hooks);
    }
    return hooks;
  };

  const loadCredForContext = async (ctx: CloudTenantContext): Promise<CloudTenantCredential | undefined> => {
    if (ctx.cachedCred !== undefined) return ctx.cachedCred ?? undefined;
    const cred = await keyPool.getAssignedCredential(ctx.workspaceId);
    ctx.cachedCred = cred ?? null;
    return cred;
  };

  const projectHooks: CloudProjectHooks = {
    managedProjectsRoot: (wsId) => registry.managedProjectsRoot(wsId),
    listReadyProjectIds: async () => {
      const ctx = tenantAls.getStore();
      if (!ctx) return undefined;
      return registry.refreshOwnedProjects(ctx.workspaceId);
    },
    onProjectReserved: async (projectId, rootDir) => {
      const ctx = requireTenant();
      // Pass current request's userId cleanly without sharing mutable user state on cached hooks.
      await registry.buildProjectHooks(ctx.workspaceId, ctx.userId).onProjectReserved!(projectId, rootDir);
    },
    commitCreation: async (projectId, project) => {
      const ctx = requireTenant();
      await getCachedHooks(ctx.workspaceId, ctx.userId).commitCreation!(projectId, project);
    },
    abortCreation: async (projectId, rootDir) => {
      const ctx = requireTenant();
      await getCachedHooks(ctx.workspaceId, ctx.userId).abortCreation!(projectId, rootDir);
    },
    onProjectDeleted: async (projectId) => {
      const ctx = requireTenant();
      await getCachedHooks(ctx.workspaceId, ctx.userId).onProjectDeleted!(projectId);
    },
    assetStorage: {
      listLiveAssets: async (projectId) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.listLiveAssets(projectId);
      },
      getAssetVersion: async (projectId, rel) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.getAssetVersion!(projectId, rel);
      },
      putAssetFile: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.putAssetFile(input);
      },
      updateAssetMetadata: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.updateAssetMetadata(input);
      },
      materializeAsset: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.materializeAsset(input);
      },
      deleteAsset: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.deleteAsset(input);
      },
      headAsset: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.headAsset(input);
      },
      getReadRedirectUrl: async (input) => {
        const ctx = requireTenant();
        return getCachedHooks(ctx.workspaceId, ctx.userId).assetStorage!.getReadRedirectUrl!(input);
      },
    },
    isEvictionEnabled: () => config.cloudEvict,
  };

  const providerHooks: CloudProviderHooks = {
    tenantSettings: {
      getUserSettings: async () => {
        const ctx = tenantAls.getStore();
        if (!ctx) return undefined;
        return createPgTenantSettingsAdapter(pool, ctx.userId, ctx.workspaceId).getUserSettings();
      },
      getBootstrappedUiPreferences: async () => {
        const ctx = tenantAls.getStore();
        if (!ctx) return { values: {}, sources: {} };
        return createPgTenantSettingsAdapter(pool, ctx.userId, ctx.workspaceId).getBootstrappedUiPreferences();
      },
      updateUserSettings: async (patch, options) => {
        const ctx = requireTenant();
        return createPgTenantSettingsAdapter(pool, ctx.userId, ctx.workspaceId).updateUserSettings(patch, options);
      },
    },
    tenantCredentialHook: async () => {
      const ctx = requireTenant();
      return loadCredForContext(ctx);
    },
    recoveryCredentialHook: async (accountHash) => {
      const ctx = requireTenant();
      return keyPool.getRecoveryCredential(ctx.workspaceId, accountHash);
    },
    catalogPartitionKey: () => {
      const ctx = tenantAls.getStore();
      if (!ctx) return undefined;
      const keyPart = ctx.cachedCred?.keyId ?? 'none';
      const verPart = ctx.cachedCred?.keyVersion ?? 0;
      return `${ctx.workspaceId}:${keyPart}:${verPart}`;
    },
    isModelAllowed: (model) => isModelPriced(model.id),
    billingHook: {
      reserve: async (input) => {
        const ctx = requireTenant();
        const cred = await loadCredForContext(ctx);
        if (!cred?.keyId) throw new Error('Workspace has no active MaaS sub-key');
        const opId = input.opId || deriveOpId({ jobId: input.jobId, nodeId: input.nodeId, batchIdx: input.batchIdx, callIdx: input.callIdx });
        const explicitJobId = input.jobId?.trim();
        const jobId = explicitJobId || `direct:${createHash('sha256').update(`${ctx.workspaceId}:${opId}`).digest('hex').slice(0, 32)}`;
        const resolution = resolveCloudBillingResolution(input.modelId, input.resolution, input.aspectRatio);
        const quote = quoteOperation({
          modelId: input.modelId, modality: input.modality, resolution, durationSec: input.durationSec, quantity: input.quantity,
          maxInputTokens: input.maxInputTokens, maxOutputTokens: input.maxOutputTokens, charCount: input.charCount, upstreamPreflightCny: input.upstreamPreflightCny,
        });
        const digest = input.requestDigest || createHash('sha256').update(`${ctx.workspaceId}:${opId}:${input.modelId}`).digest('hex');
        const upstreamIdempotencyKey = `otv:${createHash('sha256').update(`${ctx.workspaceId}:${opId}`).digest('hex').slice(0, 32)}`;
        const reserved = await ledger.reserve({
          workspaceId: ctx.workspaceId, opId, jobId, nodeId: input.nodeId, batchIdx: input.batchIdx, callIdx: input.callIdx,
          keyId: input.keyId ?? cred.keyId, requestDigest: digest, upstreamIdempotencyKey, quote,
          ensureDirectJob: explicitJobId ? undefined : { userId: ctx.userId, projectId: input.projectId },
        });
        return { opId, upstreamIdempotencyKey, estimateMicro: reserved.estimateMicro, created: reserved.created, state: reserved.state };
      },
      settle: async (input) => {
        const ctx = requireTenant();
        let actualMicro: bigint;
        if (input.actualMicro !== undefined) {
          actualMicro = BigInt(input.actualMicro);
        } else {
          const row = await pool.query<{ estimate_micro: string; quote_json: { modelId?: string; modality?: string } }>(
            'SELECT estimate_micro::text, quote_json FROM charge_operations WHERE workspace_id = $1 AND op_id = $2 LIMIT 1',
            [ctx.workspaceId, input.opId],
          );
          if (!row.rows[0]) throw new Error(`Charge operation not found: ${input.opId}`);
          const usageMicro = row.rows[0].quote_json?.modelId && row.rows[0].quote_json?.modality
            ? computeTextActualMicroFromUsage(row.rows[0].quote_json.modelId, row.rows[0].quote_json.modality as 'text', input.metadata)
            : undefined;
          actualMicro = usageMicro ?? BigInt(row.rows[0].estimate_micro);
        }
        await ledger.settle({ workspaceId: ctx.workspaceId, opId: input.opId, taskId: input.taskId, actualMicro, metadata: input.metadata });
        await pool.query(
          `UPDATE cloud_jobs j SET status = 'completed', finished_at = COALESCE(j.finished_at, now())
           FROM charge_operations c
           WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct'`,
          [ctx.workspaceId, input.opId],
        );
      },
      release: async (input) => {
        const ctx = requireTenant();
        await ledger.release({ workspaceId: ctx.workspaceId, opId: input.opId, reason: input.reason });
        await pool.query(
          `UPDATE cloud_jobs j SET status = 'error', finished_at = COALESCE(j.finished_at, now())
           FROM charge_operations c
           WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct'`,
          [ctx.workspaceId, input.opId],
        );
      },
      markPendingOrUnknown: async (input) => {
        const ctx = requireTenant();
        await ledger.markPendingOrUnknown(ctx.workspaceId, input.opId, input.state, input.taskId);
        await pool.query(
          `UPDATE cloud_jobs j SET status = 'waiting'
           FROM charge_operations c
           WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct' AND j.status = 'running'`,
          [ctx.workspaceId, input.opId],
        );
      },
    },
  };

  const cloudOptions: CloudServerOptions = {
    runtimeSnapshot: {
      featureFlags: {
        pricingPageEnabled: false,
        communityContentReady: false,
        hostedSkillsCatalogEnabled: true,
        maasOnly: true,
      },
      killSwitches: {
        openSkydive: false,
        localAgentsAutoDetect: false,
        localH3Install: false,
        autoUpdateDownload: false,
      },
      notices: [],
    },
    extraConnectSrc: redirectReadsEnabled && config.s3 ? [config.s3.publicOrigin] : [],
    cloudModeMarker: true,
    lockNativeAgentOnly: true,
    projectHooks,
    providerHooks,
    scheduler,
    uploadLimiter: new BoundedUploadLimiter(),
    healthDetails: () => ({}),
  };

  const coreHandle = await createCoreServer({
    projectsDir: config.projectsDir,
    configPath: config.configPath,
    trustedOrigins: config.trustedOrigins,
    webDistDir: deps.webDistDir,
    enableWatcher: false,
    writeRuntimeState: false,
    canAccessProject: (req, projectId) => {
      const ctx = reqContextMap.get(req);
      return Boolean(ctx && registry.canAccessProjectSync(ctx.workspaceId, projectId));
    },
    getUserDataScope: (req) => {
      const ctx = reqContextMap.get(req);
      return ctx ? { workspaceId: ctx.workspaceId, accountId: ctx.userId } : undefined;
    },
    cloud: cloudOptions,
  });

  const activeSseBySession = new Map<string, Set<AbortController>>();
  const activeSseByUser = new Map<string, Set<AbortController>>();
  const loginLimiter = new SlidingWindowLimiter();
  const signupLimiter = new SlidingWindowLimiter();
  const otpLimiter = new SlidingWindowLimiter();
  const shutdownAbort = new AbortController();
  let draining = false;

  const abortSessionStreams = (sessionId: string) => {
    const list = activeSseBySession.get(sessionId);
    if (!list) return;
    for (const ctrl of Array.from(list)) ctrl.abort();
  };
  const abortUserStreams = (userId: string) => {
    const list = activeSseByUser.get(userId);
    if (!list) return;
    for (const ctrl of Array.from(list)) ctrl.abort();
  };

  let listenerClient: pg.Client | undefined;
  let listenerStopped = false;
  let listenerReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const connectListener = async () => {
    if (listenerStopped || deps.enableListener === false) return;
    const client = new pg.Client({ connectionString: config.databaseUrl });
    listenerClient = client;
    client.on('notification', (msg) => {
      if (msg.channel === 'cloud_session_revoked' && msg.payload) {
        try {
          const parsed = JSON.parse(msg.payload) as { userId?: string; sessionIds?: string[] };
          if (Array.isArray(parsed.sessionIds) && parsed.sessionIds.length > 0) {
            for (const sid of parsed.sessionIds) abortSessionStreams(sid);
          } else if (typeof parsed.userId === 'string') {
            abortUserStreams(parsed.userId);
          }
        } catch {
          // fail-open: ignore malformed notification payload.
          logger.warn({ event: 'PG_NOTIFY_MALFORMED', errorCategory: 'invalid_payload' });
        }
      } else if (msg.channel === 'cloud_job_freed' && msg.payload) {
        deps.onJobFreed?.(msg.payload);
      }
    });
    let ended = false;
    const scheduleReconnect = () => {
      if (ended || listenerStopped) return;
      ended = true;
      if (listenerClient === client) listenerClient = undefined;
      if (listenerReconnectTimer) return;
      listenerReconnectTimer = setTimeout(() => {
        listenerReconnectTimer = undefined;
        void connectListener();
      }, 2_000);
      listenerReconnectTimer.unref();
    };
    client.on('error', () => {
      if (ended) return;
      logger.warn({ event: 'PG_LISTENER_ERROR', errorCategory: 'pg_listener_error' });
      scheduleReconnect();
      // fail-open: listener client is replaced by scheduled reconnect.
      void client.end().catch(() => undefined);
    });
    client.on('end', scheduleReconnect);
    try {
      await client.connect();
      await client.query('LISTEN cloud_session_revoked');
      await client.query('LISTEN cloud_job_freed');
    } catch {
      logger.warn({ event: 'PG_LISTENER_CONNECT_FAILED', errorCategory: 'pg_listener_connect_failed' });
      scheduleReconnect();
      // fail-open: listener client is replaced by scheduled reconnect.
      await client.end().catch(() => undefined);
    }
  };
  await connectListener();
  const orphanRecovery = await startOrphanRecoveryLoop({
    scheduler, logger, isDraining: () => draining, intervalMs: deps.orphanRecoveryIntervalMs,
  });
  const deletionReaper = await startProjectDeletionReaper(registry, {
    logger, isDraining: () => draining, intervalMs: deps.projectDeletionReapIntervalMs,
  });

  const outerApp = new Hono();
  const outerServer = createHttpServer(getRequestListener(outerApp.fetch));
  const outerHttp = httpShutdown(outerServer, { maxDrainMs: 50_000, readGraceMs: 5_000 });
  outerApp.use('*', outerHttp.guard);

  const authDeps = {
    publicOrigin: config.publicOrigin,
    trustedOrigins,
    authService,
    loginLimiter,
    signupLimiter,
    otpLimiter,
    onSessionRevoked: abortSessionStreams,
    getClientIp: (c: Context) => extractClientIp(c.req.raw, peerSocket(c)?.remoteAddress, config.trustedProxyIps),
  };

  outerApp.use('*', async (c, next) => {
    const reqId = randomUUID();
    const startedAt = Date.now();
    await next();
    const ctx = reqContextMap.get(c.req.raw);
    logger.info({
      event: 'HTTP_REQUEST',
      reqId,
      wsId: ctx?.workspaceId,
      userId: ctx?.userId,
      status: c.res.status,
      latencyMs: Date.now() - startedAt,
    });
  });

  const handleAuthorizedCore = async (c: Context, session: CloudAuthSession, pathname: string): Promise<Response> => {
    if (STATE_CHANGING.has(c.req.method.toUpperCase())) {
      if (!isTrustedRequestOrigin(c.req.raw, trustedOrigins)) {
        return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, { 'Cache-Control': 'no-store' });
      }
      if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
        return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
      }
    }
    if (!isRoleAllowedForRoute(session.role, c.req.method, pathname)) {
      return c.json({ error: 'Insufficient workspace role for this operation', code: 'role_forbidden' }, 403, { 'Cache-Control': 'no-store' });
    }
    if (
      c.req.method === 'POST' &&
      pathname === `${API}/projects` &&
      c.req.raw.headers.get('content-type')?.toLowerCase().includes('application/json')
    ) {
      const checked = await readBoundedProjectCreateJson(c.req.raw);
      if (checked.tooLarge) {
        return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, { 'Cache-Control': 'no-store' });
      }
      if (rejectsProjectRootDir(checked.body)) {
        return c.json({ error: 'rootDir is forbidden in cloud mode', code: 'root_dir_forbidden' }, 403, { 'Cache-Control': 'no-store' });
      }
    }
    const ctx: CloudTenantContext = {
      session,
      workspaceId: session.workspaceId,
      userId: session.userId,
    };
    if (needsProjectOwnershipSync(pathname)) {
      await registry.refreshOwnedProjects(ctx.workspaceId);
    }
    if (needsCredentialPrefetch(pathname)) {
      await loadCredForContext(ctx);
    }
    let reqToForward = c.req.raw;
    let releaseSse: (() => void) | undefined;
    if (isSsePath(pathname) && c.req.method === 'GET') {
      const sseCtrl = new AbortController();
      releaseSse = trackAbortController(activeSseBySession, activeSseByUser, session.sessionId, session.userId, sseCtrl);
      const signal = AbortSignal.any([c.req.raw.signal, sseCtrl.signal, shutdownAbort.signal]);
      reqToForward = new Request(c.req.raw, { signal });
    }
    reqContextMap.set(reqToForward, ctx);
    reqContextMap.set(c.req.raw, ctx);
    try {
      const res = await tenantAls.run(ctx, () => coreHandle.app.fetch(reqToForward, c.env));
      if (releaseSse && res.body && res.headers.get('content-type')?.includes('text/event-stream')) {
        return wrapCloudSseResponse(res, releaseSse);
      }
      releaseSse?.();
      return redactCloudProjectResponse(res, pathname);
    } catch (error) {
      releaseSse?.();
      throw error;
    }
  };

  outerApp.all('*', async (c) => {
    const url = new URL(c.req.raw.url);
    const normalized = normalizeGatewayPathname(url.pathname);
    if (!normalized || normalized.encodedControl) {
      return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, { 'Cache-Control': 'no-store' });
    }
    const pathname = normalized.path;
    if (pathname === '/auth' || pathname.startsWith('/auth/')) {
      return handleAuthRoute(c, authDeps);
    }
    if (isApiOrControlPath(pathname)) {
      const decision = evaluateCloudRoute(c.req.method, pathname, url.searchParams, config.capabilities);
      if (decision.action === 'deny') {
        return c.json({ error: decision.message, code: decision.code }, decision.status, { 'Cache-Control': 'no-store' });
      }
      const rawToken = readSessionTokenFromCookie(c.req.raw.headers.get('cookie'), config.publicOrigin);
      if (decision.handler === 'health') {
        const health = await handleCloudHealthRequest({
          pool, logger, draining, hasCookieToken: Boolean(rawToken),
          resolveAuthenticated: async () => Boolean(await authService.getSessionByToken(rawToken)),
          fetchUpstream: () => Promise.resolve(coreHandle.app.fetch(c.req.raw, c.env)),
        });
        return c.json(health.body, health.status, { 'Cache-Control': 'no-store' });
      }
      const session = await authService.getSessionByToken(rawToken);
      if (decision.handler === 'metrics') {
        if (!config.adminToken?.trim()) return c.json({ error: 'Metrics disabled', code: 'metrics_disabled' }, 403, { 'Cache-Control': 'no-store' });
        if (!verifyBearerAdminToken(c.req.raw.headers.get('authorization'), config.adminToken)) return c.json({ error: 'Unauthorized', code: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
        let activeSse = 0; for (const s of activeSseBySession.values()) activeSse += s.size;
        return new Response(await renderCloudMetrics(pool, { draining, activeSseConnections: activeSse }), { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (!session) {
        return c.json({ error: 'Authentication required', code: 'cloud_auth_required' }, 401, { 'Cache-Control': 'no-store' });
      }
      if (decision.handler === 'cloud-session') {
        if (pathname.startsWith(`${API}/cloud/workspaces`)) {
          if (c.req.method.toUpperCase() !== 'GET') {
            if (!isTrustedRequestOrigin(c.req.raw, trustedOrigins)) return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, { 'Cache-Control': 'no-store' });
            if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, { 'Cache-Control': 'no-store' });
          }
          return handleCloudWorkspaceRoute(c, pool, session, pathname, API, abortSessionStreams);
        }
        if (pathname === `${API}/cloud/ledger`) {
          const [quota, storageRes, ledgerRes] = await Promise.all([
            ledger.getQuotaSnapshot(session.workspaceId),
            pool.query<{ used_bytes: string; storage_limit_bytes: string }>(
              `SELECT
                 (SELECT COALESCE(sum(storage_bytes), 0)::text FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL) AS used_bytes,
                 w.storage_limit_bytes::text
               FROM workspaces w WHERE w.id = $1 LIMIT 1`,
              [session.workspaceId],
            ),
            pool.query<{ id: string; entry_type: string; delta_balance: string; delta_reserved: string; balance_after: string; modality: string | null; model_id: string | null; created_at: Date }>(
              `SELECT id::text, entry_type, delta_balance::text, delta_reserved::text, balance_after::text, modality, model_id, created_at
               FROM quota_ledger WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50`,
              [session.workspaceId],
            ),
          ]);
          return c.json({
            quota: {
              balanceMicro: quota.balanceMicro, reservedMicro: quota.reservedMicro,
              dailyLimitMicro: quota.dailyLimitMicro, todayChargedMicro: quota.todayChargedMicro,
              dailyRemainingMicro: quota.dailyRemainingMicro, currency: quota.currency,
            },
            storage: {
              usedBytes: storageRes.rows[0]?.used_bytes ?? '0',
              limitBytes: storageRes.rows[0]?.storage_limit_bytes ?? '0',
            },
            entries: ledgerRes.rows.map((r) => ({
              id: r.id, entryType: r.entry_type, deltaBalanceMicro: r.delta_balance,
              deltaReservedMicro: r.delta_reserved, balanceAfterMicro: r.balance_after,
              modality: r.modality, modelId: r.model_id, createdAt: r.created_at.toISOString(),
            })),
          }, 200, { 'Cache-Control': 'no-store' });
        }
        const quota = await ledger.getQuotaSnapshot(session.workspaceId);
        return c.json({
          cloudMode: true,
          ...(config.supportUrl ? { supportUrl: config.supportUrl } : {}),
          user: {
            id: session.userId,
            email: session.email,
            displayName: session.displayName,
            role: session.role,
          },
          workspace: {
            id: session.workspaceId,
            name: session.workspaceName,
            kind: session.workspaceKind,
          },
          csrfToken: session.csrfToken,
          capabilities: config.capabilities,
          quota: {
            balanceMicro: quota.balanceMicro,
            reservedMicro: quota.reservedMicro,
            dailyRemainingMicro: quota.dailyRemainingMicro,
            currency: quota.currency,
          },
        }, 200, { 'Cache-Control': 'no-store' });
      }
      return handleAuthorizedCore(c, session, pathname);
    }

    if (isHtmlNavigation(c.req.raw, pathname)) {
      const rawToken = readSessionTokenFromCookie(c.req.raw.headers.get('cookie'), config.publicOrigin);
      const session = await authService.getSessionByToken(rawToken);
      if (!session) {
        const next = safeNextPath(`${pathname}${url.search}`, config.publicOrigin);
        return new Response(null, {
          status: 302,
          headers: { Location: `/auth/login?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store' },
        });
      }
      return handleAuthorizedCore(c, session, pathname);
    }
    return coreHandle.app.fetch(c.req.raw, c.env);
  });

  let actualPort = config.listenPort;
  let currentUrl = `http://${config.listenHost}:${config.listenPort}`;
  let closePromise: Promise<void> | undefined;

  const listen = async (portOverride?: number, hostOverride?: string) => {
    outerHttp.reset();
    const port = portOverride ?? config.listenPort;
    const host = hostOverride ?? config.listenHost;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        outerServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        outerServer.off('error', onError);
        const addr = outerServer.address() as AddressInfo | null;
        if (addr && typeof addr.port === 'number') actualPort = addr.port;
        currentUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
        resolve();
      };
      outerServer.once('error', onError);
      outerServer.once('listening', onListening);
      outerServer.listen(port, host);
    });
    return { port: actualPort, url: currentUrl };
  };

  const close = () => (closePromise ??= (async () => {
    draining = true;
    const stopLoops = Promise.all([orphanRecovery.stop(), deletionReaper.stop()]);
    shutdownAbort.abort();
    for (const set of activeSseBySession.values()) {
      for (const ctrl of Array.from(set)) ctrl.abort();
    }
    listenerStopped = true;
    if (listenerReconnectTimer) {
      clearTimeout(listenerReconnectTimer);
      listenerReconnectTimer = undefined;
    }
    if (listenerClient) {
      // fail-open: best-effort shutdown of PG listener socket during gateway close.
      await listenerClient.end().catch(() => undefined);
      listenerClient = undefined;
    }
    await stopLoops;
    await outerHttp.close();
    scheduler.close();
    await coreHandle.close();
    if (ownsPool) await pool.end();
  })());

  return {
    app: outerApp,
    server: outerServer,
    host: config.listenHost,
    get port() { return actualPort; },
    get url() { return currentUrl; },
    pool,
    scheduler,
    coreHandle,
    getRedirectReadsEnabled: () => redirectReadsEnabled,
    listen,
    close,
  };
}

const entryArg = process.argv[1];
if (entryArg && path.resolve(entryArg) === path.resolve(__filename)) {
  const logger = createCloudLogger();
  let closing = false;
  (async () => {
    const config = loadCloudConfig(process.env, { requireS3: true, requireSmtp: true });
    const gateway = await createCloudGateway(config, { logger });
    const { url } = await gateway.listen();
    logger.info({ event: 'CLOUD_GATEWAY_STARTED', status: 'ready' });
    process.stdout.write(`OpenTV cloud gateway listening on ${url}\n`);
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      logger.info({ event: 'CLOUD_GATEWAY_STOPPING', status: 'draining' });
      try {
        await gateway.close();
        process.exit(0);
      } catch {
        logger.error({ event: 'CLOUD_GATEWAY_STOP_FAILED', errorCategory: 'shutdown_error' });
        process.exit(1);
      }
    };
    process.once('SIGTERM', () => void shutdown());
    process.once('SIGINT', () => void shutdown());
  })().catch((error) => {
    const category = error instanceof Error ? error.name : 'startup_failed';
    logger.error({ event: 'CLOUD_GATEWAY_STARTUP_FAILED', errorCategory: category });
    process.exit(1);
  });
}
