import { createHmac } from 'node:crypto';
import type {
  CompliancePolicyKind,
  ModerationDecision,
  ModerationStage,
} from '../../shared/compliance-policy.ts';
import type { Queryable } from '../db.ts';

const VALID_POLICY_KINDS = new Set<CompliancePolicyKind>([
  'tos',
  'privacy',
  'no_watermark_undertaking',
]);

const VALID_MODERATION_STAGES = new Set<ModerationStage>([
  'pre_submit',
  'post_output',
  'export',
]);

const VALID_MODERATION_DECISIONS = new Set<ModerationDecision>([
  'allow',
  'block',
  'review',
]);

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_FIELD_LEN = 128;

export interface ModerationRequest {
  workspaceId: string;
  userId: string;
  stage: ModerationStage;
  content: string;
  contentType?: 'prompt' | 'script' | 'image_url' | 'video_url' | 'export_metadata';
  requestId?: string;
}

export interface ModerationVerdict {
  decision: ModerationDecision;
  category?: string;
  provider?: string;
}

export interface ModerationAdapter {
  readonly providerName: string;
  moderate(input: ModerationRequest): Promise<ModerationVerdict>;
}

export interface PreSubmitModerationInput {
  workspaceId: string;
  userId: string;
  content: string;
  contentType?: 'prompt' | 'script' | 'image_url' | 'video_url' | 'export_metadata';
  requestId?: string;
  stage?: ModerationStage;
}

export interface PreSubmitModerationResult {
  allowed: boolean;
  billable: boolean;
  decision: ModerationDecision;
  category: string;
  provider: string;
  logId: string;
}

export interface RecordPolicyConsentInput {
  userId: string;
  policyKind: CompliancePolicyKind;
  policyVersion: string;
  ipHash: string;
}

export interface PolicyConsentRecord {
  id: string;
  userId: string;
  policyKind: CompliancePolicyKind;
  policyVersion: string;
  acceptedAt: string;
  ipHash: string;
}

function normalizeBoundedText(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_FIELD_LEN);
}

function defaultCategoryForDecision(decision: ModerationDecision): string {
  if (decision === 'allow') return 'clean';
  if (decision === 'review') return 'manual_review';
  return 'policy_violation';
}

export function hashComplianceIp(ip: string, pepper: string): string {
  const normalizedPepper = pepper.trim();
  if (!normalizedPepper) {
    throw new Error('Compliance IP hash pepper must be non-empty.');
  }
  const normalizedIp = ip.trim().toLowerCase();
  if (!normalizedIp) {
    throw new Error('Client IP must be non-empty for compliance hashing.');
  }
  return createHmac('sha256', normalizedPepper).update(normalizedIp, 'utf8').digest('hex');
}

export async function runPreSubmitModeration(
  pool: Queryable,
  adapter: ModerationAdapter | null | undefined,
  input: PreSubmitModerationInput,
): Promise<PreSubmitModerationResult> {
  const workspaceId = input.workspaceId.trim();
  const userId = input.userId.trim();
  if (!workspaceId || !userId) {
    throw new Error('workspaceId and userId are required for moderation.');
  }
  const stage: ModerationStage = input.stage ?? 'pre_submit';
  if (!VALID_MODERATION_STAGES.has(stage)) {
    throw new Error(`Unsupported moderation stage: ${String(stage)}`);
  }
  const requestId = input.requestId?.trim() ? input.requestId.trim().slice(0, MAX_FIELD_LEN) : null;

  let decision: ModerationDecision = 'block';
  let category = 'adapter_unavailable';
  let provider = normalizeBoundedText(adapter?.providerName, 'unconfigured');

  if (adapter && typeof adapter.moderate === 'function') {
    try {
      const verdict = await adapter.moderate({
        workspaceId,
        userId,
        stage,
        content: input.content,
        contentType: input.contentType,
        requestId: requestId ?? undefined,
      });
      provider = normalizeBoundedText(verdict?.provider, provider);
      if (verdict && VALID_MODERATION_DECISIONS.has(verdict.decision)) {
        decision = verdict.decision;
        category = normalizeBoundedText(verdict.category, defaultCategoryForDecision(decision));
      } else {
        decision = 'block';
        category = 'invalid_verdict';
      }
    } catch {
      decision = 'block';
      category = 'adapter_error';
    }
  }

  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO content_moderation_logs
      (workspace_id, user_id, stage, provider, decision, category, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [workspaceId, userId, stage, provider, decision, category, requestId],
  );
  const logId = inserted.rows[0]?.id;
  if (!logId) {
    throw new Error('Failed to record content moderation receipt.');
  }

  const allowed = decision === 'allow';
  return {
    allowed,
    billable: allowed,
    decision,
    category,
    provider,
    logId,
  };
}

export async function recordPolicyConsent(
  pool: Queryable,
  input: RecordPolicyConsentInput,
): Promise<PolicyConsentRecord> {
  const userId = input.userId.trim();
  const policyVersion = input.policyVersion.trim();
  const ipHash = input.ipHash.trim().toLowerCase();

  if (!userId) {
    throw new Error('userId is required to record policy consent.');
  }
  if (!VALID_POLICY_KINDS.has(input.policyKind)) {
    throw new Error(`Unsupported policy kind: ${String(input.policyKind)}`);
  }
  if (!policyVersion) {
    throw new Error('policyVersion is required to record policy consent.');
  }
  if (!HEX_SHA256_RE.test(ipHash)) {
    throw new Error('ipHash must be a 64-character hexadecimal SHA-256 HMAC digest.');
  }

  const result = await pool.query<{
    id: string;
    user_id: string;
    policy_kind: CompliancePolicyKind;
    policy_version: string;
    accepted_at: Date | string;
    ip_hash: string;
  }>(
    `INSERT INTO compliance_consents (user_id, policy_kind, policy_version, ip_hash)
     VALUES ($1, $2, $3, $4)
     RETURNING id, user_id, policy_kind, policy_version, accepted_at, ip_hash`,
    [userId, input.policyKind, policyVersion, ipHash],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('Failed to record compliance consent.');
  }
  return {
    id: row.id,
    userId: row.user_id,
    policyKind: row.policy_kind,
    policyVersion: row.policy_version,
    acceptedAt: row.accepted_at instanceof Date ? row.accepted_at.toISOString() : String(row.accepted_at),
    ipHash: row.ip_hash,
  };
}

export async function hasSignedNoWatermarkUndertaking(
  pool: Queryable,
  userId: string,
  requiredPolicyVersion?: string,
): Promise<boolean> {
  const trimmedUserId = userId.trim();
  if (!trimmedUserId) return false;
  const version = requiredPolicyVersion?.trim();
  const result = version
    ? await pool.query<{ exists_flag: number }>(
        `SELECT 1 AS exists_flag
         FROM compliance_consents
         WHERE user_id = $1
           AND policy_kind = 'no_watermark_undertaking'
           AND policy_version = $2
         LIMIT 1`,
        [trimmedUserId, version],
      )
    : await pool.query<{ exists_flag: number }>(
        `SELECT 1 AS exists_flag
         FROM compliance_consents
         WHERE user_id = $1
           AND policy_kind = 'no_watermark_undertaking'
         LIMIT 1`,
        [trimmedUserId],
      );
  return (result.rowCount ?? result.rows.length) > 0;
}
