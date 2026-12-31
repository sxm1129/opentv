import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getAuthDictionary, renderLoginPage } from '../auth/pages.ts';
import { QuotaError, QuotaLedger } from '../billing/ledger.ts';
import { createPgPool, type PgPool } from '../db.ts';
import { createCloudLogger } from '../logger.ts';
import { S3Client } from '../storage/s3-client.ts';
import {
  DEFAULT_PROJECT_DELETION_REAP_INTERVAL_MS,
  PgWorkspaceRegistry,
  startProjectDeletionReaper,
} from '../storage/workspace-registry.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function parseLogLines(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('startProjectDeletionReaper runs on startup, retries deleting rows, logs transient errors, and awaits active sweep on stop', async (t) => {
  assert.equal(DEFAULT_PROJECT_DELETION_REAP_INTERVAL_MS, 60_000);
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t);
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-b8-reap-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  await db.bootstrapPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_b8r', 'b8r@example.com', 'h', 'B8R')`);
  await db.bootstrapPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_b8r', 'ws_b8r', 'WS_B8R', 'u_b8r')`);
  await db.bootstrapPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_b8r', 'u_b8r', 'owner')`);

  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });

  const logs: string[] = [];
  const logger = createCloudLogger((line) => logs.push(line));
  const registry = new PgWorkspaceRegistry({
    pool: db.appPool,
    baseProjectsRoot: tmpRoot,
    s3,
    redirectReadsEnabled: () => false,
    logger,
  });

  // 1. Startup sweep retries a failed 'deleting' row and stamps s3_deleted_at.
  await db.appPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, publication, deleted_at, s3_deleted_at)
     VALUES ('proj-b8-startup', 'ws_b8r', 'u_b8r', 'deleting', now(), NULL)`,
  );
  await s3.putObjectStream('workspaces/ws_b8r/projects/proj-b8-startup/blob.txt', Buffer.from('stale'), 5, 'text/plain');

  const drainingLoop = await startProjectDeletionReaper(registry, {
    logger,
    isDraining: () => true,
    intervalMs: 25,
  });
  await drainingLoop.stop();
  assert.equal((await s3.headObject('workspaces/ws_b8r/projects/proj-b8-startup/blob.txt')).exists, true);

  const startupLoop = await startProjectDeletionReaper(registry, {
    logger,
    isDraining: () => false,
    intervalMs: 60_000,
  });
  await startupLoop.stop();
  assert.equal((await s3.headObject('workspaces/ws_b8r/projects/proj-b8-startup/blob.txt')).exists, false);
  const startupRow = await db.appPool.query<{ s3_deleted_at: Date | null }>(
    `SELECT s3_deleted_at FROM projects_index WHERE project_id = 'proj-b8-startup'`,
  );
  assert.ok(startupRow.rows[0]?.s3_deleted_at !== null);

  // 2. Transient error logs PROJECT_DELETION_REAP_FAILED without throwing, and next interval recovers.
  await db.appPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, publication, deleted_at, s3_deleted_at)
     VALUES ('proj-b8-retry', 'ws_b8r', 'u_b8r', 'deleting', now(), NULL)`,
  );
  await s3.putObjectStream('workspaces/ws_b8r/projects/proj-b8-retry/blob.txt', Buffer.from('retry'), 5, 'text/plain');

  const origReap = registry.reapPendingProjectDeletions.bind(registry);
  let calls = 0;
  registry.reapPendingProjectDeletions = async (limit) => {
    calls += 1;
    if (calls === 1) throw new Error('transient-db-blip');
    return origReap(limit);
  };

  const retryLoop = await startProjectDeletionReaper(registry, {
    logger,
    isDraining: () => false,
    intervalMs: 25,
  });
  await waitFor(() => calls >= 2);
  await retryLoop.stop();
  const parsedLogs = parseLogLines(logs);
  assert.ok(parsedLogs.some((entry) => entry.event === 'PROJECT_DELETION_REAP_FAILED' && entry.errorCategory === 'Error'));
  assert.equal((await s3.headObject('workspaces/ws_b8r/projects/proj-b8-retry/blob.txt')).exists, false);
  const retryRow = await db.appPool.query<{ s3_deleted_at: Date | null }>(
    `SELECT s3_deleted_at FROM projects_index WHERE project_id = 'proj-b8-retry'`,
  );
  assert.ok(retryRow.rows[0]?.s3_deleted_at !== null);

  // 3. stop() clears timer and awaits an in-flight sweep before resolving.
  let releaseInFlight!: () => void;
  let inFlightCalls = 0;
  let inFlightFinished = false;
  registry.reapPendingProjectDeletions = async () => {
    inFlightCalls += 1;
    if (inFlightCalls === 2) {
      await new Promise<void>((resolve) => { releaseInFlight = resolve; });
      inFlightFinished = true;
    }
    return { attempted: 0, completed: 0, failed: 0 };
  };

  const stopLoop = await startProjectDeletionReaper(registry, {
    logger,
    isDraining: () => false,
    intervalMs: 20,
  });
  await waitFor(() => inFlightCalls === 2);
  let stopResolved = false;
  const stopPromise = stopLoop.stop().then(() => { stopResolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(stopResolved, false, 'stop() must wait for active sweep');
  releaseInFlight();
  await stopPromise;
  assert.equal(inFlightFinished, true);
  const callsAfterStop = inFlightCalls;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(inFlightCalls, callsAfterStop, 'stop() must clear interval timer');
});

