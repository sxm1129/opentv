import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiFileCopyLine from 'open-design-ui/icons/file-copy-line';
import RiKey2Line from 'open-design-ui/icons/key-2-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiShieldCheckLine from 'open-design-ui/icons/shield-check-line';
import {
  createCloudPat,
  listCloudPats,
  revokeCloudPat,
  type CloudPatScope,
  type CloudPatSummary,
} from '../../api/cloud';
import { getCloudStudioCopy } from '../../i18n/cloud-studio';
import { useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';

const ALL_SCOPES: readonly CloudPatScope[] = ['mcp:read', 'mcp:write', 'mcp:execute'];
const EXPIRY_DAYS: readonly ('30' | '90' | '180' | '365')[] = ['30', '90', '180', '365'];

function formatTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  return iso.slice(0, 19).replace('T', ' ');
}

function resolvePatStatus(pat: CloudPatSummary): 'revoked' | 'expired' | 'active' {
  if (pat.revokedAt) return 'revoked';
  if (pat.expiresAt) {
    const expiresMs = Date.parse(pat.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) return 'expired';
  }
  return 'active';
}

export interface CreatedTokenBanner {
  label: string;
  rawToken: string;
}

export interface CloudPatPanelProps {
  initialPats?: CloudPatSummary[] | null;
  initialCreatedToken?: CreatedTokenBanner | null;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
}

