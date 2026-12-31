import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { CloudAuthService, hashInviteCode, normalizeEmail } from './auth/service.ts';
import { decimalCnyToMicroCeil } from './billing/quote.ts';
import { QuotaLedger } from './billing/ledger.ts';
import { type CloudEnv, loadCloudConfig, parseMasterKeyRing } from './config.ts';
import { createPgPool, migrateDatabase, withTransaction, type Queryable } from './db.ts';
import { PooledSubKeyProvisioner } from './keys/pool.ts';
import { getCurrentRequestId } from './metrics.ts';
import { PgJobScheduler } from './queue/pg-job-scheduler.ts';
import { S3Client } from './storage/s3-client.ts';

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function requireFlag(args: readonly string[], name: string): string {
  const value = readFlag(args, name)?.trim();
  if (!value) throw new Error(`Missing required flag: ${name}`);
  return value;
}

function parseSignedDecimalCnyToMicro(raw: string): bigint {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Invalid CNY delta');
  const negative = trimmed.startsWith('-');
  const unsigned = negative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  // Use ceil on magnitude so negative adjustments subtract at least the specified amount.
  const mag = decimalCnyToMicroCeil(unsigned);
  if (mag === 0n) throw new Error('--delta-cny must be non-zero');
  return negative ? -mag : mag;
}

