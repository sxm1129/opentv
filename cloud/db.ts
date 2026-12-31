import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;

export interface Queryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<T>>;
}

const MIGRATION_LOCK_KEY = 4815162342;
const DEFAULT_MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export function createPgPool(
  databaseUrl: string,
  max = 12,
  onError: (err: Error) => void = (err) => {
    const code = (err as { code?: unknown }).code;
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'PG_POOL_ERROR', errorCategory: typeof code === 'string' ? code : 'pg_pool_error' }) + '\n');
  },
  options?: { statementTimeoutMs?: number; idleInTransactionTimeoutMs?: number },
): PgPool {
  const pool = new Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: options?.statementTimeoutMs ?? 30_000,
    idle_in_transaction_session_timeout: options?.idleInTransactionTimeoutMs ?? 30_000,
  });
  pool.on('error', onError);
  return pool;
}

export async function withTransaction<T>(
  pool: PgPool,
  fn: (client: PgClient) => Promise<T>,
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE',
): Promise<T> {
  const client = await pool.connect();
  let destroyErr: Error | undefined;
  try {
    await client.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      destroyErr = rollbackError instanceof Error ? rollbackError : new Error('ROLLBACK failed');
    }
    throw error;
  } finally {
    client.release(destroyErr);
  }
}

export interface MigrationFile {
  version: string;
  sql: string;
  checksum: string;
}

export async function loadMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = (await readdir(migrationsDir))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b));
  const files: MigrationFile[] = [];
  for (const name of entries) {
    const sql = await readFile(path.join(migrationsDir, name), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    files.push({ version: name, sql, checksum });
  }
  return files;
}

export async function migrateDatabase(
  pool: PgPool,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
): Promise<{ applied: string[]; skipped: string[] }> {
  const files = await loadMigrations(migrationsDir);
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const existingRows = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version ASC',
    );
    const existing = new Map(existingRows.rows.map((r) => [r.version, r.checksum]));
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const recorded = existing.get(file.version);
      if (recorded) {
        if (recorded !== file.checksum) {
          throw new MigrationError(`Migration checksum mismatch for ${file.version}`);
        }
        skipped.push(file.version);
        continue;
      }
      await client.query(file.sql);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
        [file.version, file.checksum],
      );
      applied.push(file.version);
    }
    return { applied, skipped };
  });
}

export async function assertSchemaCurrent(
  pool: PgPool,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
): Promise<string> {
  const files = await loadMigrations(migrationsDir);
  if (files.length === 0) throw new MigrationError('No migration files found');
  const latest = files[files.length - 1];
  const res = await pool.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version ASC',
  );
  const recorded = new Map(res.rows.map((r) => [r.version, r.checksum]));
  for (const file of files) {
    const checksum = recorded.get(file.version);
    if (!checksum) throw new MigrationError(`Missing applied migration: ${file.version}`);
    if (checksum !== file.checksum) {
      throw new MigrationError(`Migration checksum drift detected for ${file.version}`);
    }
  }
  return latest.version;
}

export async function assertRuntimeDbRole(pool: PgPool): Promise<void> {
  const res = await pool.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
    can_update_ledger: boolean;
    can_delete_ledger: boolean;
  }>(
    `SELECT r.rolsuper, r.rolbypassrls,
            has_table_privilege(current_user, 'quota_ledger', 'UPDATE') AS can_update_ledger,
            has_table_privilege(current_user, 'quota_ledger', 'DELETE') AS can_delete_ledger
     FROM pg_roles r WHERE r.rolname = current_user LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) throw new MigrationError('Unable to verify current PostgreSQL runtime role');
  if (row.rolsuper || row.rolbypassrls) {
    throw new MigrationError('Runtime DB role must not be SUPERUSER or BYPASSRLS');
  }
  if (row.can_update_ledger || row.can_delete_ledger) {
    throw new MigrationError('Runtime DB role must not hold UPDATE/DELETE privileges on quota_ledger');
  }
}

export function computeBusinessDate(now: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(now);
}