test('renderLoginPage renders localized errorRateLimited for RATE_LIMITED in en and zh', async () => {
  const enDict = getAuthDictionary('en');
  const zhDict = getAuthDictionary('zh');
  const enJson = JSON.parse(await readFile(new URL('../auth/locales/en.json', import.meta.url), 'utf8')) as Record<string, string>;
  const zhJson = JSON.parse(await readFile(new URL('../auth/locales/zh.json', import.meta.url), 'utf8')) as Record<string, string>;

  assert.equal(enJson.errorRateLimited, 'Too many attempts. Please try again later.');
  assert.equal(zhJson.errorRateLimited, '\u5c1d\u8bd5\u8fc7\u4e8e\u9891\u7e41\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5\u3002');
  assert.equal(enDict.errorRateLimited, enJson.errorRateLimited);
  assert.equal(zhDict.errorRateLimited, zhJson.errorRateLimited);

  const enHtml = renderLoginPage({ locale: 'en', csrfToken: 'c1', nextPath: '/', errorCode: 'RATE_LIMITED' });
  const zhHtml = renderLoginPage({ locale: 'zh', csrfToken: 'c2', nextPath: '/', errorCode: 'RATE_LIMITED' });

  assert.ok(enHtml.includes(enJson.errorRateLimited));
  assert.equal(enHtml.includes(enDict.errorGeneric), false);
  assert.ok(zhHtml.includes(zhJson.errorRateLimited));
  assert.equal(zhHtml.includes(zhDict.errorGeneric), false);
});

