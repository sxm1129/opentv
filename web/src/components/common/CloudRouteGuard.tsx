import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { useCloudSession } from '../../store/cloudSession';

export function CloudRouteGuard({
  capability,
  children,
}: {
  capability?: 'remake' | 'interactive' | 'director3d';
  children: ReactNode;
}) {
  const loaded = useCloudSession((s) => s.loaded);
  const session = useCloudSession((s) => s.session);
  if (!loaded) return null;
  if (!session || !capability || session.capabilities[capability] !== true) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}

export default CloudRouteGuard;
