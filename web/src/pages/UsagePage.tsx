import { lazy, Suspense } from 'react';
import { isCloudDomMarker } from '../api/transport';
import { UsageView } from '../components/home/UsageView';
import { useCloudSession } from '../store/cloudSession';
import { useI18n } from '../store/useI18n';
import { safeCloudSupportUrl } from '../utils/cloudCapabilities';

const CloudWorkspaceSection = lazy(() => import('../components/settings/CloudWorkspaceSection'));

function CloudUsagePanel() {
  const t = useI18n();
  const supportUrl = safeCloudSupportUrl(useCloudSession((s) => s.session?.supportUrl));

  return (
    <div data-testid="usage-cloud-page" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-12)' }}>
      <Suspense fallback={null}>
        <CloudWorkspaceSection />
      </Suspense>
      {supportUrl && (
        <div style={{ padding: '0 var(--od-space-24) var(--od-space-24)' }}>
          <a
            href={supportUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="otv-link"
            data-testid="usage-cloud-support-cta"
          >
            {t.cloud.supportTopUpCta}
          </a>
        </div>
      )}
    </div>
  );
}

export function UsagePage() {
  if (isCloudDomMarker()) {
    return <CloudUsagePanel />;
  }
  return <UsageView />;
}

export default UsagePage;
