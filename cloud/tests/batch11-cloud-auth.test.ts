import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import type { CloudProjectHooks } from '../../server/cloud-contracts.ts';
import { CloudAuthError, CloudAuthService, hashPassword } from '../auth/service.ts';
import type { PgPool } from '../db.ts';
import { createProjectHooksCache } from '../storage/workspace-registry.ts';

function makeStubRegistry() {
  const calls: Array<{ workspaceId: string; userId: string }> = [];
  let seq = 0;
  return {
    calls,
    registry: {
      buildProjectHooks(workspaceId: string, userId: string): CloudProjectHooks {
        calls.push({ workspaceId, userId });
        seq += 1;
        return { managedProjectsRoot: () => `/ws/${workspaceId}/${userId}/${seq}` };
      },
    },
  };
}

test('createProjectHooksCache isolates workspaceId:userId keys and evicts LRU entries', () => {
  const { calls, registry } = makeStubRegistry();
  const getHooks = createProjectHooksCache(registry, 2);

  const a1 = getHooks('ws_1', 'usr_a');
  const a1Again = getHooks('ws_1', 'usr_a');
  assert.equal(a1Again, a1, 'same workspaceId:userId must hit cache');
  assert.equal(calls.length, 1);

  const b1 = getHooks('ws_1', 'usr_b');
  assert.notEqual(b1, a1, 'different userId in same workspace must not collide');
  assert.equal(calls.length, 2);

  // Touch ws_1:usr_a so ws_1:usr_b becomes least-recently-used.
  assert.equal(getHooks('ws_1', 'usr_a'), a1);

  // Adding ws_2:usr_a must evict ws_1:usr_b while retaining ws_1:usr_a.
  const a2 = getHooks('ws_2', 'usr_a');
  assert.notEqual(a2, a1);
  assert.equal(getHooks('ws_1', 'usr_a'), a1, 'recently touched entry must stay cached');
  assert.equal(calls.length, 3);

  const b1Rebuilt = getHooks('ws_1', 'usr_b');
  assert.notEqual(b1Rebuilt, b1, 'evicted entry must be rebuilt on next lookup');
  assert.equal(calls.length, 4);

  // Non-positive or invalid maxEntries falls back cleanly to 256.
  const defaultCache = createProjectHooksCache(registry, 0);
  const first = defaultCache('ws_def', 'usr_1');
  assert.equal(defaultCache('ws_def', 'usr_1'), first);
});

interface MockUserRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  status: string;
  default_ws_id: string | null;
}

