import { aiapbotAccountHash } from '../../server/providers/aiapbot.ts';
import type { CloudTenantCredential } from '../../server/cloud-contracts.ts';
import { formatKeyHint } from './crypto.ts';
import {
  KeyPoolError,
  type MaasSubKeyProvisioner,
  type PooledSubKeyProvisioner,
  type SubKeyRecord,
  type SubKeyStats,
} from './pool.ts';

export const MASTER_POOL_KEY_ID = 'master_pool';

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
