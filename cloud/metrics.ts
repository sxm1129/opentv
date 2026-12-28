import { createHash, timingSafeEqual } from 'node:crypto';
import type { PgPool } from './db.ts';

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

export async function renderCloudMetrics(
  pool: PgPool,
  state: { draining: boolean; activeSseConnections: number },
): Promise<string> {
  const [jobsRes, keysRes, opsRes, wsRes] = await Promise.all([
    pool.query<{ status: string; count: string }>('SELECT status, count(*)::text AS count FROM cloud_jobs GROUP BY status'),
    pool.query<{ status: string; count: string }>('SELECT status, count(*)::text AS count FROM maas_sub_keys GROUP BY status'),
    pool.query<{ state: string; count: string }>('SELECT state, count(*)::text AS count FROM charge_operations GROUP BY state'),
    pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM workspaces WHERE status = 'active'`),
  ]);
  const lines: string[] = [
    '# HELP opentv_cloud_draining Whether the gateway is draining for shutdown.',
    '# TYPE opentv_cloud_draining gauge',
    `opentv_cloud_draining ${state.draining ? 1 : 0}`,
    '# HELP opentv_cloud_sse_active Active authenticated SSE streams.',
    '# TYPE opentv_cloud_sse_active gauge',
    `opentv_cloud_sse_active ${state.activeSseConnections}`,
    '# HELP opentv_cloud_workspaces_active Active tenant workspaces.',
    '# TYPE opentv_cloud_workspaces_active gauge',
    `opentv_cloud_workspaces_active ${Number(wsRes.rows[0]?.count ?? '0')}`,
    '# HELP opentv_cloud_jobs_by_status Cloud jobs grouped by status.',
    '# TYPE opentv_cloud_jobs_by_status gauge',
    ...jobsRes.rows.map((r) => `opentv_cloud_jobs_by_status{status="${escapeLabel(r.status)}"} ${Number(r.count)}`),
    '# HELP opentv_cloud_subkeys_by_status MaaS sub-keys grouped by status.',
    '# TYPE opentv_cloud_subkeys_by_status gauge',
    ...keysRes.rows.map((r) => `opentv_cloud_subkeys_by_status{status="${escapeLabel(r.status)}"} ${Number(r.count)}`),
    '# HELP opentv_cloud_charge_ops_by_state Billing charge operations grouped by state.',
    '# TYPE opentv_cloud_charge_ops_by_state gauge',
    ...opsRes.rows.map((r) => `opentv_cloud_charge_ops_by_state{state="${escapeLabel(r.state)}"} ${Number(r.count)}`),
  ];
  return `${lines.join('\n')}\n`;
}