function createMockAuthPool(userRow: MockUserRow | undefined, lockOnFailure = false) {
  let failureCalls = 0;
  const query = async (sql: string) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.includes('FROM auth_login_attempts')) {
      return { rows: [{ locked: false }], rowCount: 1 };
    }
    if (normalized.includes('FROM users WHERE email = $1')) {
      return { rows: userRow ? [userRow] : [], rowCount: userRow ? 1 : 0 };
    }
    if (normalized.includes('INSERT INTO auth_login_attempts')) {
      failureCalls += 1;
      return { rows: [{ locked: lockOnFailure }], rowCount: 1 };
    }
    if (normalized.includes('FROM workspace_members m')) {
      return {
        rows: [{
          workspace_id: 'ws_1',
          name: 'Personal',
          kind: 'personal',
          role: 'owner',
          status: 'active',
        }],
        rowCount: 1,
      };
    }
    if (
      normalized === 'BEGIN'
      || normalized === 'COMMIT'
      || normalized === 'ROLLBACK'
      || normalized.startsWith('INSERT INTO sessions')
      || normalized.startsWith('UPDATE users SET last_login_at')
      || normalized.startsWith('DELETE FROM auth_login_attempts')
    ) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in mock pool: ${normalized}`);
  };

  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as PgPool;

  return { pool, getFailureCalls: () => failureCalls };
}

test('CloudAuthService.login runs scrypt dummy verification for unknown/inactive users and skips oversized passwords', async () => {
  const realHash = await hashPassword('CorrectHorseBattery1!');
  const origScrypt = crypto.scrypt;
  let scryptCalls = 0;
  const wrappedScrypt = ((...args: unknown[]) => {
    scryptCalls += 1;
    return (origScrypt as (...inner: unknown[]) => unknown)(...args);
  }) as typeof crypto.scrypt;
  (crypto as { scrypt: typeof crypto.scrypt }).scrypt = wrappedScrypt;
  syncBuiltinESMExports();

  try {
    const makeService = (user: MockUserRow | undefined, lockOnFailure = false) => {
      const mock = createMockAuthPool(user, lockOnFailure);
      const service = new CloudAuthService({
        pool: mock.pool,
        otpPepper: 'pepper',
        publicOrigin: 'https://cloud.example.com',
        sendEmail: async () => undefined,
      });
      return { service, getFailureCalls: mock.getFailureCalls };
    };

    // Warm the lazily cached dummy hash once so subsequent assertions count per-login verify calls.
    {
      const { service, getFailureCalls } = makeService(undefined);
      await assert.rejects(
        () => service.login({ email: 'warm@example.com', password: 'wrong-password' }),
        (err: unknown) => err instanceof CloudAuthError && err.status === 401 && err.code === 'INVALID_CREDENTIALS',
      );
      assert.equal(getFailureCalls(), 1);
      assert.ok(scryptCalls >= 1, 'initial unknown login must invoke scrypt');
    }

    // Unknown user: exactly 1 scrypt call (dummy verifyPassword), 401, failure recorded.
    {
      scryptCalls = 0;
      const { service, getFailureCalls } = makeService(undefined);
      await assert.rejects(
        () => service.login({ email: 'missing@example.com', password: 'wrong-password' }),
        (err: unknown) => err instanceof CloudAuthError && err.status === 401 && err.code === 'INVALID_CREDENTIALS',
      );
      assert.equal(scryptCalls, 1, 'unknown user must run dummy verifyPassword');
      assert.equal(getFailureCalls(), 1);
    }

    // Inactive user: exactly 1 scrypt call (dummy verifyPassword), 401, failure recorded.
    {
      scryptCalls = 0;
      const { service, getFailureCalls } = makeService({
        id: 'usr_inactive',
        email: 'inactive@example.com',
        password_hash: realHash,
        display_name: 'Inactive',
        status: 'disabled',
        default_ws_id: 'ws_1',
      });
      await assert.rejects(
        () => service.login({ email: 'inactive@example.com', password: 'CorrectHorseBattery1!' }),
        (err: unknown) => err instanceof CloudAuthError && err.status === 401 && err.code === 'INVALID_CREDENTIALS',
      );
      assert.equal(scryptCalls, 1, 'inactive user must run dummy verifyPassword');
      assert.equal(getFailureCalls(), 1);
    }

    // Active user with wrong password: 1 scrypt call, 401, failure recorded (and 429 when locked).
    {
      scryptCalls = 0;
      const { service, getFailureCalls } = makeService({
        id: 'usr_active',
        email: 'active@example.com',
        password_hash: realHash,
        display_name: 'Active',
        status: 'active',
        default_ws_id: 'ws_1',
      }, true);
      await assert.rejects(
        () => service.login({ email: 'active@example.com', password: 'wrong-password' }),
        (err: unknown) => err instanceof CloudAuthError && err.status === 429 && err.code === 'RATE_LIMITED',
      );
      assert.equal(scryptCalls, 1);
      assert.equal(getFailureCalls(), 1);
    }

    // Active user with correct password: 1 scrypt call, session created.
    {
      scryptCalls = 0;
      const { service, getFailureCalls } = makeService({
        id: 'usr_active',
        email: 'active@example.com',
        password_hash: realHash,
        display_name: 'Active',
        status: 'active',
        default_ws_id: 'ws_1',
      });
      const result = await service.login({ email: 'active@example.com', password: 'CorrectHorseBattery1!' });
      assert.equal(result.session.userId, 'usr_active');
      assert.equal(scryptCalls, 1);
      assert.equal(getFailureCalls(), 0);
    }

    // Oversized password: 0 scrypt calls for unknown/inactive/active users, failure still recorded.
    const hugePassword = 'x'.repeat(300);
    for (const user of [
      undefined,
      {
        id: 'usr_inactive',
        email: 'inactive@example.com',
        password_hash: realHash,
        display_name: 'Inactive',
        status: 'disabled',
        default_ws_id: 'ws_1',
      },
      {
        id: 'usr_active',
        email: 'active@example.com',
        password_hash: realHash,
        display_name: 'Active',
        status: 'active',
        default_ws_id: 'ws_1',
      },
    ]) {
      scryptCalls = 0;
      const { service, getFailureCalls } = makeService(user);
      await assert.rejects(
        () => service.login({ email: user?.email ?? 'missing@example.com', password: hugePassword }),
        (err: unknown) => err instanceof CloudAuthError && err.status === 401 && err.code === 'INVALID_CREDENTIALS',
      );
      assert.equal(scryptCalls, 0, 'oversized password must bypass scrypt');
      assert.equal(getFailureCalls(), 1);
    }
  } finally {
    (crypto as { scrypt: typeof crypto.scrypt }).scrypt = origScrypt;
    syncBuiltinESMExports();
  }
});
