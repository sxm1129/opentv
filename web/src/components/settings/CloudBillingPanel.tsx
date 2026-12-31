import { useCallback, useEffect, useState } from 'react';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import RiBankCardLine from 'open-design-ui/icons/bank-card-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiWallet3Line from 'open-design-ui/icons/wallet-3-line';
import {
  createCloudCheckout,
  getCloudWallet,
  type CloudCheckoutResult,
  type CloudPaymentOrderStatus,
  type CloudTariffEntry,
  type CloudWalletBucketKind,
  type CloudWalletSnapshot,
} from '../../api/cloud';
import { getCloudStudioCopy } from '../../i18n/cloud-studio';
import { formatMicroCnyDisplay, useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';

interface TopUpPack {
  id: 'topup_cny_50' | 'topup_cny_200' | 'pro_monthly_cny';
  amountMinor: number;
  bucketKind: Exclude<CloudWalletBucketKind, 'promo_trial'>;
  labelKey: 'packLabelSmall' | 'packLabelMedium' | 'packLabelLarge';
}

const TOP_UP_PACKS: readonly TopUpPack[] = [
  { id: 'topup_cny_50', amountMinor: 5000, bucketKind: 'topup_nonexpiring', labelKey: 'packLabelSmall' },
  { id: 'pro_monthly_cny', amountMinor: 9900, bucketKind: 'monthly_included', labelKey: 'packLabelMedium' },
  { id: 'topup_cny_200', amountMinor: 20000, bucketKind: 'topup_nonexpiring', labelKey: 'packLabelLarge' },
];

function formatMinorMoney(raw: string | number, currency: string): string {
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) return '—';
  const minor = BigInt(str);
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  const symbol = currency === 'USD' ? '$' : '¥';
  return `${negative ? '-' : ''}${symbol}${whole.toString()}.${frac}`;
}

function formatMarkupBps(bps: number, fallback: string): string {
  if (!Number.isFinite(bps) || bps <= 0) return fallback;
  return `${(bps / 100).toFixed(2)}%`;
}

function bucketPillClass(kind: CloudWalletBucketKind): string {
  if (kind === 'monthly_included') return 'otv-sc-pill otv-sc-pill--accent';
  if (kind === 'promo_trial') return 'otv-sc-pill otv-sc-pill--warning';
  return 'otv-sc-pill otv-sc-pill--success';
}

function orderStatusPillClass(status: CloudPaymentOrderStatus): string {
  if (status === 'credited' || status === 'paid') return 'otv-sc-pill otv-sc-pill--success';
  if (status === 'pending') return 'otv-sc-pill otv-sc-pill--warning';
  if (status === 'failed' || status === 'refunded') return 'otv-sc-pill otv-sc-pill--danger';
  return 'otv-sc-pill';
}

function formatTariffRate(
  tariff: CloudTariffEntry,
  labels: { inputShort: string; outputShort: string },
): string {
  const symbol = tariff.currency === 'USD' ? '$' : '¥';
  if (tariff.inputCnyPer1k || tariff.outputCnyPer1k) {
    const input = tariff.inputCnyPer1k ? `${labels.inputShort} ${symbol}${tariff.inputCnyPer1k}` : '';
    const output = tariff.outputCnyPer1k ? `${labels.outputShort} ${symbol}${tariff.outputCnyPer1k}` : '';
    return [input, output].filter(Boolean).join(' / ');
  }
  return tariff.baseCnyPerUnit ? `${symbol}${tariff.baseCnyPerUnit}` : '—';
}

function formatTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  return iso.slice(0, 19).replace('T', ' ');
}

export interface CloudBillingPanelProps {
  initialData?: CloudWalletSnapshot | null;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
}

