import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import type { PgPool } from './db.ts';

const API = standaloneApiPrefix;

export const requestIdStorage = new AsyncLocalStorage<string>();

export function getCurrentRequestId(): string | undefined {
  return requestIdStorage.getStore();
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function sanitizeIncomingRequestId(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && REQUEST_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function verifyBearerAdminToken(authHeader: string | null | undefined, expected: string | undefined): boolean {
  const token = expected?.trim();
  if (!token || !authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  // Hash both sides to fixed 32 bytes so timingSafeEqual never leaks token length.
  const provided = createHash('sha256').update(match[1].trim(), 'utf8').digest();
  const wanted = createHash('sha256').update(token, 'utf8').digest();
  return timingSafeEqual(provided, wanted);
}

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '');
}

const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;
const MAX_ROUTE_KEYS = 128;
const DEFAULT_DB_CACHE_TTL_MS = 30_000;

interface DurationHist {
  buckets: number[];
  sumMs: number;
  count: number;
}

const httpCounts = new Map<string, number>();
const httpDurations = new Map<string, DurationHist>();
const knownRoutes = new Set<string>();

let elHistogram: IntervalHistogram | undefined;

export function startEventLoopMonitor(): void {
  if (elHistogram) return;
  elHistogram = monitorEventLoopDelay({ resolution: 20 });
  elHistogram.enable();
}

export function stopEventLoopMonitor(): void {
  if (!elHistogram) return;
  elHistogram.disable();
  elHistogram = undefined;
}

function statusClass(status: number): string {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

export function normalizeMetricRoute(pathname: string): string {
  if (pathname === '/auth' || pathname.startsWith('/auth/')) {
    const allowedAuth = new Set(['/auth', '/auth/login', '/auth/signup', '/auth/reset', '/auth/otp', '/auth/reset/otp', '/auth/logout']);
    return allowedAuth.has(pathname) ? pathname : '/auth/:other';
  }
  if (!pathname.startsWith(`${API}/`)) {
    if (pathname === '/' || pathname.startsWith('/projects/')) return '/:page';
    return '/:static';
  }
  const normalized = pathname
    .replace(new RegExp(`^(${API}/projects/)[^/]+`), '$1:id')
    .replace(new RegExp(`^(${API}/projects/:id/canvases/)[^/]+`), '$1:canvasId')
    .replace(new RegExp(`^(${API}/projects/:id/agent/sessions/)[^/]+`), '$1:sessionId')
    .replace(new RegExp(`^(${API}/jobs/)[^/]+`), '$1:id')
    .replace(new RegExp(`^(${API}/templates/)[^/]+`), '$1:id')
    .replace(new RegExp(`^(${API}/models/)[^/]+`), '$1:id')
    .replace(new RegExp(`^(${API}/cloud/workspaces/)(?!switch$|join$)[^/]+`), '$1:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid');
  if (knownRoutes.has(normalized)) return normalized;
  if (knownRoutes.size >= MAX_ROUTE_KEYS) return `${API}/:other`;
  knownRoutes.add(normalized);
  return normalized;
}

export function recordHttpRequest(routePattern: string, method: string, status: number, durationMs: number): void {
  const safeMethod = method.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'OTHER';
  const safeRoute = routePattern || '/:other';
  const cls = statusClass(status);
  const countKey = `${safeMethod}|${safeRoute}|${cls}`;
  httpCounts.set(countKey, (httpCounts.get(countKey) ?? 0) + 1);

  const durKey = `${safeMethod}|${safeRoute}`;
  let hist = httpDurations.get(durKey);
  if (!hist) {
    hist = { buckets: DURATION_BUCKETS_MS.map(() => 0), sumMs: 0, count: 0 };
    httpDurations.set(durKey, hist);
  }
  const clamped = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  hist.sumMs += clamped;
  hist.count += 1;
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    if (clamped <= DURATION_BUCKETS_MS[i]) hist.buckets[i] += 1;
  }
}

interface DbMetricsSummary {
  jobs: Array<{ status: string; count: number }>;
  keys: Array<{ status: string; count: number }>;
  ops: Array<{ state: string; count: number }>;
  activeWorkspaces: number;
}

const dbSummaryCache = new WeakMap<PgPool, { expiresAt: number; data: DbMetricsSummary }>();

export function resetCloudMetricsForTest(pool?: PgPool): void {
  httpCounts.clear();
  httpDurations.clear();
  knownRoutes.clear();
  if (pool) dbSummaryCache.delete(pool);
  elHistogram?.reset();
}

async function loadDbSummary(pool: PgPool, cacheTtlMs: number, forceRefresh: boolean): Promise<DbMetricsSummary> {
  const now = Date.now();
  const cached = dbSummaryCache.get(pool);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.data;
  }
  // Use partial indexes (idx_cloud_jobs_active_status, idx_charge_ops_open_state) to avoid full-table scans.
  const [jobsRes, keysRes, opsRes, wsRes] = await Promise.all([
    pool.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count FROM cloud_jobs
       WHERE status IN ('queued', 'running', 'waiting') GROUP BY status`,
    ),
    pool.query<{ status: string; count: string }>('SELECT status, count(*)::text AS count FROM maas_sub_keys GROUP BY status'),
    pool.query<{ state: string; count: string }>(
      `SELECT state, count(*)::text AS count FROM charge_operations
       WHERE state IN ('reserved', 'dispatching', 'pending', 'unknown') GROUP BY state`,
    ),
    pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM workspaces WHERE status = 'active'`),
  ]);
  const data: DbMetricsSummary = {
    jobs: jobsRes.rows.map((r) => ({ status: r.status, count: Number(r.count) })),
    keys: keysRes.rows.map((r) => ({ status: r.status, count: Number(r.count) })),
    ops: opsRes.rows.map((r) => ({ state: r.state, count: Number(r.count) })),
    activeWorkspaces: Number(wsRes.rows[0]?.count ?? '0'),
  };
  dbSummaryCache.set(pool, { expiresAt: now + Math.max(0, cacheTtlMs), data });
  return data;
}

