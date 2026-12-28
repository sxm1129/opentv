import { useCallback, useEffect, useState } from 'react';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import { Button } from 'open-design-ui/button';
import { getCloudLedger, type CloudLedgerSnapshot } from '../../api/cloud';
import { cloudCopy } from '../../i18n/cloud';
import { formatMicroCnyDisplay } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';

function formatDeltaCny(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return '—';
  const micro = BigInt(trimmed);
  if (micro === 0n) return '¥0.00';
  const abs = micro < 0n ? -micro : micro;
  if (abs < 100n) return micro > 0n ? '+<¥0.0001' : '-<¥0.0001';
  const formatted = formatMicroCnyDisplay(trimmed);
  return micro > 0n ? `+${formatted}` : formatted;
}

function ledgerTypeLabel(entryTypes: Record<string, string>, entryType: string): string {
  return entryTypes[entryType] ?? entryType;
}

function formatBytes(raw: string): string {
  if (!raw.trim()) return '—';
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function CloudWorkspaceSection() {
  const locale = useAppStore((s) => s.locale);
  const ct = cloudCopy(locale);
  const [data, setData] = useState<CloudLedgerSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await getCloudLedger());
    } catch {
      // fail-open: transport handles 401 redirect; preserve last snapshot on transient error.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="otv-sc-page" data-testid="cloud-workspace-section">
      <div className="otv-sc-page-inner">
        <div className="otv-sc-page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 'var(--od-space-12)' }}>
          <div>
            <h1 className="otv-sc-page-title">{ct.workspaceQuotaTitle}</h1>
            <p className="otv-sc-page-desc">{ct.workspaceQuotaDesc}</p>
          </div>
          <Button type="button" variant="secondary" size="sm" disabled={loading} icon={<RiRefreshLine size={14} aria-hidden="true" />} onClick={() => void load()}>
            {ct.refreshLabel}
          </Button>
        </div>

        <div className="otv-sc-card">
          <div className="otv-sc-row">
            <span className="otv-sc-row-label">{ct.balanceLabel}</span>
            <strong data-testid="cloud-settings-balance">{formatMicroCnyDisplay(data?.quota.balanceMicro)}</strong>
          </div>
          <div className="otv-sc-row">
            <span className="otv-sc-row-label">{ct.reservedLabel}</span>
            <span>{formatMicroCnyDisplay(data?.quota.reservedMicro)}</span>
          </div>
          <div className="otv-sc-row">
            <span className="otv-sc-row-label">{ct.todayChargedLabel}</span>
            <span>{formatMicroCnyDisplay(data?.quota.todayChargedMicro)}</span>
          </div>
          <div className="otv-sc-row">
            <span className="otv-sc-row-label">{ct.dailyRemainingLabel}</span>
            <span>{formatMicroCnyDisplay(data?.quota.dailyRemainingMicro)} / {formatMicroCnyDisplay(data?.quota.dailyLimitMicro)}</span>
          </div>
          <div className="otv-sc-row">
            <span className="otv-sc-row-label">{ct.storageLabel}</span>
            <span>{data ? `${formatBytes(data.storage.usedBytes)} / ${formatBytes(data.storage.limitBytes)}` : '—'}</span>
          </div>
        </div>

        <div className="otv-sc-card" style={{ marginTop: 'var(--od-space-16)' }}>
          <div className="otv-sc-row">
            <strong className="otv-sc-row-label">{ct.ledgerTitle}</strong>
          </div>
          {!data || data.entries.length === 0 ? (
            <div className="otv-sc-row"><span className="otv-sc-row-desc">{ct.ledgerEmpty}</span></div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--od-text-sm)' }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{ct.colTime}</th>
                    <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{ct.colType}</th>
                    <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{ct.colModel}</th>
                    <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{ct.colDelta}</th>
                    <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{ct.colBalanceAfter}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.map((entry) => (
                    <tr key={entry.id}>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>{entry.createdAt.slice(0, 19).replace('T', ' ')}</td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{ledgerTypeLabel(ct.ledgerEntryTypes, entry.entryType)}</td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{entry.modelId ?? entry.modality ?? '—'}</td>
                      <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>{formatDeltaCny(entry.deltaBalanceMicro)}</td>
                      <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>{formatMicroCnyDisplay(entry.balanceAfterMicro)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
export default CloudWorkspaceSection;