export function CloudBillingPanel({ initialData, roleOverride }: CloudBillingPanelProps) {
  const locale = useAppStore((s) => s.locale);
  const storeRole = useCloudSession((s) => s.session?.user.role);
  const role = roleOverride ?? storeRole;
  const wt = getCloudStudioCopy(locale).wallet;
  const canManageBilling = role === 'owner' || role === 'admin';

  const [data, setData] = useState<CloudWalletSnapshot | null>(initialData ?? null);
  const [loading, setLoading] = useState(initialData === undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submittingPackId, setSubmittingPackId] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [checkoutResult, setCheckoutResult] = useState<CloudCheckoutResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setData(await getCloudWallet());
    } catch {
      // fail-open: preserve last loaded snapshot while surfacing a localized retry alert.
      setLoadError(wt.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [wt.loadFailed]);

  useEffect(() => {
    if (initialData !== undefined) return;
    void load();
  }, [initialData, load]);

  const handleCheckout = async (pack: TopUpPack) => {
    if (!canManageBilling || submittingPackId) return;
    setSubmittingPackId(pack.id);
    setCheckoutError(null);
    setCheckoutResult(null);
    try {
      const result = await createCloudCheckout({
        plan: pack.id,
        amountMinor: pack.amountMinor,
        currency: 'CNY',
        bucketKind: pack.bucketKind,
      });
      setCheckoutResult(result);
      await load();
    } catch {
      // fail-open: surface localized checkout failure without crashing settings panel.
      setCheckoutError(wt.topUpFailed);
    } finally {
      setSubmittingPackId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-16)' }} data-testid="cloud-billing-panel">
      <div className="otv-sc-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiWallet3Line size={16} aria-hidden="true" />
            <div>
              <h2 className="otv-sc-card-title">{wt.bucketsTitle}</h2>
              <p className="otv-sc-card-sub">{wt.spendOrderNote}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading}
            icon={<RiRefreshLine size={14} aria-hidden="true" />}
            onClick={() => void load()}
          >
            {wt.refresh}
          </Button>
        </div>

        {loadError && (
          <div style={{ padding: 'var(--od-space-12) var(--od-space-18) 0' }}>
            <Alert variant="error" description={loadError} />
          </div>
        )}

        {!data || data.buckets.length === 0 ? (
          <div className="otv-sc-row">
            <span className="otv-sc-row-desc">{wt.bucketsEmpty}</span>
          </div>
        ) : (
          <div>
            {data.buckets.map((bucket) => {
              const expiry = formatTimestamp(bucket.expiresAt);
              return (
                <div className="otv-sc-row" key={bucket.id} data-testid={`cloud-wallet-bucket-${bucket.bucketKind}`}>
                  <div className="otv-sc-row-info">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', flexWrap: 'wrap' }}>
                      <span className={bucketPillClass(bucket.bucketKind)}>
                        {wt.bucketKinds[bucket.bucketKind] ?? bucket.bucketKind}
                      </span>
                      {bucket.periodKey && (
                        <span className="otv-sc-row-desc">{wt.bucketPeriodLabel}: {bucket.periodKey}</span>
                      )}
                    </div>
                    <span className="otv-sc-row-desc">
                      {wt.bucketExpiresLabel}: {expiry ?? wt.bucketNoExpiry}
                      {bucket.bucketKind === 'monthly_included' && bucket.monthlyGrantMicro !== '0'
                        ? ` · ${wt.bucketGrantLabel}: ${formatMicroCnyDisplay(bucket.monthlyGrantMicro)}`
                        : ''}
                    </span>
                  </div>
                  <strong style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                    {formatMicroCnyDisplay(bucket.balanceMicro)}
                  </strong>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="otv-sc-card" data-testid="cloud-billing-checkout-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiBankCardLine size={16} aria-hidden="true" />
            <div>
              <h2 className="otv-sc-card-title">{wt.topUpTitle}</h2>
              <p className="otv-sc-card-sub">{wt.topUpDesc}</p>
            </div>
          </div>
          {!canManageBilling && <RiLockLine size={14} aria-hidden="true" />}
        </div>

        <div className="otv-sc-card-pad">
          {!canManageBilling && (
            <Alert variant="neutral" compact description={wt.topUpOwnerAdminOnly} data-testid="cloud-billing-role-notice" />
          )}
          {checkoutError && <Alert variant="error" description={checkoutError} />}
          {checkoutResult && (
            <Alert
              variant={checkoutResult.checkoutConfigured ? 'success' : 'info'}
              title={wt.topUpCreatedTitle}
              description={`${wt.topUpOrderIdPrefix}: ${checkoutResult.orderId} · ${wt.topUpStatusPrefix}: ${wt.orderStatuses[checkoutResult.status] ?? checkoutResult.status} · ${wt.topUpCreditPrefix}: ${formatMicroCnyDisplay(checkoutResult.creditMicro)}${checkoutResult.checkoutConfigured ? '' : ` · ${wt.topUpUnconfiguredNotice}`}`}
            />
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--od-space-12)' }}>
            {TOP_UP_PACKS.map((pack) => (
              <div
                key={pack.id}
                style={{
                  border: '1px solid var(--otv-border)',
                  borderRadius: 'var(--od-radius-md)',
                  padding: 'var(--od-space-12)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--od-space-8)',
                  background: 'var(--otv-bg)',
                }}
              >
                <span className="otv-sc-row-desc">{wt[pack.labelKey]}</span>
                <strong style={{ fontSize: 'var(--od-text-body)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatMinorMoney(pack.amountMinor, 'CNY')}
                </strong>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!canManageBilling || submittingPackId !== null}
                  loading={submittingPackId === pack.id}
                  data-testid={`cloud-checkout-${pack.id}`}
                  onClick={() => void handleCheckout(pack)}
                >
                  {submittingPackId === pack.id ? wt.topUpSubmitting : wt.topUpButton}
                </Button>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="otv-sc-card" data-testid="cloud-billing-tariffs-card">
        <div className="otv-sc-card-head">
          <div>
            <h2 className="otv-sc-card-title">{wt.tariffsTitle}</h2>
            <p className="otv-sc-card-sub">{wt.tariffsDesc}</p>
          </div>
        </div>
        {!data || data.tariffs.length === 0 ? (
          <div className="otv-sc-row">
            <span className="otv-sc-row-desc">{wt.tariffsEmpty}</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--od-text-sm)' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colModel}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colModality}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colUnit}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colBaseRate}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colMarkup}</th>
                </tr>
              </thead>
              <tbody>
                {data.tariffs.map((tariff) => (
                  <tr key={`${tariff.version}:${tariff.modelId}`}>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', fontFamily: 'var(--otv-font-mono)' }}>{tariff.modelId}</td>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.modalityLabels[tariff.modality] ?? tariff.modality}</td>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.unitLabels[tariff.unit] ?? tariff.unit}</td>
                    <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>
                      {formatTariffRate(tariff, { inputShort: wt.inputShort, outputShort: wt.outputShort })}
                    </td>
                    <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>
                      {formatMarkupBps(tariff.platformMarkupBps, wt.markupNone)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="otv-sc-card" data-testid="cloud-billing-orders-card">
        <div className="otv-sc-card-head">
          <h2 className="otv-sc-card-title">{wt.ordersTitle}</h2>
        </div>
        {!data || data.recentOrders.length === 0 ? (
          <div className="otv-sc-row">
            <span className="otv-sc-row-desc">{wt.ordersEmpty}</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--od-text-sm)' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderTime}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderProvider}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderBucket}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderAmount}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderCredit}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{wt.colOrderStatus}</th>
                </tr>
              </thead>
              <tbody>
                {data.recentOrders.map((order) => (
                  <tr key={order.id}>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                      {formatTimestamp(order.createdAt) ?? '—'}
                    </td>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>{order.provider}</td>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>
                      {wt.bucketKinds[order.bucketKind] ?? order.bucketKind}
                    </td>
                    <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>
                      {formatMinorMoney(order.amountMinor, order.currency)}
                    </td>
                    <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', fontVariantNumeric: 'tabular-nums' }}>
                      {formatMicroCnyDisplay(order.creditMicro)}
                    </td>
                    <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>
                      <span className={orderStatusPillClass(order.status)}>
                        {wt.orderStatuses[order.status] ?? order.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default CloudBillingPanel;