export function CloudPatPanel({ initialPats, initialCreatedToken = null, roleOverride }: CloudPatPanelProps) {
  const locale = useAppStore((s) => s.locale);
  const storeRole = useCloudSession((s) => s.session?.user.role);
  const role = roleOverride ?? storeRole;
  const pt = getCloudStudioCopy(locale).pats;
  const canManagePats = role === 'owner' || role === 'admin';

  const [pats, setPats] = useState<CloudPatSummary[]>(initialPats ?? []);
  const [loading, setLoading] = useState(initialPats === undefined);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<CloudPatScope[]>(['mcp:read', 'mcp:write', 'mcp:execute']);
  const [expiresInDays, setExpiresInDays] = useState<number>(90);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [createdToken, setCreatedToken] = useState<CreatedTokenBanner | null>(initialCreatedToken);
  const [copied, setCopied] = useState(false);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setPats(await listCloudPats());
    } catch {
      // fail-open: preserve previously loaded token list while surfacing localized retry alert.
      setLoadError(pt.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [pt.loadFailed]);

  useEffect(() => {
    if (initialPats !== undefined) return;
    void load();
  }, [initialPats, load]);

  const toggleScope = (scope: CloudPatScope) => {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope]));
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManagePats || creating) return;
    const trimmed = label.trim();
    if (!trimmed || trimmed.length > 64) {
      setFormError(pt.labelRequired);
      return;
    }
    if (scopes.length === 0) {
      setFormError(pt.scopeRequired);
      return;
    }
    setCreating(true);
    setFormError(null);
    setCopied(false);
    try {
      const result = await createCloudPat({
        label: trimmed,
        scopes,
        expiresInDays,
      });
      // Keep rawToken strictly in transient React state so it is displayed once and never persisted.
      setCreatedToken({ label: result.pat.label, rawToken: result.rawToken });
      setLabel('');
      setPats((prev) => [result.pat, ...prev.filter((item) => item.id !== result.pat.id)]);
    } catch {
      // fail-open: show localized creation error while keeping form values intact.
      setFormError(pt.createFailed);
    } finally {
      setCreating(false);
    }
  };

  const handleCopyToken = async () => {
    if (!createdToken?.rawToken || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(createdToken.rawToken);
      setCopied(true);
    } catch {
      // fail-open: keep token visible so the user can manually select and copy it.
      setCopied(false);
    }
  };

  const handleRevoke = async (patId: string) => {
    if (!canManagePats || revokingId) return;
    setRevokingId(patId);
    setRevokeError(null);
    try {
      await revokeCloudPat(patId);
      setConfirmRevokeId(null);
      await load();
    } catch {
      // fail-open: show localized revoke error without optimistically claiming success.
      setRevokeError(pt.revokeFailed);
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-16)' }} data-testid="cloud-pat-panel">
      {createdToken && (
        <Alert
          variant="warning"
          title={pt.createdTitle}
          data-testid="cloud-pat-once-banner"
          description={(
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-8)', marginTop: 'var(--od-space-4)' }}>
              <span>{pt.createdWarning}</span>
              <code
                data-testid="cloud-pat-raw-token"
                style={{
                  display: 'block',
                  padding: 'var(--od-space-8) var(--od-space-10)',
                  borderRadius: 'var(--od-radius-sm)',
                  border: '1px solid var(--otv-border)',
                  background: 'var(--otv-surface-1)',
                  fontFamily: 'var(--otv-font-mono)',
                  fontSize: 'var(--od-text-sm)',
                  wordBreak: 'break-all',
                }}
              >
                {createdToken.rawToken}
              </code>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="cloud-pat-copy-btn"
                  icon={copied ? <RiCheckLine size={14} aria-hidden="true" /> : <RiFileCopyLine size={14} aria-hidden="true" />}
                  onClick={() => void handleCopyToken()}
                >
                  {copied ? pt.copiedBtn : pt.copyBtn}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="cloud-pat-dismiss-btn"
                  onClick={() => {
                    setCreatedToken(null);
                    setCopied(false);
                  }}
                >
                  {pt.dismissBtn}
                </Button>
              </div>
            </div>
          )}
        />
      )}

      <div className="otv-sc-card" data-testid="cloud-pat-create-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiShieldCheckLine size={16} aria-hidden="true" />
            <div>
              <h2 className="otv-sc-card-title">{pt.createTitle}</h2>
              <p className="otv-sc-card-sub">{pt.desc}</p>
            </div>
          </div>
          {!canManagePats && <RiLockLine size={14} aria-hidden="true" />}
        </div>

        <div className="otv-sc-card-pad">
          {!canManagePats && (
            <Alert variant="neutral" compact description={pt.ownerAdminOnly} data-testid="cloud-pat-role-notice" />
          )}
          {formError && <Alert variant="error" description={formError} />}
          <form onSubmit={(event) => void handleCreate(event)} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-12)' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--od-space-12)' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)', flex: '1 1 240px', minWidth: 0 }}>
                <span className="otv-sc-row-label">{pt.labelField}</span>
                <input
                  type="text"
                  className="otv-sc-input"
                  maxLength={64}
                  value={label}
                  disabled={!canManagePats || creating}
                  placeholder={pt.labelPlaceholder}
                  data-testid="cloud-pat-label-input"
                  onChange={(event) => setLabel(event.target.value)}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)', flex: '0 0 160px' }}>
                <span className="otv-sc-row-label">{pt.expiryField}</span>
                <select
                  className="otv-sc-input"
                  value={String(expiresInDays)}
                  disabled={!canManagePats || creating}
                  data-testid="cloud-pat-expiry-select"
                  onChange={(event) => setExpiresInDays(Number(event.target.value))}
                >
                  {EXPIRY_DAYS.map((days) => (
                    <option key={days} value={days}>{pt.expiryOptions[days]}</option>
                  ))}
                </select>
              </label>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-6)' }}>
              <span className="otv-sc-row-label">{pt.scopesField}</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--od-space-12)' }}>
                {ALL_SCOPES.map((scope) => (
                  <label
                    key={scope}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)', fontSize: 'var(--od-text-sm)' }}
                  >
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope)}
                      disabled={!canManagePats || creating}
                      data-testid={`cloud-pat-scope-${scope}`}
                      onChange={() => toggleScope(scope)}
                    />
                    <span style={{ fontFamily: 'var(--otv-font-mono)' }}>{scope}</span>
                    <span className="otv-sc-row-desc">{pt.scopeLabels[scope]}</span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={!canManagePats || creating}
                loading={creating}
                icon={<RiAddLine size={14} aria-hidden="true" />}
                data-testid="cloud-pat-create-btn"
              >
                {creating ? pt.creatingBtn : pt.createBtn}
              </Button>
            </div>
          </form>
        </div>
      </div>

      <div className="otv-sc-card" data-testid="cloud-pat-list-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiKey2Line size={16} aria-hidden="true" />
            <h2 className="otv-sc-card-title">{pt.listTitle}</h2>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading}
            icon={<RiRefreshLine size={14} aria-hidden="true" />}
            onClick={() => void load()}
          >
            {pt.refresh}
          </Button>
        </div>

        {loadError && (
          <div style={{ padding: 'var(--od-space-12) var(--od-space-18) 0' }}>
            <Alert variant="error" description={loadError} />
          </div>
        )}
        {revokeError && (
          <div style={{ padding: 'var(--od-space-12) var(--od-space-18) 0' }}>
            <Alert variant="error" description={revokeError} />
          </div>
        )}

        {pats.length === 0 ? (
          <div className="otv-sc-row">
            <span className="otv-sc-row-desc">{pt.listEmpty}</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--od-text-sm)' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colLabel}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colPrefix}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colScopes}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colLastUsed}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colExpires}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colStatus}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{pt.colActions}</th>
                </tr>
              </thead>
              <tbody>
                {pats.map((pat) => {
                  const status = resolvePatStatus(pat);
                  const statusLabel = status === 'active'
                    ? pt.statusActive
                    : status === 'expired'
                      ? pt.statusExpired
                      : pt.statusRevoked;
                  const statusClass = status === 'active'
                    ? 'otv-sc-pill otv-sc-pill--success'
                    : status === 'expired'
                      ? 'otv-sc-pill otv-sc-pill--warning'
                      : 'otv-sc-pill otv-sc-pill--danger';
                  const confirming = confirmRevokeId === pat.id;
                  return (
                    <tr key={pat.id} data-testid={`cloud-pat-row-${pat.id}`}>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{pat.label}</td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', fontFamily: 'var(--otv-font-mono)', whiteSpace: 'nowrap' }}>
                        {pat.tokenPrefix}
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>
                        <div style={{ display: 'flex', gap: 'var(--od-space-4)', flexWrap: 'wrap' }}>
                          {pat.scopes.map((scope) => (
                            <span className="otv-sc-pill" key={scope}>{scope}</span>
                          ))}
                        </div>
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {formatTimestamp(pat.lastUsedAt) ?? pt.neverUsed}
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {formatTimestamp(pat.expiresAt) ?? pt.noExpiry}
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>
                        <span className={statusClass}>{statusLabel}</span>
                      </td>
                      <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {status === 'revoked' ? (
                          <span>—</span>
                        ) : confirming ? (
                          <div style={{ display: 'inline-flex', gap: 'var(--od-space-6)' }}>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              disabled={!canManagePats || revokingId === pat.id}
                              loading={revokingId === pat.id}
                              data-testid={`cloud-pat-revoke-confirm-${pat.id}`}
                              onClick={() => void handleRevoke(pat.id)}
                            >
                              {revokingId === pat.id ? pt.revokingBtn : pt.revokeConfirmBtn}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={revokingId === pat.id}
                              onClick={() => setConfirmRevokeId(null)}
                            >
                              {pt.revokeCancelBtn}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="danger"
                            size="xs"
                            disabled={!canManagePats}
                            icon={<RiDeleteBinLine size={12} aria-hidden="true" />}
                            data-testid={`cloud-pat-revoke-${pat.id}`}
                            onClick={() => setConfirmRevokeId(pat.id)}
                          >
                            {pt.revokeBtn}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default CloudPatPanel;
