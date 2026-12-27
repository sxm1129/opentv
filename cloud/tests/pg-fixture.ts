import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type test from 'node:test';
import { promisify } from 'node:util';
import { createPgPool, migrateDatabase, type PgPool } from '../db.ts';

const execFileP = promisify(execFile);

export interface IsolatedPgFixture {
  bootstrapUrl: string;
  appUrl: string;
  bootstrapPool: PgPool;
  appPool: PgPool;
  port: number;
  cleanup: () => Promise<void>;
}

const PG_BIN_CANDIDATES = [
  '/opt/homebrew/opt/postgresql@16/bin',
  '/opt/homebrew/opt/postgresql@18/bin',
  '/opt/homebrew/opt/postgresql@14/bin',
  '/usr/local/opt/postgresql@16/bin',
  '/usr/lib/postgresql/16/bin',
  '/usr/lib/postgresql/18/bin',
];

function findPgBin(tool: 'initdb' | 'pg_ctl'): string {
  for (const dir of PG_BIN_CANDIDATES) {
    const full = path.join(dir, tool);
    if (existsSync(full) && existsSync(path.join(dir, 'postgres'))) return full;
  }
  return tool;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to allocate ephemeral port'));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

export async function createIsolatedPg(t: test.TestContext): Promise<IsolatedPgFixture> {
  const initdb = findPgBin('initdb');
  const pgCtl = findPgBin('pg_ctl');
  const binDir = path.isAbsolute(initdb) ? path.dirname(initdb) : undefined;
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-cloud-pg-'));
  const dataDir = path.join(root, 'data');
  const sockDir = path.join(root, 'sock');
  const logFile = path.join(root, 'pg.log');
  const port = await getFreePort();
  const { mkdir } = await import('node:fs/promises');
  await mkdir(sockDir, { recursive: true });

  const childEnv: NodeJS.ProcessEnv = {
    LC_ALL: 'C',
    LANG: 'C',
    ...(binDir ? { PATH: `${binDir}:/usr/bin:/bin` } : {}),
  };

  let started = false;
  let bootstrapPool: PgPool | undefined;
  let appPool: PgPool | undefined;

  const cleanup = async () => {
    // fail-open: ensure pools, postgres server, and temp dir are torn down even after test failure.
    await appPool?.end().catch(() => undefined);
    // fail-open: ensure bootstrap pool closes cleanly even if earlier teardown failed.
    await bootstrapPool?.end().catch(() => undefined);
    if (started) {
      // fail-open: immediate stop on private temp cluster.
      await execFileP(pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop'], { env: childEnv }).catch(() => undefined);
      started = false;
    }
    // fail-open: best-effort temp dir removal during test teardown.
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  };
  t.after(cleanup);

  await execFileP(
    initdb,
    ['-D', dataDir, '-U', 'opentv_bootstrap', '--auth=trust', '--encoding=UTF8', '--locale=C'],
    { env: childEnv },
  );
  const pgOpts = `-k ${sockDir} -h 127.0.0.1 -p ${port} -F -c max_connections=40`;
  await execFileP(pgCtl, ['-D', dataDir, '-l', logFile, '-o', pgOpts, '-w', 'start'], { env: childEnv });
  started = true;

  const bootstrapUrl = `postgresql://opentv_bootstrap@127.0.0.1:${port}/postgres`;
  const appPassword = 'opentv_test_app_pw';
  const appUrl = `postgresql://opentv:${appPassword}@127.0.0.1:${port}/opentv_cloud`;
  const adminBootstrapUrl = `postgresql://opentv_bootstrap@127.0.0.1:${port}/opentv_cloud`;

  const rootPool = createPgPool(bootstrapUrl, 4);
  try {
    await rootPool.query('CREATE DATABASE opentv_cloud');
    await rootPool.query(`CREATE ROLE opentv LOGIN PASSWORD '${appPassword}'`);
  } finally {
    await rootPool.end();
  }

  bootstrapPool = createPgPool(adminBootstrapUrl, 8);
  await bootstrapPool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await bootstrapPool.query('GRANT USAGE ON SCHEMA public TO opentv');
  await bootstrapPool.query(
    'ALTER DEFAULT PRIVILEGES FOR ROLE opentv_bootstrap IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO opentv',
  );
  await bootstrapPool.query(
    'ALTER DEFAULT PRIVILEGES FOR ROLE opentv_bootstrap IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO opentv',
  );

  await migrateDatabase(bootstrapPool);
  appPool = createPgPool(appUrl, 12);

  return {
    bootstrapUrl: adminBootstrapUrl,
    appUrl,
    bootstrapPool,
    appPool,
    port,
    cleanup,
  };
}
