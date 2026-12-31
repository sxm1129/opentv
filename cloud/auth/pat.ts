import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PgPool } from '../db.ts';
import type { CloudWorkspaceRole } from '../route-policy.ts';

export const PAT_PREFIX = 'otv_pat_';
export const PAT_DISPLAY_PREFIX_LEN = 14;
export const DEFAULT_PAT_EXPIRY_DAYS = 90;
export const MAX_PAT_EXPIRY_DAYS = 365;
export const MAX_PAT_LABEL_LENGTH = 64;

const PAT_FORMAT_RE = /^otv_pat_[A-Za-z0-9_-]{43}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const ALLOWED_PAT_SCOPES: ReadonlySet<string> = new Set([
  'mcp:read',
  'mcp:write',
  'mcp:execute',
]);

export const DEFAULT_PAT_SCOPES: readonly string[] = [
  'mcp:read',
  'mcp:write',
  'mcp:execute',
];

export class PatError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PatError';
    this.status = status;
    this.code = code;
  }
}

export interface GeneratedPatToken {
  rawToken: string;
  tokenPrefix: string;
  tokenSha256: string;
}

export interface WorkspacePatSummary {
  id: string;
  workspaceId: string;
  createdBy: string;
  label: string;
  tokenPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreatedWorkspacePat extends WorkspacePatSummary {
  token: string;
}

export interface VerifiedWorkspacePat {
  patId: string;
  workspaceId: string;
  userId: string;
  role: CloudWorkspaceRole;
  scopes: string[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeScopes(raw: readonly string[] | undefined): string[] {
  const source = raw ?? DEFAULT_PAT_SCOPES;
  if (!Array.isArray(source) || source.length === 0) {
    throw new PatError(400, 'INVALID_PAT_SCOPES', 'At least one PAT scope is required');
  }
  const unique = new Set<string>();
  for (const item of source) {
    if (typeof item !== 'string') {
      throw new PatError(400, 'INVALID_PAT_SCOPES', 'PAT scopes must be strings');
    }
    const scope = item.trim();
    if (!ALLOWED_PAT_SCOPES.has(scope)) {
      throw new PatError(400, 'INVALID_PAT_SCOPES', `Unsupported PAT scope: ${scope}`);
    }
    unique.add(scope);
  }
  return [...unique];
}

function normalizeExpiry(expiresInDays: number | undefined): Date {
  const days = expiresInDays ?? DEFAULT_PAT_EXPIRY_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_PAT_EXPIRY_DAYS) {
    throw new PatError(
      400,
      'INVALID_PAT_EXPIRY',
      `expiresInDays must be an integer between 1 and ${MAX_PAT_EXPIRY_DAYS}`,
    );
  }
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

export function generatePatToken(): GeneratedPatToken {
  const rawToken = `${PAT_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    rawToken,
    tokenPrefix: rawToken.slice(0, PAT_DISPLAY_PREFIX_LEN),
    tokenSha256: sha256Hex(rawToken),
  };
}

interface PatRow {
  id: string;
  workspace_id: string;
  created_by: string;
  label: string;
  token_prefix: string;
  scopes: string[];
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

function toSummary(row: PatRow): WorkspacePatSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    createdBy: row.created_by,
    label: row.label,
    tokenPrefix: row.token_prefix,
    scopes: [...row.scopes],
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createWorkspacePat(
  pool: PgPool,
  input: {
    workspaceId: string;
    createdBy: string;
    label: string;
    scopes?: readonly string[];
    expiresInDays?: number;
  },
): Promise<CreatedWorkspacePat> {
  const workspaceId = input.workspaceId.trim();
  const createdBy = input.createdBy.trim();
  const label = input.label.trim();
  if (!workspaceId || !createdBy) {
    throw new PatError(400, 'INVALID_PAT_OWNER', 'workspaceId and createdBy are required');
  }
  if (!label || label.length > MAX_PAT_LABEL_LENGTH) {
    throw new PatError(
      400,
      'INVALID_PAT_LABEL',
      `label must be between 1 and ${MAX_PAT_LABEL_LENGTH} characters`,
    );
  }
  const scopes = normalizeScopes(input.scopes);
  const expiresAt = normalizeExpiry(input.expiresInDays);
  const generated = generatePatToken();
  const patId = `pat_${randomBytes(8).toString('hex')}`;

  const res = await pool.query<PatRow>(
    `INSERT INTO workspace_pat_tokens (
       id, workspace_id, created_by, label, token_prefix, token_sha256, scopes, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8)
     RETURNING id, workspace_id, created_by, label, token_prefix, scopes,
               expires_at, revoked_at, last_used_at, created_at`,
    [patId, workspaceId, createdBy, label, generated.tokenPrefix, generated.tokenSha256, scopes, expiresAt],
  );
  const row = res.rows[0];
  if (!row) {
    throw new PatError(500, 'PAT_CREATE_FAILED', 'Failed to persist workspace PAT');
  }
  return { ...toSummary(row), token: generated.rawToken };
}

export async function listWorkspacePats(
  pool: PgPool,
  workspaceId: string,
): Promise<WorkspacePatSummary[]> {
  const res = await pool.query<PatRow>(
    `SELECT id, workspace_id, created_by, label, token_prefix, scopes,
            expires_at, revoked_at, last_used_at, created_at
     FROM workspace_pat_tokens
     WHERE workspace_id = $1
     ORDER BY created_at DESC, id DESC`,
    [workspaceId],
  );
  return res.rows.map(toSummary);
}

export async function revokeWorkspacePat(
  pool: PgPool,
  workspaceId: string,
  patId: string,
): Promise<{ ok: true; id: string; revokedAt: string } | { ok: false }> {
  const res = await pool.query<{ id: string; revoked_at: Date }>(
    `UPDATE workspace_pat_tokens
     SET revoked_at = COALESCE(revoked_at, now())
     WHERE workspace_id = $1 AND id = $2
     RETURNING id, revoked_at`,
    [workspaceId, patId],
  );
  const row = res.rows[0];
  if (!row) return { ok: false };
  return { ok: true, id: row.id, revokedAt: row.revoked_at.toISOString() };
}

export async function verifyWorkspacePat(
  pool: PgPool,
  rawToken: string | undefined | null,
): Promise<VerifiedWorkspacePat | undefined> {
  if (typeof rawToken !== 'string' || !PAT_FORMAT_RE.test(rawToken)) {
    return undefined;
  }
  const providedHex = sha256Hex(rawToken);
  const res = await pool.query<{
    id: string;
    workspace_id: string;
    created_by: string;
    token_sha256: string;
    scopes: string[];
    expires_at: Date | null;
    revoked_at: Date | null;
    role: CloudWorkspaceRole;
  }>(
    `SELECT p.id, p.workspace_id, p.created_by, p.token_sha256, p.scopes,
            p.expires_at, p.revoked_at, m.role
     FROM workspace_pat_tokens p
     JOIN workspaces w ON w.id = p.workspace_id
     JOIN users u ON u.id = p.created_by
     JOIN workspace_members m ON m.workspace_id = p.workspace_id AND m.user_id = p.created_by
     WHERE p.token_sha256 = $1
       AND w.status = 'active'
       AND u.status = 'active'
     LIMIT 1`,
    [providedHex],
  );
  const row = res.rows[0];
  if (!row || !SHA256_HEX_RE.test(row.token_sha256)) return undefined;
  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(row.token_sha256, 'hex');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return undefined;
  }
  if (row.revoked_at !== null) return undefined;
  if (row.expires_at !== null && row.expires_at.getTime() <= Date.now()) return undefined;

  const touch = await pool.query(
    `UPDATE workspace_pat_tokens
     SET last_used_at = now()
     WHERE id = $1
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())`,
    [row.id],
  );
  if (touch.rowCount !== 1) return undefined;

  return {
    patId: row.id,
    workspaceId: row.workspace_id,
    userId: row.created_by,
    role: row.role,
    scopes: [...row.scopes],
  };
}