export async function renderCloudMetrics(
  pool: PgPool,
  state: { draining: boolean; activeSseConnections: number },
  options: { cacheTtlMs?: number; forceRefresh?: boolean } = {},
): Promise<string> {
  startEventLoopMonitor();
  const summary = await loadDbSummary(pool, options.cacheTtlMs ?? DEFAULT_DB_CACHE_TTL_MS, Boolean(options.forceRefresh));
  const rssBytes = process.memoryUsage().rss;
  const lagMeanMs = elHistogram && elHistogram.count > 0 ? elHistogram.mean / 1e6 : 0;
  const lagP99Ms = elHistogram && elHistogram.count > 0 ? elHistogram.percentile(99) / 1e6 : 0;
  const poolMetrics = pool as unknown as { totalCount?: number; idleCount?: number; waitingCount?: number };

  const lines: string[] = [
    '# HELP opentv_cloud_draining Whether the gateway is draining for shutdown.',
    '# TYPE opentv_cloud_draining gauge',
    `opentv_cloud_draining ${state.draining ? 1 : 0}`,
    '# HELP opentv_cloud_sse_active Active authenticated SSE streams.',
    '# TYPE opentv_cloud_sse_active gauge',
    `opentv_cloud_sse_active ${state.activeSseConnections}`,
    '# HELP opentv_cloud_process_rss_bytes Resident set size of the cloud gateway process.',
    '# TYPE opentv_cloud_process_rss_bytes gauge',
    `opentv_cloud_process_rss_bytes ${rssBytes}`,
    '# HELP opentv_cloud_event_loop_lag_ms Event loop delay summary in milliseconds.',
    '# TYPE opentv_cloud_event_loop_lag_ms gauge',
    `opentv_cloud_event_loop_lag_ms{stat="mean"} ${lagMeanMs.toFixed(3)}`,
    `opentv_cloud_event_loop_lag_ms{stat="p99"} ${lagP99Ms.toFixed(3)}`,
    '# HELP opentv_cloud_pg_pool_connections PostgreSQL connection pool state.',
    '# TYPE opentv_cloud_pg_pool_connections gauge',
    `opentv_cloud_pg_pool_connections{state="total"} ${poolMetrics.totalCount ?? 0}`,
    `opentv_cloud_pg_pool_connections{state="idle"} ${poolMetrics.idleCount ?? 0}`,
    `opentv_cloud_pg_pool_connections{state="waiting"} ${poolMetrics.waitingCount ?? 0}`,
    '# HELP opentv_cloud_workspaces_active Active tenant workspaces.',
    '# TYPE opentv_cloud_workspaces_active gauge',
    `opentv_cloud_workspaces_active ${summary.activeWorkspaces}`,
    '# HELP opentv_cloud_jobs_by_status Active cloud jobs grouped by status.',
    '# TYPE opentv_cloud_jobs_by_status gauge',
    ...summary.jobs.map((r) => `opentv_cloud_jobs_by_status{status="${escapeLabel(r.status)}"} ${r.count}`),
    '# HELP opentv_cloud_subkeys_by_status MaaS sub-keys grouped by status.',
    '# TYPE opentv_cloud_subkeys_by_status gauge',
    ...summary.keys.map((r) => `opentv_cloud_subkeys_by_status{status="${escapeLabel(r.status)}"} ${r.count}`),
    '# HELP opentv_cloud_charge_ops_by_state Open billing charge operations grouped by state.',
    '# TYPE opentv_cloud_charge_ops_by_state gauge',
    ...summary.ops.map((r) => `opentv_cloud_charge_ops_by_state{state="${escapeLabel(r.state)}"} ${r.count}`),
    '# HELP opentv_cloud_http_requests_total Total HTTP requests handled by the gateway.',
    '# TYPE opentv_cloud_http_requests_total counter',
  ];

  for (const [key, count] of httpCounts) {
    const [method, route, cls] = key.split('|');
    lines.push(`opentv_cloud_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${escapeLabel(cls)}"} ${count}`);
  }

  lines.push(
    '# HELP opentv_cloud_http_request_duration_ms HTTP request latency histogram in milliseconds.',
    '# TYPE opentv_cloud_http_request_duration_ms histogram',
  );
  for (const [key, hist] of httpDurations) {
    const [method, route] = key.split('|');
    const baseLabels = `method="${escapeLabel(method)}",route="${escapeLabel(route)}"`;
    for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
      lines.push(`opentv_cloud_http_request_duration_ms_bucket{${baseLabels},le="${DURATION_BUCKETS_MS[i]}"} ${hist.buckets[i]}`);
    }
    lines.push(`opentv_cloud_http_request_duration_ms_bucket{${baseLabels},le="+Inf"} ${hist.count}`);
    lines.push(`opentv_cloud_http_request_duration_ms_sum{${baseLabels}} ${hist.sumMs.toFixed(3)}`);
    lines.push(`opentv_cloud_http_request_duration_ms_count{${baseLabels}} ${hist.count}`);
  }

  return `${lines.join('\n')}\n`;
}
