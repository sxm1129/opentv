import type { ReactNode } from 'react';
import RiHome4Line from 'open-design-ui/icons/home-4-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import { buttonClasses, buttonSizes } from 'open-design-ui/button';
import { Link } from 'react-router';
import { useCloudSession } from '../../store/cloudSession';
import { useI18n } from '../../store/useI18n';

export function CloudRouteGuard({
  capability,
  children,
}: {
  capability?: 'remake' | 'interactive' | 'director3d';
  children: ReactNode;
}) {
  const t = useI18n();
  const loaded = useCloudSession((s) => s.loaded);
  const session = useCloudSession((s) => s.session);
  if (!loaded) return null;
  if (!session || !capability || session.capabilities[capability] !== true) {
    const desc =
      capability === 'remake'
        ? t.cloud.routeDisabledRemake
        : capability === 'interactive'
          ? t.cloud.routeDisabledInteractive
          : capability === 'director3d'
            ? t.cloud.routeDisabledDirector3d
            : t.cloud.routeDisabledDesc;
    return (
      <div
        className="otv-card otv-card-pad"
        role="status"
        style={{
          alignItems: 'center',
          textAlign: 'center',
          padding: 'var(--od-space-44) var(--od-space-24)',
          gap: 'var(--od-space-14)',
        }}
        data-testid="cloud-route-disabled"
      >
        <RiLockLine size={32} className="otv-subtle" aria-hidden="true" />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-6)', maxWidth: 460 }}>
          <h1 style={{ margin: 0, fontSize: 'var(--od-text-step-18)', fontWeight: 700 }}>
            {t.cloud.routeDisabledTitle}
          </h1>
          <p className="otv-muted" style={{ margin: 0, fontSize: 'var(--od-text-md)' }}>
            {desc}
          </p>
        </div>
        <Link
          to="/"
          data-odui-component="button"
          className={buttonClasses('primary', buttonSizes.lg)}
          data-testid="cloud-route-back-home"
        >
          <RiHome4Line size={14} aria-hidden="true" />
          <span>{t.cloud.backToHome}</span>
        </Link>
      </div>
    );
  }
  return <>{children}</>;
}

export default CloudRouteGuard;
