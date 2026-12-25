import { AIAPBOT_PORTAL_URL } from '@shared/aiapbot-models';
import { useI18n } from '../../store/useI18n';

export function AiapbotPortalLink() {
  const t = useI18n();
  return (
    <a
      href={AIAPBOT_PORTAL_URL}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="aiapbot-portal-link"
    >
      {t.settings.aiapbotOpenPortal}
    </a>
  );
}
