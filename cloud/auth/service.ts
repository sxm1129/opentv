import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CloudMasterKeyRing } from '../config.ts';
import { type PgPool, withTransaction } from '../db.ts';
import { ensureMasterPoolAnchorRow } from '../keys/provisioner.ts';
import type { CloudLogger } from '../logger.ts';
import { getAuthDictionary, type AuthLocale } from './pages.ts';
import type { EmailSender } from './smtp.ts';

export type OtpPurpose = 'signup' | 'login' | 'reset_password';

export interface CloudAuthSession {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  workspaceId: string;
  workspaceName: string;
  workspaceKind: 'personal' | 'team';
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  csrfToken: string;
  expiresAt: string;
}

export class CloudAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CloudAuthError';
    this.status = status;
    this.code = code;
  }
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_COOLDOWN_SEC = 60;
const OTP_IP_PER_MIN = 3;
const OTP_IP_PER_HOUR = 15;
const LOGIN_LOCKOUT_THRESHOLD = 5;
const LOGIN_LOCKOUT_BASE_SEC = 30;
const LOGIN_LOCKOUT_MAX_SEC = 900;
const OTP_EMAIL_RE = /^[^@\s<>\u0000-\u001f\u007f]+@[^@\s<>\u0000-\u001f\u007f]+\.[^@\s<>\u0000-\u001f\u007f]+$/;
const MAX_PASSWORD_LENGTH = 256;
const NOTIFY_SESSION_BATCH_SIZE = 200;

function isValidEmail(email: string): boolean {
  return email.length <= 254 && OTP_EMAIL_RE.test(email);
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashInviteCode(code: string): string {
  return sha256Hex(code.trim().toUpperCase());
}

function hashOtp(email: string, purpose: OtpPurpose, code: string, pepper: string): string {
  return sha256Hex(`${normalizeEmail(email)}:${purpose}:${code.trim()}:${pepper}`);
}

export function deriveScrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await deriveScrypt(password, salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

let dummyPasswordHashPromise: Promise<string> | undefined;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = hashPassword('opentv-dummy-timing-guard').catch((error) => {
      dummyPasswordHashPromise = undefined;
      throw error;
    });
  }
  return dummyPasswordHashPromise;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return false;
  const actual = await deriveScrypt(password, salt);
  return timingSafeEqual(actual, expected);
}

export function sessionCookieName(publicOrigin: string): string {
  return publicOrigin.startsWith('https://') ? '__Host-opentv_sid' : 'opentv_sid';
}