test('concurrent cross-workspace ledger.grant sharing idempotencyKey yields 1 success and 1 409 conflict without raw 23505', async (t) => {
  const db = await createIsolatedPg(t);
  for (const ws of ['ws_a', 'ws_b', 'ws_c', 'ws_d']) {
    const uid = `u_${ws}`;
    await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'h', $3)`, [uid, `${uid}@example.com`, uid]);
    await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ($1, $1, $1, $2)`, [ws, uid]);
    await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ($1, 0, 0, 20000000)`, [ws]);
  }
  const seedLedger = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  for (const ws of ['ws_a', 'ws_b', 'ws_c', 'ws_d']) {
    await seedLedger.grant({ workspaceId: ws, amountMicro: 1_000_000n, idempotencyKey: `seed:${ws}` });
  }

  // Deterministic barrier right after SELECT ... FROM quota_ledger WHERE idempotency_key = $1 forces real PG 23505.
  let arrived = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
  const barrierPool = new Proxy(db.appPool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async () => {
          const client = await target.connect();
          const origQuery = client.query.bind(client);
          return new Proxy(client, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === 'query') {
                return async (...args: unknown[]) => {
                  const res = await (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
                  const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
                  if (text.includes('FROM quota_ledger WHERE idempotency_key = $1')) {
                    arrived += 1;
                    if (arrived === 2) releaseBarrier();
                    await barrier;
                  }
                  return res;
                };
              }
              return Reflect.get(cTarget, cProp, cReceiver);
            },
          });
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PgPool;

  const barrierLedger = new QuotaLedger(barrierPool, 'Asia/Shanghai');
  const sharedKey = 'grant:cross-ws:deterministic';
  const results = await Promise.allSettled([
    barrierLedger.grant({ workspaceId: 'ws_a', amountMicro: 5_000_000n, idempotencyKey: sharedKey, reason: 'promo-a' }),
    barrierLedger.grant({ workspaceId: 'ws_b', amountMicro: 5_000_000n, idempotencyKey: sharedKey, reason: 'promo-b' }),
  ]);

  const fulfilled = results.filter((r): r is PromiseFulfilledResult<{ applied: boolean; balanceAfterMicro: string }> => r.status === 'fulfilled');
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(fulfilled[0]?.value.applied, true);
  assert.equal(fulfilled[0]?.value.balanceAfterMicro, '6000000');
  assert.ok(rejected[0]?.reason instanceof QuotaError);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(rejected[0].reason.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(rejected[0].reason.message, 'Idempotency key reused concurrently');

  const balances = await db.appPool.query<{ workspace_id: string; balance_micro: string }>(
    `SELECT workspace_id, balance_micro::text FROM workspace_quotas WHERE workspace_id IN ('ws_a', 'ws_b') ORDER BY balance_micro DESC`,
  );
  assert.deepEqual(balances.rows.map((r) => r.balance_micro), ['6000000', '1000000']);
  const countRes = await db.appPool.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM quota_ledger WHERE idempotency_key = $1`,
    [sharedKey],
  );
  assert.equal(countRes.rows[0]?.cnt, '1');
  assert.equal((await seedLedger.auditInvariant('ws_a')).ok, true);
  assert.equal((await seedLedger.auditInvariant('ws_b')).ok, true);

  // Natural concurrent race also yields strictly 1 success + 1 409 IDEMPOTENCY_KEY_CONFLICT.
  const naturalKey = 'grant:cross-ws:natural';
  const natural = await Promise.allSettled([
    seedLedger.grant({ workspaceId: 'ws_c', amountMicro: 2_000_000n, idempotencyKey: naturalKey }),
    seedLedger.grant({ workspaceId: 'ws_d', amountMicro: 2_000_000n, idempotencyKey: naturalKey }),
  ]);
  assert.equal(natural.filter((r) => r.status === 'fulfilled').length, 1);
  const natRej = natural.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(natRej.length, 1);
  assert.ok(natRej[0]?.reason instanceof QuotaError);
  assert.equal(natRej[0].reason.status, 409);
  assert.equal(natRej[0].reason.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal((await seedLedger.auditInvariant('ws_c')).ok, true);
  assert.equal((await seedLedger.auditInvariant('ws_d')).ok, true);
});

test('createPgPool enforces default and overridable statement_timeout and idle_in_transaction_session_timeout', async (t) => {
  const db = await createIsolatedPg(t);

  const defaultPool = createPgPool(db.appUrl, 2);
  try {
    const defaultStmt = await defaultPool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    const defaultIdle = await defaultPool.query<{ idle_in_transaction_session_timeout: string }>('SHOW idle_in_transaction_session_timeout');
    assert.equal(defaultStmt.rows[0]?.statement_timeout, '30s');
    assert.equal(defaultIdle.rows[0]?.idle_in_transaction_session_timeout, '30s');
  } finally {
    await defaultPool.end();
  }

  const customPool = createPgPool(db.appUrl, 2, undefined, {
    statementTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 7_000,
  });
  try {
    const customStmt = await customPool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    const customIdle = await customPool.query<{ idle_in_transaction_session_timeout: string }>('SHOW idle_in_transaction_session_timeout');
    assert.equal(customStmt.rows[0]?.statement_timeout, '5s');
    assert.equal(customIdle.rows[0]?.idle_in_transaction_session_timeout, '7s');
  } finally {
    await customPool.end();
  }
});
