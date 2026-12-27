import { randomBytes } from 'node:crypto';
import { aiapbotAccountHash } from '../../server/providers/aiapbot.ts';
import type { CloudTenantCredential } from '../../server/cloud-contracts.ts';
import type { CloudMasterKeyRing } from '../config.ts';
import { type PgPool, withTransaction } from '../db.ts';
import { decryptSubKey, encryptSubKey, formatKeyHint } from './crypto.ts';

export type SubKeyStatus = 'available' | 'assigned' | 'draining' | 'disabled';

export interface SubKeyRecord {
  id: string;
  keyFingerprint: string;
  keyHint: string;
  keyVersion: number;
  status: SubKeyStatus;
  workspaceId: string | null;
  assignedAt: string | null;
  createdAt: string;
}

export interface SubKeyStats {
  available: number;
  assigned: number;
  draining: number;
  disabled: number;
}

export interface MaasSubKeyProvisioner {
  claim(workspaceId: string): Promise<SubKeyRecord | undefined>;
  rotate(workspaceId: string): Promise<{ oldKeyId: string | null; newKey: SubKeyRecord }>;
  disable(keyId: string, reason?: string): Promise<boolean>;
}

/** Scheme C guard: source_job_id is valid only when order hash matches the workspace's active assigned key. */
export function canUseSourceJobId(assignedFingerprint: string | undefined, orderAccountHash: string | undefined): boolean {
  if (!assignedFingerprint || !orderAccountHash) return false;
  return assignedFingerprint === orderAccountHash;
}

export class KeyPoolError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'KeyPoolError';
    this.status = status;
    this.code = code;
  }
}

export class PooledSubKeyProvisioner implements MaasSubKeyProvisioner {
  private readonly pool: PgPool;
  private readonly ring: CloudMasterKeyRing;

  constructor(pool: PgPool, ring: CloudMasterKeyRing) {
    this.pool = pool;
    this.ring = ring;
  }

