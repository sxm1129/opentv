import { aiapbotProviderReady } from '@shared/aiapbot-models';
import type { ProviderConfig } from '@shared/types';
import { Button } from 'open-design-ui/button';
import { AiapbotPortalLink } from '../common/AiapbotPortalLink';
import { maasCopy } from '../../i18n/maas';
import type { Locale } from '../../i18n/locale';

export function MaasAccountSettingsPage({
  locale,
  providers,
  onOpenProviders,
}: {
  locale: Locale;
  providers: readonly ProviderConfig[];
  onOpenProviders: () => void;
}) {
  const mc = maasCopy(locale);
  const ready = providers.some(aiapbotProviderReady);
  return (
    <div className="otv-sc-page">
      <div className="otv-sc-page-inner">
        <div className="otv-sc-page-header">
          <h1 className="otv-sc-page-title">{mc.accountTitle}</h1>
          <p className="otv-sc-page-desc">{mc.accountDesc}</p>
        </div>
        <div className="otv-sc-card">
          <div className="otv-sc-row">
            <div className="otv-sc-row-info">
              <div className="otv-sc-detail-title-row">
                <span className="otv-sc-row-label">{mc.portalTitle}</span>
                <span className={ready ? 'otv-sc-pill otv-sc-pill--success' : 'otv-sc-pill'}>
                  {ready ? mc.accountReadyBadge : mc.accountMissingBadge}
                </span>
              </div>
              <div className="otv-sc-row-desc">{mc.portalDesc}</div>
            </div>
            <div className="otv-sc-row-actions">
              <AiapbotPortalLink />
              <Button type="button" variant="primary" size="sm" onClick={onOpenProviders}>
                <span>{mc.configureKey}</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
