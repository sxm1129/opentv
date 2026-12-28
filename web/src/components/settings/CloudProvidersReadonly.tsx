import { cloudCopy } from '../../i18n/cloud';
import { useAppStore } from '../../store/useAppStore';

export function CloudProvidersReadonly() {
  const ct = cloudCopy(useAppStore((s) => s.locale));
  return (
    <div className="otv-sc-section" data-testid="settings-providers-cloud-readonly">
      <div className="otv-sc-card" style={{ padding: 'var(--od-space-20)', borderRadius: 'var(--od-radius-lg)', border: '1px solid var(--od-border-subtle)' }}>
        <div style={{ fontSize: 'var(--od-text-body)', fontWeight: 600, marginBottom: 'var(--od-space-6)' }}>{ct.channelReadyTitle}</div>
        <div style={{ fontSize: 'var(--od-text-md)', opacity: 0.78 }}>{ct.channelReadyDesc}</div>
      </div>
    </div>
  );
}