function parsePositiveIntFlag(raw: string, flag: string): number {
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function parseNonNegBigIntFlag(raw: string, flag: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`${flag} must be a non-negative integer`);
  return BigInt(trimmed);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const NOTIFY_SESSION_BATCH_SIZE = 200;

async function writeAuditLog(
  db: Queryable,
  entry: {
    operatorId: string;
    action: string;
    targetType: string;
    targetId?: string | null;
    payload?: Record<string, unknown>;
    requestId: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO admin_audit_logs (operator_id, action, target_type, target_id, payload_json, request_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      entry.operatorId,
      entry.action,
      entry.targetType,
      entry.targetId ?? null,
      JSON.stringify(entry.payload ?? {}),
      entry.requestId,
    ],
  );
}

export interface CliResult {
  exitCode: number;
  output: string;
}

export async function runAdminCli(
  args: readonly string[],
  env: CloudEnv,
  stdinText?: string,
): Promise<CliResult> {
  const group = args[0];
  const action = args[1];
  const operatorId = env.OPENTV_ADMIN_OPERATOR?.trim() || 'cli';
  const requestId = getCurrentRequestId() ?? randomUUID();
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const pool = createPgPool(databaseUrl, 4);
  try {
    if (group === 'migrate') {
      const res = await migrateDatabase(pool);
      return { exitCode: 0, output: JSON.stringify(res) };
    }

    if (group === 'smoke-s3-cors') {
      const cfg = loadCloudConfig(env, { requireS3: true });
      const s3 = new S3Client({
        endpoint: cfg.s3!.endpoint,
        region: cfg.s3!.region,
        bucket: cfg.s3!.bucket,
        accessKeyId: cfg.s3!.accessKeyId,
        secretAccessKey: cfg.s3!.secretAccessKey,
        publicOrigin: cfg.s3!.publicOrigin,
        forcePathStyle: cfg.s3!.forcePathStyle ?? false,
        publicOriginIncludesBucket: cfg.s3!.publicOriginIncludesBucket ?? 'auto',
      });
      const probe = await s3.probeCorsRedirect(cfg.trustedOrigins);
      return { exitCode: probe.ok ? 0 : 1, output: JSON.stringify(probe) };
    }

    if (group === 'keys') {
      const ring = parseMasterKeyRing(env);
      const keys = new PooledSubKeyProvisioner(pool, ring);
      if (action === 'import') {
        if (!args.includes('--stdin')) {
          return { exitCode: 1, output: JSON.stringify({ error: 'keys import requires --stdin' }) };
        }
        const raw = stdinText ?? (await readStdin());
        const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const res = await keys.importKeys(lines);
        await writeAuditLog(pool, {
          operatorId, action: 'keys.import', targetType: 'maas_sub_key', targetId: 'batch',
          payload: { imported: res.imported, skippedDuplicates: res.skippedDuplicates }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify(res) };
      }
      if (action === 'stats') {
        return { exitCode: 0, output: JSON.stringify(await keys.stats()) };
      }
      if (action === 'rotate') {
        const wsId = requireFlag(args, '--workspace');
        const res = await keys.rotate(wsId);
        await writeAuditLog(pool, {
          operatorId, action: 'keys.rotate', targetType: 'workspace', targetId: wsId,
          payload: { oldKeyId: res.oldKeyId, newKeyId: res.newKey.id }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify(res) };
      }
      if (action === 'disable') {
        const keyId = requireFlag(args, '--key-id');
        const reason = readFlag(args, '--reason')?.trim();
        const disabled = await keys.disable(keyId, reason);
        if (!disabled) return { exitCode: 1, output: JSON.stringify({ error: 'Key not found' }) };
        await writeAuditLog(pool, {
          operatorId, action: 'keys.disable', targetType: 'maas_sub_key', targetId: keyId,
          payload: { reason: reason ?? null }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify({ keyId, status: 'disabled' }) };
      }
      if (action === 'reencrypt') {
        const reencrypted = await keys.reencryptAll(ring);
        await writeAuditLog(pool, {
          operatorId, action: 'keys.reencrypt', targetType: 'maas_sub_key', targetId: 'all',
          payload: { targetKeyVersion: ring.currentVersion, reencrypted }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify({ targetKeyVersion: ring.currentVersion, reencrypted }) };
      }
    }

    if (group === 'invites') {
      if (action === 'create') {
        const count = Number(readFlag(args, '--count') ?? '1');
        if (!Number.isInteger(count) || count <= 0 || count > 500) {
          throw new Error('--count must be an integer between 1 and 500');
        }
        const grantMicro = decimalCnyToMicroCeil(readFlag(args, '--grant-cny') ?? '50');
        const dailyMicro = decimalCnyToMicroCeil(readFlag(args, '--daily-cny') ?? '20');
        const note = readFlag(args, '--note') ?? null;
        const created = await withTransaction(pool, async (client) => {
          const codes: string[] = [];
          for (let i = 0; i < count; i += 1) {
            const code = `OTV-${randomBytes(6).toString('hex').toUpperCase()}`;
            await client.query(
              `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count, note)
               VALUES ($1, $2, $3, $4, 1, 0, $5)`,
              [hashInviteCode(code), code.slice(0, 8), grantMicro.toString(), dailyMicro.toString(), note],
            );
            codes.push(code);
          }
          await writeAuditLog(client, {
            operatorId, action: 'invites.create', targetType: 'invite_code', targetId: 'batch',
            payload: { count, grantMicro: grantMicro.toString(), dailyMicro: dailyMicro.toString(), note }, requestId,
          });
          return codes;
        });
        return { exitCode: 0, output: JSON.stringify({ created }) };
      }
      if (action === 'list') {
        const res = await pool.query(
          `SELECT LEFT(code_sha256, 12) AS code_id, code_hint, grant_micro::text, daily_limit_micro::text, max_uses, used_count, note, expires_at, revoked_at, created_at
           FROM invite_codes ORDER BY created_at DESC LIMIT 200`,
        );
        return { exitCode: 0, output: JSON.stringify(res.rows) };
      }
      if (action === 'revoke') {
        const shaPrefix = readFlag(args, '--sha256')?.trim();
        const hintPrefix = readFlag(args, '--hint')?.trim();
        if (!shaPrefix && !hintPrefix) throw new Error('Missing required flag: --hint or --sha256');
        const matches = shaPrefix
          ? await pool.query<{ code_sha256: string; code_hint: string }>(
              `SELECT code_sha256, code_hint FROM invite_codes WHERE starts_with(code_sha256, $1) AND revoked_at IS NULL`,
              [shaPrefix.toLowerCase()],
            )
          : await pool.query<{ code_sha256: string; code_hint: string }>(
              `SELECT code_sha256, code_hint FROM invite_codes WHERE starts_with(code_hint, $1) AND revoked_at IS NULL`,
              [hintPrefix!],
            );
        if (matches.rows.length === 0) return { exitCode: 1, output: JSON.stringify({ error: 'No matching active invite code' }) };
        if (matches.rows.length > 1) {
          return { exitCode: 1, output: JSON.stringify({ error: 'Ambiguous invite hint prefix', matches: matches.rows.length }) };
        }
        await withTransaction(pool, async (client) => {
          await client.query(
            'UPDATE invite_codes SET revoked_at = now() WHERE code_sha256 = $1 AND revoked_at IS NULL',
            [matches.rows[0].code_sha256],
          );
          await writeAuditLog(client, {
            operatorId, action: 'invites.revoke', targetType: 'invite_code', targetId: matches.rows[0].code_hint,
            payload: { codeId: matches.rows[0].code_sha256.slice(0, 12) }, requestId,
          });
        });
        return { exitCode: 0, output: JSON.stringify({ revoked: matches.rows[0].code_hint }) };
      }
    }

    if (group === 'quotas') {
      const ledger = new QuotaLedger(pool, env.OPENTV_BILLING_TZ?.trim() || 'Asia/Shanghai');
      if (action === 'grant') {
        const wsId = requireFlag(args, '--workspace');
        const amountMicro = decimalCnyToMicroCeil(requireFlag(args, '--amount-cny'));
        const opId = requireFlag(args, '--op-id');
        const reason = readFlag(args, '--reason') ?? 'admin_grant';
        const res = await ledger.grant({ workspaceId: wsId, amountMicro, idempotencyKey: `admin-grant:${wsId}:${opId}`, reason });
        await writeAuditLog(pool, {
          operatorId, action: 'quotas.grant', targetType: 'workspace_quota', targetId: wsId,
          payload: { opId, amountMicro: amountMicro.toString(), applied: res.applied, balanceAfterMicro: res.balanceAfterMicro, reason },
          requestId,
        });
        return { exitCode: 0, output: JSON.stringify(res) };
      }
      if (action === 'adjust') {
        const wsId = requireFlag(args, '--workspace');
        const deltaMicro = parseSignedDecimalCnyToMicro(requireFlag(args, '--delta-cny'));
        const opId = requireFlag(args, '--op-id');
        const reason = readFlag(args, '--reason') ?? 'admin_adjust';
        const res = await ledger.grant({
          workspaceId: wsId, amountMicro: deltaMicro,
          idempotencyKey: `admin-adjust:${wsId}:${opId}`, entryType: 'ADJUST', reason,
        });
        await writeAuditLog(pool, {
          operatorId, action: 'quotas.adjust', targetType: 'workspace_quota', targetId: wsId,
          payload: { opId, deltaMicro: deltaMicro.toString(), applied: res.applied, balanceAfterMicro: res.balanceAfterMicro, reason },
          requestId,
        });
        return { exitCode: 0, output: JSON.stringify(res) };
      }
      if (action === 'ledger') {
        const wsId = requireFlag(args, '--workspace');
        return { exitCode: 0, output: JSON.stringify(await ledger.listLedger(wsId)) };
      }
      if (action === 'audit') {
        const wsRes = await pool.query<{ workspace_id: string }>('SELECT workspace_id FROM workspace_quotas ORDER BY workspace_id ASC');
        const reports = [];
        for (const row of wsRes.rows) {
          reports.push(await ledger.auditInvariant(row.workspace_id));
        }
        const ok = reports.every((r) => r.ok);
        return { exitCode: ok ? 0 : 1, output: JSON.stringify({ ok, reports }) };
      }
    }

    if (group === 'workspaces') {
      if (action === 'freeze') {
        const wsId = requireFlag(args, '--workspace');
        const reason = readFlag(args, '--reason')?.trim() ?? null;
        const result = await withTransaction(pool, async (client) => {
          const upd = await client.query<{ id: string }>(
            `UPDATE workspaces SET status = 'frozen' WHERE id = $1 RETURNING id`,
            [wsId],
          );
          if (upd.rowCount !== 1) return undefined;
          const del = await client.query<{ id: string }>(
            `DELETE FROM sessions WHERE active_ws_id = $1 RETURNING id`,
            [wsId],
          );
          const sessionIds = del.rows.map((r) => r.id);
          for (let i = 0; i < sessionIds.length; i += NOTIFY_SESSION_BATCH_SIZE) {
            await client.query(
              'SELECT pg_notify($1, $2)',
              ['cloud_session_revoked', JSON.stringify({ workspaceId: wsId, sessionIds: sessionIds.slice(i, i + NOTIFY_SESSION_BATCH_SIZE) })],
            );
          }
          await writeAuditLog(client, {
            operatorId, action: 'workspaces.freeze', targetType: 'workspace', targetId: wsId,
            payload: { reason, revokedSessions: sessionIds.length }, requestId,
          });
          return { workspaceId: wsId, status: 'frozen', revokedSessions: sessionIds.length };
        });
        if (!result) return { exitCode: 1, output: JSON.stringify({ error: 'Workspace not found' }) };
        return { exitCode: 0, output: JSON.stringify(result) };
      }
      if (action === 'unfreeze') {
        const wsId = requireFlag(args, '--workspace');
        const reason = readFlag(args, '--reason')?.trim() ?? null;
        const result = await withTransaction(pool, async (client) => {
          const upd = await client.query<{ id: string }>(
            `UPDATE workspaces SET status = 'active' WHERE id = $1 RETURNING id`,
            [wsId],
          );
          if (upd.rowCount !== 1) return undefined;
          await writeAuditLog(client, {
            operatorId, action: 'workspaces.unfreeze', targetType: 'workspace', targetId: wsId,
            payload: { reason }, requestId,
          });
          return { workspaceId: wsId, status: 'active' };
        });
        if (!result) return { exitCode: 1, output: JSON.stringify({ error: 'Workspace not found' }) };
        return { exitCode: 0, output: JSON.stringify(result) };
      }
      if (action === 'limits') {
        const wsId = requireFlag(args, '--workspace');
        const maxConcurrentRaw = readFlag(args, '--max-concurrent');
        const maxFfmpegRaw = readFlag(args, '--max-ffmpeg-slots');
        const storageLimitRaw = readFlag(args, '--storage-limit-bytes');
        const dailyCnyRaw = readFlag(args, '--daily-cny');
        if (!maxConcurrentRaw && !maxFfmpegRaw && !storageLimitRaw && !dailyCnyRaw) {
          throw new Error('At least one limit flag is required');
        }
        const maxConcurrent = maxConcurrentRaw ? parsePositiveIntFlag(maxConcurrentRaw, '--max-concurrent') : undefined;
        const maxFfmpegSlots = maxFfmpegRaw ? parsePositiveIntFlag(maxFfmpegRaw, '--max-ffmpeg-slots') : undefined;
        const storageLimitBytes = storageLimitRaw ? parseNonNegBigIntFlag(storageLimitRaw, '--storage-limit-bytes') : undefined;
        const dailyLimitMicro = dailyCnyRaw ? decimalCnyToMicroCeil(dailyCnyRaw) : undefined;
        const updated = await withTransaction(pool, async (client) => {
          const exists = await client.query<{ id: string }>('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [wsId]);
          if (exists.rowCount !== 1) return undefined;
          const sets: string[] = [];
          const vals: unknown[] = [wsId];
          const auditPayload: Record<string, unknown> = {};
          if (maxConcurrent !== undefined) { vals.push(maxConcurrent); sets.push(`max_concurrent = $${vals.length}`); auditPayload.maxConcurrent = maxConcurrent; }
          if (maxFfmpegSlots !== undefined) { vals.push(maxFfmpegSlots); sets.push(`max_ffmpeg_slots = $${vals.length}`); auditPayload.maxFfmpegSlots = maxFfmpegSlots; }
          if (storageLimitBytes !== undefined) { vals.push(storageLimitBytes.toString()); sets.push(`storage_limit_bytes = $${vals.length}`); auditPayload.storageLimitBytes = storageLimitBytes.toString(); }
          if (sets.length > 0) {
            await client.query(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = $1`, vals);
          }
          if (dailyLimitMicro !== undefined) {
            const qUpd = await client.query(
              `UPDATE workspace_quotas SET daily_limit_micro = $2, updated_at = now() WHERE workspace_id = $1`,
              [wsId, dailyLimitMicro.toString()],
            );
            if (qUpd.rowCount !== 1) throw new Error('Workspace quota record not found');
            auditPayload.dailyLimitMicro = dailyLimitMicro.toString();
          }
          await writeAuditLog(client, {
            operatorId, action: 'workspaces.limits', targetType: 'workspace', targetId: wsId,
            payload: auditPayload, requestId,
          });
          return { workspaceId: wsId, ...auditPayload };
        });
        if (!updated) return { exitCode: 1, output: JSON.stringify({ error: 'Workspace not found' }) };
        return { exitCode: 0, output: JSON.stringify(updated) };
      }
    }

    if (group === 'storage') {
      if (action === 'audit') {
        const wsFilter = readFlag(args, '--workspace')?.trim();
        const wsParams = wsFilter ? [wsFilter] : [];
        const wsClause = wsFilter ? 'AND p.workspace_id = $1' : '';
        const wsClauseOnly = wsFilter ? 'WHERE w.id = $1' : '';
        const avClause = wsFilter ? 'AND workspace_id = $1' : '';
        const [projRes, wsRes, retiredRes, staleRes] = await Promise.all([
          pool.query<{ workspace_id: string; project_id: string; indexed_bytes: string; live_bytes: string }>(
            `SELECT p.workspace_id, p.project_id, p.storage_bytes::text AS indexed_bytes,
                    COALESCE(sum(a.size_bytes), 0)::text AS live_bytes
             FROM projects_index p
             LEFT JOIN asset_versions a
               ON a.workspace_id = p.workspace_id AND a.project_id = p.project_id AND a.state = 'live'
             WHERE p.deleted_at IS NULL ${wsClause}
             GROUP BY p.workspace_id, p.project_id, p.storage_bytes
             HAVING p.storage_bytes <> COALESCE(sum(a.size_bytes), 0)`,
            wsParams,
          ),
          pool.query<{ workspace_id: string; reserved_bytes: string; pending_bytes: string }>(
            `SELECT w.id AS workspace_id, w.storage_reserved_bytes::text AS reserved_bytes,
                    COALESCE(sum(a.size_bytes), 0)::text AS pending_bytes
             FROM workspaces w
             LEFT JOIN asset_versions a
               ON a.workspace_id = w.id AND a.state IN ('staged', 'uploaded')
             ${wsClauseOnly}
             GROUP BY w.id, w.storage_reserved_bytes
             HAVING w.storage_reserved_bytes <> COALESCE(sum(a.size_bytes), 0)`,
            wsParams,
          ),
          pool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM asset_versions WHERE state = 'retired' ${avClause}`,
            wsParams,
          ),
          pool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM asset_versions
             WHERE state IN ('staged', 'uploaded') AND updated_at < now() - interval '1 hour' ${avClause}`,
            wsParams,
          ),
        ]);
        const ok = projRes.rows.length === 0 && wsRes.rows.length === 0;
        return {
          exitCode: ok ? 0 : 1,
          output: JSON.stringify({
            ok,
            projectMismatches: projRes.rows,
            workspaceReservationMismatches: wsRes.rows,
            retiredPendingGc: Number(retiredRes.rows[0]?.count ?? '0'),
            stalePendingUploads: Number(staleRes.rows[0]?.count ?? '0'),
          }),
        };
      }
    }

    if (group === 'users') {
      if (action === 'list') {
        const res = await pool.query(
          `SELECT id, email, display_name, status, default_ws_id, created_at, last_login_at
           FROM users ORDER BY created_at DESC LIMIT 200`,
        );
        return { exitCode: 0, output: JSON.stringify(res.rows) };
      }
      if (action === 'suspend') {
        const email = requireFlag(args, '--email');
        const auth = new CloudAuthService({
          pool,
          otpPepper: env.OPENTV_OTP_PEPPER?.trim() || 'cli-unused',
          publicOrigin: env.OPENTV_PUBLIC_ORIGIN?.trim() || 'http://127.0.0.1',
          sendEmail: async () => { throw new Error('SMTP not configured in admin CLI'); },
        });
        const res = await auth.suspendUser(email);
        if (!res) return { exitCode: 1, output: JSON.stringify({ error: 'User not found' }) };
        await writeAuditLog(pool, {
          operatorId, action: 'users.suspend', targetType: 'user', targetId: res.userId,
          payload: { revokedSessions: res.revokedSessions }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify(res) };
      }
      if (action === 'unsuspend') {
        const normalized = normalizeEmail(requireFlag(args, '--email'));
        const res = await withTransaction(pool, async (client) => {
          const upd = await client.query<{ id: string; status: string }>(
            `UPDATE users SET status = 'active' WHERE email = $1 RETURNING id, status`,
            [normalized],
          );
          const row = upd.rows[0];
          if (!row) return undefined;
          await writeAuditLog(client, {
            operatorId, action: 'users.unsuspend', targetType: 'user', targetId: row.id,
            payload: { status: row.status }, requestId,
          });
          return { userId: row.id, status: row.status };
        });
        if (!res) return { exitCode: 1, output: JSON.stringify({ error: 'User not found' }) };
        return { exitCode: 0, output: JSON.stringify(res) };
      }
    }

    if (group === 'jobs') {
      if (action === 'list') {
        const status = readFlag(args, '--status');
        const res = status
          ? await pool.query(
              `SELECT id, workspace_id, project_id, job_kind, status, error_code, maas_job_id, created_at, finished_at
               FROM cloud_jobs WHERE status = $1 ORDER BY created_at DESC LIMIT 200`,
              [status],
            )
          : await pool.query(
              `SELECT id, workspace_id, project_id, job_kind, status, error_code, maas_job_id, created_at, finished_at
               FROM cloud_jobs ORDER BY created_at DESC LIMIT 200`,
            );
        return { exitCode: 0, output: JSON.stringify(res.rows) };
      }
      if (action === 'recover-orphans') {
        const scheduler = new PgJobScheduler({ pool });
        return { exitCode: 0, output: JSON.stringify(await scheduler.recoverOrphans()) };
      }
      if (action === 'reconcile') {
        const opId = requireFlag(args, '--op');
        const outcome = requireFlag(args, '--outcome');
        const evidence = requireFlag(args, '--evidence');
        const explicitWs = readFlag(args, '--workspace')?.trim();
        let wsId = explicitWs;
        if (!wsId) {
          const matches = await pool.query<{ workspace_id: string }>(
            'SELECT workspace_id FROM charge_operations WHERE op_id = $1 LIMIT 2',
            [opId],
          );
          if (matches.rows.length === 0) return { exitCode: 1, output: JSON.stringify({ error: 'Charge operation not found' }) };
          if (matches.rows.length > 1) {
            return { exitCode: 1, output: JSON.stringify({ error: 'Ambiguous op_id across workspaces; pass --workspace' }) };
          }
          wsId = matches.rows[0].workspace_id;
        }
        const ledger = new QuotaLedger(pool, env.OPENTV_BILLING_TZ?.trim() || 'Asia/Shanghai');
        const hasJobStatus = args.includes('--job-status');
        const jobStatus = hasJobStatus ? requireFlag(args, '--job-status').trim() : undefined;
        if (hasJobStatus && jobStatus !== 'completed' && jobStatus !== 'error' && jobStatus !== 'cancelled') {
          throw new Error('--job-status must be completed, error, or cancelled');
        }
        let result: unknown;
        if (outcome === 'settle') {
          const actualMicro = decimalCnyToMicroCeil(requireFlag(args, '--actual-cny'));
          result = await ledger.settle({ workspaceId: wsId, opId, actualMicro, metadata: { evidence, source: 'admin_cli' } });
        } else if (outcome === 'release') {
          result = await ledger.release({ workspaceId: wsId, opId, reason: 'admin_reconcile', metadata: { evidence, source: 'admin_cli' } });
        } else {
          throw new Error('--outcome must be settle or release');
        }
        if (jobStatus) {
          await pool.query(
            `UPDATE cloud_jobs j
             SET status = $3,
                 finished_at = COALESCE(j.finished_at, now()),
                 lease_until = NULL,
                 job_json = j.job_json || jsonb_build_object('status', $3::text)
             FROM charge_operations c
             WHERE c.workspace_id = $1 AND c.op_id = $2
               AND j.workspace_id = c.workspace_id AND j.id = c.job_id`,
            [wsId, opId, jobStatus],
          );
        }
        await writeAuditLog(pool, {
          operatorId, action: 'jobs.reconcile', targetType: 'charge_operation', targetId: `${wsId}:${opId}`,
          payload: { outcome, evidence, jobStatus: jobStatus ?? null }, requestId,
        });
        return { exitCode: 0, output: JSON.stringify(result) };
      }
    }

    const knownGroups = new Set(['migrate', 'smoke-s3-cors', 'keys', 'invites', 'quotas', 'workspaces', 'storage', 'users', 'jobs']);
    const knownActions: Readonly<Record<string, ReadonlySet<string>>> = {
      keys: new Set(['import', 'stats', 'rotate', 'disable', 'reencrypt']),
      invites: new Set(['create', 'list', 'revoke']),
      quotas: new Set(['grant', 'adjust', 'ledger', 'audit']),
      workspaces: new Set(['freeze', 'unfreeze', 'limits']),
      storage: new Set(['audit']),
      users: new Set(['list', 'suspend', 'unsuspend']),
      jobs: new Set(['list', 'recover-orphans', 'reconcile']),
    };
    const safeGroup = group && knownGroups.has(group) ? group : undefined;
    const safeAction = safeGroup && action && knownActions[safeGroup]?.has(action) ? action : undefined;
    const safeCmd = [safeGroup, safeAction].filter(Boolean).join(' ');
    return { exitCode: 1, output: JSON.stringify({ error: `Unknown command${safeCmd ? `: ${safeCmd}` : ''}` }) };
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAdminCli(process.argv.slice(2), process.env)
    .then((res) => {
      process.stdout.write(res.output + '\n');
      process.exitCode = res.exitCode;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(JSON.stringify({ error: message }) + '\n');
      process.exitCode = 1;
    });
}