  async importKeys(rawKeys: readonly string[]): Promise<{ imported: number; skippedDuplicates: number }> {
    let imported = 0;
    let skippedDuplicates = 0;
    for (const raw of rawKeys) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const fingerprint = aiapbotAccountHash(trimmed);
      const id = `key_${randomBytes(8).toString('hex')}`;
      const encrypted = encryptSubKey(trimmed, id, this.ring);
      const res = await this.pool.query(
        `INSERT INTO maas_sub_keys (
           id, key_fingerprint, key_hint, ciphertext_b64, iv_b64, auth_tag_b64, key_version, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'available')
         ON CONFLICT (key_fingerprint) DO NOTHING`,
        [
          id,
          fingerprint,
          formatKeyHint(trimmed),
          encrypted.ciphertextB64,
          encrypted.ivB64,
          encrypted.authTagB64,
          encrypted.keyVersion,
        ],
      );
      if (res.rowCount && res.rowCount > 0) imported += 1;
      else skippedDuplicates += 1;
    }
    return { imported, skippedDuplicates };
  }

  async claim(workspaceId: string): Promise<SubKeyRecord | undefined> {
    return withTransaction(this.pool, async (client) => {
      const picked = await client.query<{ id: string }>(
        `SELECT id FROM maas_sub_keys WHERE status = 'available'
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      const keyId = picked.rows[0]?.id;
      if (!keyId) return undefined;
      const updated = await client.query<{
        id: string;
        key_fingerprint: string;
        key_hint: string;
        key_version: number;
        status: SubKeyStatus;
        workspace_id: string | null;
        assigned_at: Date | null;
        created_at: Date;
      }>(
        `UPDATE maas_sub_keys
         SET status = 'assigned', workspace_id = $1, assigned_at = now()
         WHERE id = $2 AND status = 'available'
         RETURNING id, key_fingerprint, key_hint, key_version, status, workspace_id, assigned_at, created_at`,
        [workspaceId, keyId],
      );
      const row = updated.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        keyFingerprint: row.key_fingerprint,
        keyHint: row.key_hint,
        keyVersion: row.key_version,
        status: row.status,
        workspaceId: row.workspace_id,
        assignedAt: row.assigned_at?.toISOString() ?? null,
        createdAt: row.created_at.toISOString(),
      };
    });
  }

  async rotate(workspaceId: string): Promise<{ oldKeyId: string | null; newKey: SubKeyRecord }> {
    return withTransaction(this.pool, async (client) => {
      // Serialize concurrent rotations for the same workspace before claiming a new key.
      const ws = await client.query<{ id: string }>('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      if (ws.rowCount === 0) throw new KeyPoolError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      const picked = await client.query<{ id: string }>(
        `SELECT id FROM maas_sub_keys WHERE status = 'available'
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      const newKeyId = picked.rows[0]?.id;
      if (!newKeyId) {
        throw new KeyPoolError(503, 'KEY_POOL_EMPTY', 'No available MaaS sub-key for rotation');
      }
      const oldRes = await client.query<{ id: string }>(
        `UPDATE maas_sub_keys SET status = 'draining'
         WHERE workspace_id = $1 AND status = 'assigned'
         RETURNING id`,
        [workspaceId],
      );
      const newRes = await client.query<{
        id: string;
        key_fingerprint: string;
        key_hint: string;
        key_version: number;
        status: SubKeyStatus;
        workspace_id: string | null;
        assigned_at: Date | null;
        created_at: Date;
      }>(
        `UPDATE maas_sub_keys
         SET status = 'assigned', workspace_id = $1, assigned_at = now()
         WHERE id = $2 AND status = 'available'
         RETURNING id, key_fingerprint, key_hint, key_version, status, workspace_id, assigned_at, created_at`,
        [workspaceId, newKeyId],
      );
      const row = newRes.rows[0];
      if (!row) throw new KeyPoolError(503, 'KEY_POOL_EMPTY', 'Failed to bind replacement MaaS sub-key');
      return {
        oldKeyId: oldRes.rows[0]?.id ?? null,
        newKey: {
          id: row.id,
          keyFingerprint: row.key_fingerprint,
          keyHint: row.key_hint,
          keyVersion: row.key_version,
          status: row.status,
          workspaceId: row.workspace_id,
          assignedAt: row.assigned_at?.toISOString() ?? null,
          createdAt: row.created_at.toISOString(),
        },
      };
    });
  }

  async disable(keyId: string, reason?: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE maas_sub_keys SET status = 'disabled', last_error = $2 WHERE id = $1`,
      [keyId, reason?.slice(0, 200) ?? null],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async getAssignedCredential(workspaceId: string): Promise<CloudTenantCredential | undefined> {
    const res = await this.pool.query<{
      id: string;
      key_fingerprint: string;
      ciphertext_b64: string;
      iv_b64: string;
      auth_tag_b64: string;
      key_version: number;
    }>(
      `SELECT id, key_fingerprint, ciphertext_b64, iv_b64, auth_tag_b64, key_version
       FROM maas_sub_keys
       WHERE workspace_id = $1 AND status = 'assigned'
       LIMIT 1`,
      [workspaceId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const apiKey = decryptSubKey(
      {
        ciphertextB64: row.ciphertext_b64,
        ivB64: row.iv_b64,
        authTagB64: row.auth_tag_b64,
        keyVersion: row.key_version,
      },
      row.id,
      this.ring,
    );
    return {
      apiKey,
      keyId: row.id,
      keyVersion: row.key_version,
      keyFingerprint: row.key_fingerprint,
      enabled: true,
    };
  }

  async getRecoveryCredential(workspaceId: string, accountHash: string): Promise<CloudTenantCredential | undefined> {
    const res = await this.pool.query<{
      id: string;
      key_fingerprint: string;
      ciphertext_b64: string;
      iv_b64: string;
      auth_tag_b64: string;
      key_version: number;
    }>(
      `SELECT id, key_fingerprint, ciphertext_b64, iv_b64, auth_tag_b64, key_version
       FROM maas_sub_keys
       WHERE workspace_id = $1 AND key_fingerprint = $2 AND status IN ('assigned', 'draining')
       LIMIT 1`,
      [workspaceId, accountHash],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const apiKey = decryptSubKey(
      {
        ciphertextB64: row.ciphertext_b64,
        ivB64: row.iv_b64,
        authTagB64: row.auth_tag_b64,
        keyVersion: row.key_version,
      },
      row.id,
      this.ring,
    );
    return {
      apiKey,
      keyId: row.id,
      keyVersion: row.key_version,
      keyFingerprint: row.key_fingerprint,
      enabled: true,
    };
  }

  async reencryptAll(targetRing: CloudMasterKeyRing): Promise<number> {
    const candidates = await this.pool.query<{
      id: string;
      ciphertext_b64: string;
      iv_b64: string;
      auth_tag_b64: string;
      key_version: number;
    }>(
      `SELECT id, ciphertext_b64, iv_b64, auth_tag_b64, key_version
       FROM maas_sub_keys WHERE key_version <> $1 ORDER BY id ASC`,
      [targetRing.currentVersion],
    );
    for (const row of candidates.rows) {
      if (!this.ring.keys.has(row.key_version)) {
        throw new Error(`Missing source master key version ${row.key_version}`);
      }
    }
    let updated = 0;
    for (const row of candidates.rows) {
      // Short per-row conditional update avoids multi-row lock cycles with concurrent rotate().
      const plaintext = decryptSubKey(
        {
          ciphertextB64: row.ciphertext_b64,
          ivB64: row.iv_b64,
          authTagB64: row.auth_tag_b64,
          keyVersion: row.key_version,
        },
        row.id,
        this.ring,
      );
      const reencrypted = encryptSubKey(plaintext, row.id, targetRing);
      const res = await this.pool.query(
        `UPDATE maas_sub_keys
         SET ciphertext_b64 = $3, iv_b64 = $4, auth_tag_b64 = $5, key_version = $6
         WHERE id = $1 AND key_version = $2`,
        [row.id, row.key_version, reencrypted.ciphertextB64, reencrypted.ivB64, reencrypted.authTagB64, reencrypted.keyVersion],
      );
      if (res.rowCount && res.rowCount > 0) updated += 1;
    }
    return updated;
  }

  async stats(): Promise<SubKeyStats> {
    const res = await this.pool.query<{ status: SubKeyStatus; count: string }>(
      'SELECT status, count(*) AS count FROM maas_sub_keys GROUP BY status',
    );
    const out: SubKeyStats = { available: 0, assigned: 0, draining: 0, disabled: 0 };
    for (const row of res.rows) {
      out[row.status] = Number(row.count);
    }
    return out;
  }
}
