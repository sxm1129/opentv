import { Suspense } from 'react';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const LazyCloudWorkspacePill = lazyWithRetry(
  () => import('./CloudWorkspacePill').then((m) => ({ default: m.CloudWorkspacePill })),
  { name: 'CloudWorkspacePill' },
);

export function CloudWorkspacePillLazy({ compact = false }: { compact?: boolean }) {
  return (
    <Suspense fallback={null}>
      <LazyCloudWorkspacePill compact={compact} />
    </Suspense>
  );
}
