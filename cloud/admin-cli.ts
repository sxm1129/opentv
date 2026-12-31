import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { CloudAuthService, hashInviteCode } from './auth/service.ts';
import { decimalCnyToMicroCeil } from './billing/quote.ts';
import { QuotaLedger } from './billing/ledger.ts';
import { type CloudEnv, loadCloudConfig, parseMasterKeyRing } from './config.ts';
import { createPgPool, migrateDatabase, withTransaction } from './db.ts';
import { PooledSubKeyProvisioner } from './keys/pool.ts';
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

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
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
        return { exitCode: 0, output: JSON.stringify(await keys.importKeys(lines)) };
      }
      if (action === 'stats') {
        return { exitCode: 0, output: JSON.stringify(await keys.stats()) };
      }
      if (action === 'rotate') {
        const wsId = requireFlag(args, '--workspace');
        return { exitCode: 0, output: JSON.stringify(await keys.rotate(wsId)) };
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
        await pool.query(
          'UPDATE invite_codes SET revoked_at = now() WHERE code_sha256 = $1 AND revoked_at IS NULL',
          [matches.rows[0].code_sha256],
        );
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
        return { exitCode: 0, output: JSON.stringify(result) };
      }
    }

    const knownGroups = new Set(['migrate', 'smoke-s3-cors', 'keys', 'invites', 'quotas', 'users', 'jobs']);
    const knownActions: Readonly<Record<string, ReadonlySet<string>>> = {
      keys: new Set(['import', 'stats', 'rotate']),
      invites: new Set(['create', 'list', 'revoke']),
      quotas: new Set(['grant', 'ledger', 'audit']),
      users: new Set(['list', 'suspend']),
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