export function buildSessionCookie(rawToken: string, publicOrigin: string, maxAgeSec = Math.floor(SESSION_TTL_MS / 1000)): string {
  const name = sessionCookieName(publicOrigin);
  const secure = publicOrigin.startsWith('https://') ? '; Secure' : '';
  return `${name}=${rawToken}; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function buildClearSessionCookie(publicOrigin: string): string {
  return buildSessionCookie('', publicOrigin, 0);
}

export function readSessionTokenFromCookie(cookieHeader: string | null | undefined, publicOrigin: string): string | undefined {
  if (!cookieHeader) return undefined;
  const target = sessionCookieName(publicOrigin);
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === target) {
      const value = part.slice(idx + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

export function generateCsrfToken(): string {
  return randomBytes(24).toString('base64url');
}

export function verifyCsrfToken(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class CloudAuthService {
  private readonly pool: PgPool;
  private readonly otpPepper: string;
  private readonly publicOrigin: string;
  private readonly sendEmail: EmailSender;
  private readonly logger?: CloudLogger;
  private readonly keyPoolMode: 'pooled' | 'master';
  private readonly masterKeyRing?: CloudMasterKeyRing;

  constructor(options: {
    pool: PgPool; otpPepper: string; publicOrigin: string; sendEmail: EmailSender;
    logger?: CloudLogger; keyPoolMode?: 'pooled' | 'master'; masterKeyRing?: CloudMasterKeyRing;
  }) {
    this.pool = options.pool; this.otpPepper = options.otpPepper; this.publicOrigin = options.publicOrigin;
    this.sendEmail = options.sendEmail; this.logger = options.logger;
    this.keyPoolMode = options.keyPoolMode ?? 'pooled'; this.masterKeyRing = options.masterKeyRing;
  }

  async requestOtp(input: {
    email: string;
    purpose: OtpPurpose;
    inviteCode?: string;
    requesterIp?: string;
    locale?: AuthLocale;
  }): Promise<void> {
    const email = normalizeEmail(input.email);
    if (!isValidEmail(email)) {
      throw new CloudAuthError(400, 'INVALID_EMAIL', 'Invalid email address');
    }
    if (input.purpose === 'signup') {
      const rawInvite = input.inviteCode?.trim() ?? '';
      if (!rawInvite) {
        throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid, expired, or already used');
      }
      const inviteCheck = await this.pool.query<{ ok: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM invite_codes
          WHERE code_sha256 = $1
            AND revoked_at IS NULL
            AND target_ws_id IS NULL
            AND (expires_at IS NULL OR expires_at > now())
            AND used_count < max_uses
        ) AS ok`,
        [hashInviteCode(rawInvite)],
      );
      if (!inviteCheck.rows[0]?.ok) {
        throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid, expired, or already used');
      }
    }
    let shouldSend = true;
    if (input.purpose === 'reset_password') {
      const exists = await this.pool.query<{ ok: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM users WHERE email = $1 AND status = 'active') AS ok`,
        [email],
      );
      if (!exists.rows[0]?.ok) {
        // Anti-enumeration: run identical locks, cooldown, and DB IP rate limits, but skip SMTP send.
        shouldSend = false;
      }
    }
    const ip = input.requesterIp?.trim() || null;
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = shouldSend ? hashOtp(email, input.purpose, code, this.otpPepper) : sha256Hex(randomBytes(32).toString('hex'));
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    const otpId = await withTransaction(this.pool, async (client) => {
      // Deterministic advisory lock order prevents concurrent cooldown & IP-limit bypasses.
      if (ip) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`otp_ip:${ip}`]);
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`otp_email:${email}:${input.purpose}`]);
      const cool = await client.query<{ recent: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM email_verifications
          WHERE email = $1 AND purpose = $2 AND delivery_failed = FALSE
            AND created_at > now() - ($3::int * interval '1 second')
        ) AS recent`,
        [email, input.purpose, OTP_COOLDOWN_SEC],
      );
      if (cool.rows[0]?.recent) {
        throw new CloudAuthError(429, 'OTP_COOLDOWN', 'Please wait before requesting another code');
      }
      if (ip) {
        const ipLimit = await client.query<{ per_min: string; per_hour: string }>(
          `SELECT
            count(*) FILTER (WHERE created_at > now() - interval '1 minute') AS per_min,
            count(*) FILTER (WHERE created_at > now() - interval '1 hour') AS per_hour
           FROM email_verifications
           WHERE requester_ip = $1 AND delivery_failed = FALSE`,
          [ip],
        );
        const perMin = Number(ipLimit.rows[0]?.per_min ?? '0');
        const perHour = Number(ipLimit.rows[0]?.per_hour ?? '0');
        if (perMin >= OTP_IP_PER_MIN || perHour >= OTP_IP_PER_HOUR) {
          throw new CloudAuthError(429, 'OTP_RATE_LIMIT', 'Too many verification code requests');
        }
      }
      await client.query(
        `UPDATE email_verifications SET consumed_at = now()
         WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL`,
        [email, input.purpose],
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO email_verifications (email, purpose, code_sha256, requester_ip, expires_at, consumed_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [email, input.purpose, codeHash, ip, expiresAt, shouldSend ? null : new Date()],
      );
      return inserted.rows[0]?.id;
    });

    if (!shouldSend) return;
    const dict = getAuthDictionary(input.locale ?? 'en');
    try {
      await this.sendEmail({
        to: email,
        subject: dict.otpSubject,
        text: `${dict.otpBodyPrefix}${code}${dict.otpBodySuffix}`,
      });
    } catch (error) {
      if (otpId !== undefined) {
        await this.pool.query(
          `UPDATE email_verifications
           SET delivery_failed = TRUE, consumed_at = COALESCE(consumed_at, now())
           WHERE id = $1`,
          [otpId],
        ).catch((markErr: unknown) => {
          const codeField = markErr && typeof markErr === 'object' && 'code' in markErr
            ? (markErr as { code?: unknown }).code
            : undefined;
          this.logger?.error({
            event: 'OTP_DELIVERY_FAILURE_MARK_FAILED',
            errorCategory: typeof codeField === 'string' ? codeField : 'db_update_error',
          });
        });
      }
      throw error;
    }
  }

  private async verifyAndConsumeOtp(email: string, purpose: OtpPurpose, otpCode: string): Promise<number> {
    return withTransaction(this.pool, async (client) => {
      // Row-level FOR UPDATE serializes parallel guesses against the 5-attempt cap.
      const latest = await client.query<{ id: string; code_sha256: string; attempts: number }>(
        `SELECT id, code_sha256, attempts FROM email_verifications
         WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [email, purpose],
      );
      const row = latest.rows[0];
      if (!row || row.attempts >= OTP_MAX_ATTEMPTS) {
        throw new CloudAuthError(400, 'INVALID_OTP', 'Invalid or expired verification code');
      }
      const candidateHash = hashOtp(email, purpose, otpCode, this.otpPepper);
      const ok = timingSafeEqual(Buffer.from(row.code_sha256, 'hex'), Buffer.from(candidateHash, 'hex'));
      if (!ok) {
        await client.query(
          `UPDATE email_verifications
           SET attempts = attempts + 1,
               consumed_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE consumed_at END
           WHERE id = $1`,
          [row.id, OTP_MAX_ATTEMPTS],
        );
        // Commit attempt increment outside the error path so rollback never erases failed guesses.
        return -1;
      }
      return Number(row.id);
    }).then((id) => {
      if (id < 0) throw new CloudAuthError(400, 'INVALID_OTP', 'Invalid or expired verification code');
      return id;
    });
  }

  async signupWithInvite(input: {
    email: string;
    password: string;
    displayName: string;
    inviteCode: string;
    otpCode: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ session: CloudAuthSession; rawToken: string; cookie: string }> {
    const email = normalizeEmail(input.email);
    if (!isValidEmail(email)) {
      throw new CloudAuthError(400, 'INVALID_EMAIL', 'Invalid email address');
    }
    if (input.password.length < 10 || input.password.length > MAX_PASSWORD_LENGTH) {
      throw new CloudAuthError(400, 'WEAK_PASSWORD', 'Password must be between 10 and 256 characters');
    }
    const displayName = input.displayName.trim().slice(0, 64) || email.split('@')[0];
    const otpId = await this.verifyAndConsumeOtp(email, 'signup', input.otpCode);
    const passwordHash = await hashPassword(input.password);
    const inviteHash = hashInviteCode(input.inviteCode);
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const userId = `usr_${randomBytes(8).toString('hex')}`;
    const workspaceId = `ws_${randomBytes(8).toString('hex')}`;
    const sessionId = `sid_${randomBytes(8).toString('hex')}`;
    const csrfToken = generateCsrfToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    const claimSubKey = async (client: Parameters<Parameters<typeof withTransaction>[1]>[0]) => {
      const first = await client.query<{ id: string }>(
        `SELECT id FROM maas_sub_keys WHERE status = 'available'
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      if (first.rows[0]) return first.rows[0].id;
      await delay(50);
      const retry = await client.query<{ id: string }>(
        `SELECT id FROM maas_sub_keys WHERE status = 'available'
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      return retry.rows[0]?.id;
    };

    try {
      const workspaceName = `${displayName} Workspace`;
      await withTransaction(this.pool, async (client) => {
        const otpConsumed = await client.query<{ id: string }>(
          `UPDATE email_verifications SET consumed_at = now()
           WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < $2
           RETURNING id`,
          [otpId, OTP_MAX_ATTEMPTS],
        );
        if (!otpConsumed.rows[0]) {
          throw new CloudAuthError(400, 'INVALID_OTP', 'Invalid or expired verification code');
        }
        const invite = await client.query<{ grant_micro: string; daily_limit_micro: string }>(
          `UPDATE invite_codes
           SET used_count = used_count + 1
           WHERE code_sha256 = $1
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > now())
             AND used_count < max_uses
             AND target_ws_id IS NULL
           RETURNING grant_micro, daily_limit_micro`,
          [inviteHash],
        );
        const inviteRow = invite.rows[0];
        if (!inviteRow) {
          throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid, expired, or used');
        }
        const keyId = this.keyPoolMode === 'master' ? undefined : await claimSubKey(client);
        if (this.keyPoolMode !== 'master' && !keyId) {
          this.logger?.error({ event: 'KEY_POOL_EMPTY', errorCategory: 'key_pool_empty' });
          throw new CloudAuthError(503, 'INVITE_KEY_POOL_EMPTY', 'No available MaaS sub-keys');
        }
        await client.query(
          `INSERT INTO users (id, email, password_hash, display_name, status)
           VALUES ($1, $2, $3, $4, 'active')`,
          [userId, email, passwordHash, displayName],
        );
        await client.query(
          `INSERT INTO workspaces (id, slug, name, kind, owner_user_id, status)
           VALUES ($1, $2, $3, 'personal', $4, 'active')`,
          [workspaceId, workspaceId, workspaceName, userId],
        );
        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role)
           VALUES ($1, $2, 'owner')`,
          [workspaceId, userId],
        );
        await client.query('UPDATE users SET default_ws_id = $1 WHERE id = $2', [workspaceId, userId]);
        if (this.keyPoolMode === 'master') {
          await ensureMasterPoolAnchorRow(client, workspaceId, this.masterKeyRing);
        } else {
          const keyBind = await client.query<{ id: string }>(
            `UPDATE maas_sub_keys SET status = 'assigned', workspace_id = $1, assigned_at = now() WHERE id = $2 AND status = 'available' RETURNING id`,
            [workspaceId, keyId],
          );
          if (!keyBind.rows[0]) throw new CloudAuthError(503, 'INVITE_KEY_POOL_EMPTY', 'No available MaaS sub-keys');
        }
        const grantMicro = BigInt(inviteRow.grant_micro);
        const dailyLimitMicro = BigInt(inviteRow.daily_limit_micro);
        await client.query(
          `INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro)
           VALUES ($1, $2, 0, $3)`,
          [workspaceId, grantMicro.toString(), dailyLimitMicro.toString()],
        );
        if (grantMicro > 0n) {
          await client.query(
            `INSERT INTO quota_ledger (workspace_id, entry_type, delta_balance, delta_reserved, balance_after, idempotency_key, meta_json)
             VALUES ($1, 'GRANT', $2, 0, $2, $3, $4::jsonb)`,
            [workspaceId, grantMicro.toString(), `signup-grant:${workspaceId}`, JSON.stringify({ source: 'invite_signup' })],
          );
        }
        await client.query(
          `INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, ip_address, user_agent, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [sessionId, tokenHash, userId, workspaceId, csrfToken, input.ipAddress ?? null, input.userAgent?.slice(0, 256) ?? null, expiresAt],
        );
      });

      const session: CloudAuthSession = {
        sessionId,
        userId,
        email,
        displayName,
        workspaceId,
        workspaceName,
        workspaceKind: 'personal',
        role: 'owner',
        csrfToken,
        expiresAt: expiresAt.toISOString(),
      };
      return { session, rawToken, cookie: buildSessionCookie(rawToken, this.publicOrigin) };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === '23505') {
        throw new CloudAuthError(409, 'EMAIL_EXISTS', 'Email address is already registered');
      }
      throw error;
    }
  }

  private async recordLoginFailure(email: string): Promise<boolean> {
    const res = await this.pool.query<{ locked: boolean }>(
      `INSERT INTO auth_login_attempts (email, failures, locked_until, updated_at)
       VALUES ($1, 1, NULL, now())
       ON CONFLICT (email) DO UPDATE
       SET failures = auth_login_attempts.failures + 1,
           locked_until = CASE
             WHEN auth_login_attempts.failures + 1 >= $2
             THEN now() + (LEAST($4::int, ($3::bigint * (1::bigint << LEAST(auth_login_attempts.failures + 1 - $2, 10))))::int * interval '1 second')
             ELSE NULL
           END,
           updated_at = now()
       RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
      [email, LOGIN_LOCKOUT_THRESHOLD, LOGIN_LOCKOUT_BASE_SEC, LOGIN_LOCKOUT_MAX_SEC],
    );
    return Boolean(res.rows[0]?.locked);
  }

  async login(input: {
    email: string;
    password: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ session: CloudAuthSession; rawToken: string; cookie: string }> {
    const email = normalizeEmail(input.email);
    if (!email || email.length > 254) {
      throw new CloudAuthError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    const lockRes = await this.pool.query<{ locked: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM auth_login_attempts
         WHERE email = $1 AND locked_until IS NOT NULL AND locked_until > now()
       ) AS locked`,
      [email],
    );
    if (lockRes.rows[0]?.locked) {
      throw new CloudAuthError(429, 'RATE_LIMITED', 'Too many login attempts. Please try again later.');
    }
    const res = await this.pool.query<{
      id: string;
      email: string;
      password_hash: string;
      display_name: string;
      status: string;
      default_ws_id: string | null;
    }>(
      `SELECT id, email, password_hash, display_name, status, default_ws_id
       FROM users WHERE email = $1 LIMIT 1`,
      [email],
    );
    const user = res.rows[0];
    let passwordOk = false;
    if (input.password.length <= MAX_PASSWORD_LENGTH) {
      const targetHash = user && user.status === 'active'
        ? user.password_hash
        : await getDummyPasswordHash();
      passwordOk = await verifyPassword(input.password, targetHash);
    }
    if (!user || user.status !== 'active' || !passwordOk) {
      const locked = await this.recordLoginFailure(email);
      if (locked) {
        throw new CloudAuthError(429, 'RATE_LIMITED', 'Too many login attempts. Please try again later.');
      }
      throw new CloudAuthError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    const wsRes = await this.pool.query<{
      workspace_id: string;
      name: string;
      kind: 'personal' | 'team';
      role: 'owner' | 'admin' | 'editor' | 'viewer';
      status: string;
    }>(
      `SELECT m.workspace_id, w.name, w.kind, m.role, w.status
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = $1 AND w.status = 'active'
       ORDER BY (m.workspace_id = $2) DESC, m.joined_at ASC
       LIMIT 1`,
      [user.id, user.default_ws_id],
    );
    const ws = wsRes.rows[0];
    if (!ws) throw new CloudAuthError(403, 'WORKSPACE_FROZEN', 'No active workspace available');

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const sessionId = `sid_${randomBytes(8).toString('hex')}`;
    const csrfToken = generateCsrfToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [sessionId, tokenHash, user.id, ws.workspace_id, csrfToken, input.ipAddress ?? null, input.userAgent?.slice(0, 256) ?? null, expiresAt],
      );
      await client.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
      await client.query('DELETE FROM auth_login_attempts WHERE email = $1', [email]);
    });

    const session: CloudAuthSession = {
      sessionId,
      userId: user.id,
      email: user.email,
      displayName: user.display_name,
      workspaceId: ws.workspace_id,
      workspaceName: ws.name,
      workspaceKind: ws.kind,
      role: ws.role,
      csrfToken,
      expiresAt: expiresAt.toISOString(),
    };
    return { session, rawToken, cookie: buildSessionCookie(rawToken, this.publicOrigin) };
  }

  async getSessionByToken(rawToken: string | undefined): Promise<CloudAuthSession | undefined> {
    if (!rawToken) return undefined;
    const res = await this.pool.query<{
      session_id: string;
      user_id: string;
      email: string;
      display_name: string;
      workspace_id: string;
      workspace_name: string;
      workspace_kind: 'personal' | 'team';
      role: 'owner' | 'admin' | 'editor' | 'viewer';
      csrf_token: string;
      expires_at: Date;
    }>(
      `SELECT s.id AS session_id, u.id AS user_id, u.email, u.display_name,
              w.id AS workspace_id, w.name AS workspace_name, w.kind AS workspace_kind,
              m.role, s.csrf_token, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN workspaces w ON w.id = s.active_ws_id
       JOIN workspace_members m ON m.workspace_id = s.active_ws_id AND m.user_id = s.user_id
       WHERE s.token_sha256 = $1
         AND s.expires_at > now()
         AND u.status = 'active'
         AND w.status = 'active'
       LIMIT 1`,
      [sha256Hex(rawToken)],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      workspaceKind: row.workspace_kind,
      role: row.role,
      csrfToken: row.csrf_token,
      expiresAt: row.expires_at.toISOString(),
    };
  }

  async logout(rawToken: string | undefined): Promise<string> {
    if (rawToken) {
      await this.pool.query('DELETE FROM sessions WHERE token_sha256 = $1', [sha256Hex(rawToken)]);
    }
    return buildClearSessionCookie(this.publicOrigin);
  }

  async resetPassword(input: {
    email: string;
    otpCode: string;
    newPassword: string;
  }): Promise<{ userId: string; revokedSessions: string[] }> {
    const email = normalizeEmail(input.email);
    if (!isValidEmail(email)) {
      throw new CloudAuthError(400, 'INVALID_EMAIL', 'Invalid email address');
    }
    if (input.newPassword.length < 10 || input.newPassword.length > MAX_PASSWORD_LENGTH) {
      throw new CloudAuthError(400, 'WEAK_PASSWORD', 'Password must be between 10 and 256 characters');
    }
    const otpId = await this.verifyAndConsumeOtp(email, 'reset_password', input.otpCode);
    const passwordHash = await hashPassword(input.newPassword);
    return withTransaction(this.pool, async (client) => {
      const otpConsumed = await client.query<{ id: string }>(
        `UPDATE email_verifications SET consumed_at = now()
         WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < $2
         RETURNING id`,
        [otpId, OTP_MAX_ATTEMPTS],
      );
      if (!otpConsumed.rows[0]) {
        throw new CloudAuthError(400, 'INVALID_OTP', 'Invalid or expired verification code');
      }
      const userRes = await client.query<{ id: string }>(
        `UPDATE users SET password_hash = $1 WHERE email = $2 AND status = 'active' RETURNING id`,
        [passwordHash, email],
      );
      const userId = userRes.rows[0]?.id;
      if (!userId) {
        throw new CloudAuthError(400, 'INVALID_OTP', 'Invalid or expired verification code');
      }
      const del = await client.query<{ id: string }>(
        'DELETE FROM sessions WHERE user_id = $1 RETURNING id',
        [userId],
      );
      const sessionIds = del.rows.map((r) => r.id);
      if (sessionIds.length === 0) {
        await client.query(
          'SELECT pg_notify($1, $2)',
          ['cloud_session_revoked', JSON.stringify({ userId, sessionIds: [] })],
        );
      } else {
        for (let i = 0; i < sessionIds.length; i += NOTIFY_SESSION_BATCH_SIZE) {
          const chunk = sessionIds.slice(i, i + NOTIFY_SESSION_BATCH_SIZE);
          await client.query(
            'SELECT pg_notify($1, $2)',
            ['cloud_session_revoked', JSON.stringify({ userId, sessionIds: chunk })],
          );
        }
      }
      return { userId, revokedSessions: sessionIds };
    });
  }

  async suspendUser(email: string): Promise<{ userId: string; revokedSessions: number } | undefined> {
    const normalized = normalizeEmail(email);
    return withTransaction(this.pool, async (client) => {
      const userRes = await client.query<{ id: string }>(
        `UPDATE users SET status = 'suspended' WHERE email = $1 RETURNING id`,
        [normalized],
      );
      const userId = userRes.rows[0]?.id;
      if (!userId) return undefined;
      const del = await client.query<{ id: string }>(
        'DELETE FROM sessions WHERE user_id = $1 RETURNING id',
        [userId],
      );
      const activeJobs = await client.query<{ id: string; resource_class: string }>(
        `UPDATE cloud_jobs
         SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
             status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
             finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
             lease_until = CASE WHEN status = 'queued' THEN NULL ELSE lease_until END
         WHERE user_id = $1 AND status IN ('queued', 'running')
         RETURNING id, resource_class`,
        [userId],
      );
      const cancelledUnits = await client.query<{ resource_class: string }>(
        `UPDATE work_units u
         SET status = 'cancelled', lease_until = NULL
         FROM cloud_jobs j
         WHERE u.status = 'queued' AND j.workspace_id = u.workspace_id AND j.id = u.job_id AND j.user_id = $1
         RETURNING u.resource_class`,
        [userId],
      );
      const freedClasses = new Set([...activeJobs.rows, ...cancelledUnits.rows].map((r) => r.resource_class));
      for (const rc of freedClasses) {
        await client.query('SELECT pg_notify($1, $2)', ['cloud_job_freed', rc]);
      }
      const sessionIds = del.rows.map((r) => r.id);
      if (sessionIds.length === 0) {
        await client.query(
          'SELECT pg_notify($1, $2)',
          ['cloud_session_revoked', JSON.stringify({ userId, sessionIds: [] })],
        );
      } else {
        // Chunk notifications well under PG's 8000-byte pg_notify payload limit.
        for (let i = 0; i < sessionIds.length; i += NOTIFY_SESSION_BATCH_SIZE) {
          const chunk = sessionIds.slice(i, i + NOTIFY_SESSION_BATCH_SIZE);
          await client.query(
            'SELECT pg_notify($1, $2)',
            ['cloud_session_revoked', JSON.stringify({ userId, sessionIds: chunk })],
          );
        }
      }
      return { userId, revokedSessions: sessionIds.length };
    });
  }
}

export async function verifyCloudSessionActive(pool: PgPool, sessionId: string): Promise<boolean> {
  if (!sessionId) return false;
  const res = await pool.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN workspaces w ON w.id = s.active_ws_id
       JOIN workspace_members m ON m.workspace_id = s.active_ws_id AND m.user_id = s.user_id
       WHERE s.id = $1
         AND s.expires_at > now()
         AND u.status = 'active'
         AND w.status = 'active'
     ) AS ok`,
    [sessionId],
  );
  return Boolean(res.rows[0]?.ok);
}

export async function pruneAuthTables(
  pool: PgPool,
  options: { now?: Date; verificationMaxAgeSec?: number; loginAttemptMaxAgeSec?: number } = {},
): Promise<{ sessionsDeleted: number; verificationsDeleted: number; loginAttemptsDeleted: number }> {
  const nowIso = (options.now ?? new Date()).toISOString();
  // Preserve at least 1h of email_verifications history so OTP IP hourly rate limits stay intact.
  const verificationMaxAgeSec = Math.max(3600, Math.trunc(options.verificationMaxAgeSec ?? 3600));
  // Preserve active lockouts and 24h of recent login attempt history.
  const loginAttemptMaxAgeSec = Math.max(3600, Math.trunc(options.loginAttemptMaxAgeSec ?? 24 * 3600));
  const [sessionsRes, verifRes, attemptsRes] = await Promise.all([
    pool.query(`DELETE FROM sessions WHERE expires_at <= $1::timestamptz`, [nowIso]),
    pool.query(
      `DELETE FROM email_verifications
       WHERE expires_at <= $1::timestamptz
         AND created_at < $1::timestamptz - ($2::int * interval '1 second')`,
      [nowIso, verificationMaxAgeSec],
    ),
    pool.query(
      `DELETE FROM auth_login_attempts
       WHERE (locked_until IS NULL OR locked_until <= $1::timestamptz)
         AND updated_at < $1::timestamptz - ($2::int * interval '1 second')`,
      [nowIso, loginAttemptMaxAgeSec],
    ),
  ]);
  return {
    sessionsDeleted: sessionsRes.rowCount ?? 0,
    verificationsDeleted: verifRes.rowCount ?? 0,
    loginAttemptsDeleted: attemptsRes.rowCount ?? 0,
  };
}
