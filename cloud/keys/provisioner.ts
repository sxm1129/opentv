import { createHash } from 'node:crypto';
import { aiapbotAccountHash } from '../../server/providers/aiapbot.ts';
import type { CloudTenantCredential } from '../../server/cloud-contracts.ts';
import type { CloudMasterKeyRing } from '../config.ts';
import type { Queryable } from '../db.ts';
import { encryptSubKey, formatKeyHint } from './crypto.ts';
import {
  KeyPoolError,
  type MaasSubKeyProvisioner,
  type PooledSubKeyProvisioner,
  type SubKeyRecord,
  type SubKeyStats,
} from './pool.ts';

export const MASTER_POOL_KEY_ID = 'master_pool';
const MASTER_POOL_ANCHOR_PLAINTEXT = '__master_pool_anchor__';

/**
 * Deterministic per-workspace maas_sub_keys.id for MasterKeyPoolProvisioner FK anchors.
 * Keeps maas_sub_keys(id PRIMARY KEY), key_fingerprint UNIQUE, and charge_operations FK 100% intact.
 */
export function masterPoolAnchorKeyId(workspaceId: string): string {
  const hash = createHash('sha256').update(workspaceId, 'utf8').digest('hex').slice(0, 24);
  return `${MASTER_POOL_KEY_ID}:${hash}`;
}

/**
 * Idempotently ensure a per-workspace disabled sentinel row exists in maas_sub_keys
 * so charge_operations(workspace_id, key_id) FK succeeds in master-key mode without
 * affecting pooled claim/rotate/recovery queries or idx_maas_keys_active_ws.
 */
export async function ensureMasterPoolAnchorRow(
  pool: Queryable,
  workspaceId: string,
  ring?: CloudMasterKeyRing,
): Promise<string> {
  const wsId = workspaceId.trim();
  if (!wsId) {
    throw new KeyPoolError(400, 'INVALID_WORKSPACE_ID', 'workspaceId is required for master pool anchor');
  }
  const anchorId = masterPoolAnchorKeyId(wsId);
  const fingerprint = `${MASTER_POOL_KEY_ID}:${createHash('sha256').update(wsId, 'utf8').digest('hex')}`;
  const encrypted = ring ? encryptSubKey(MASTER_POOL_ANCHOR_PLAINTEXT, anchorId, ring) : undefined;
  await pool.query(
    `INSERT INTO maas_sub_keys (
       id, key_fingerprint, key_hint, ciphertext_b64, iv_b64, auth_tag_b64,
       key_version, status, workspace_id, last_error
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'disabled', $8, 'master_pool_anchor')
     ON CONFLICT DO NOTHING`,
    [
      anchorId,
      fingerprint,
      MASTER_POOL_KEY_ID,
      encrypted?.ciphertextB64 ?? '',
      encrypted?.ivB64 ?? '',
      encrypted?.authTagB64 ?? '',
      encrypted?.keyVersion ?? 1,
      wsId,
    ],
  );
  return anchorId;
}

export interface CloudKeyProvisioner extends MaasSubKeyProvisioner {
  readonly mode: 'pooled' | 'master';
  getCredential(workspaceId: string): Promise<CloudTenantCredential | undefined>;
  getAssignedCredential(workspaceId: string): Promise<CloudTenantCredential | undefined>;
  getRecoveryCredential(workspaceId: string, accountHash: string): Promise<CloudTenantCredential | undefined>;
  stats(): Promise<SubKeyStats>;
}

export interface MasterKeyPoolProvisionerOptions {
  apiKey: string;
  keyVersion?: number;
  now?: () => Date;
}

/**
 * Wrap an existing PooledSubKeyProvisioner as a CloudKeyProvisioner without modifying pool.ts.
 */
export function wrapPooledKeyProvisioner(pooled: PooledSubKeyProvisioner): CloudKeyProvisioner {
  return {
    mode: 'pooled',
    claim: (workspaceId) => pooled.claim(workspaceId),
    rotate: (workspaceId) => pooled.rotate(workspaceId),
    disable: (keyId, reason) => pooled.disable(keyId, reason),
    getCredential: (workspaceId) => pooled.getAssignedCredential(workspaceId),
    getAssignedCredential: (workspaceId) => pooled.getAssignedCredential(workspaceId),
    getRecoveryCredential: (workspaceId, accountHash) => pooled.getRecoveryCredential(workspaceId, accountHash),
    stats: () => pooled.stats(),
  };
}

/**
 * Single-enterprise-key provisioner for deployments sharing one upstream master API key.
 * All workspace assignments and recoveries return keyId='master_pool' and never hit 503 KEY_POOL_EMPTY.
 * Note: charge_operations.key_id references maas_sub_keys(workspace_id, id) in migration 001;
 * gateway wiring using master mode must ensure a matching row exists or adjust that FK in a migration.
 */
export class MasterKeyPoolProvisioner implements CloudKeyProvisioner {
  readonly mode = 'master' as const;
  private readonly apiKey: string;
  private readonly keyVersion: number;
  private readonly keyFingerprint: string;
  private readonly keyHint: string;
  private readonly createdAtIso: string;
  private readonly now: () => Date;

  constructor(options: MasterKeyPoolProvisionerOptions) {
    const trimmed = options.apiKey.trim();
    if (!trimmed) {
      throw new KeyPoolError(503, 'MASTER_KEY_NOT_CONFIGURED', 'Master pool API key is not configured');
    }
    const version = options.keyVersion ?? 1;
    if (!Number.isInteger(version) || version < 1) {
      throw new KeyPoolError(400, 'INVALID_KEY_VERSION', 'Master key version must be a positive integer');
    }
    this.apiKey = trimmed;
    this.keyVersion = version;
    this.keyFingerprint = aiapbotAccountHash(trimmed);
    this.keyHint = formatKeyHint(trimmed);
    this.now = options.now ?? (() => new Date());
    this.createdAtIso = this.now().toISOString();
  }

  private buildRecord(workspaceId: string): SubKeyRecord {
    const ts = this.now().toISOString();
    return {
      id: MASTER_POOL_KEY_ID,
      keyFingerprint: this.keyFingerprint,
      keyHint: this.keyHint,
      keyVersion: this.keyVersion,
      status: 'assigned',
      workspaceId,
      assignedAt: ts,
      createdAt: this.createdAtIso,
    };
  }

  private buildCredential(): CloudTenantCredential {
    return {
      apiKey: this.apiKey,
      keyId: MASTER_POOL_KEY_ID,
      keyVersion: this.keyVersion,
      keyFingerprint: this.keyFingerprint,
      enabled: true,
    };
  }

  async claim(workspaceId: string): Promise<SubKeyRecord> {
    return this.buildRecord(workspaceId);
  }

  async rotate(workspaceId: string): Promise<{ oldKeyId: string | null; newKey: SubKeyRecord }> {
    return {
      oldKeyId: MASTER_POOL_KEY_ID,
      newKey: this.buildRecord(workspaceId),
    };
  }

  async disable(_keyId: string, _reason?: string): Promise<boolean> {
    return false;
  }

  async getCredential(_workspaceId: string): Promise<CloudTenantCredential> {
    return this.buildCredential();
  }

  async getAssignedCredential(_workspaceId: string): Promise<CloudTenantCredential> {
    return this.buildCredential();
  }

  async getRecoveryCredential(_workspaceId: string, _accountHash: string): Promise<CloudTenantCredential> {
    return this.buildCredential();
  }

  async stats(): Promise<SubKeyStats> {
    return { available: 1, assigned: 1, draining: 0, disabled: 0 };
  }
}
