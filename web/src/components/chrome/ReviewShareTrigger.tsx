import { Suspense, useMemo, useState } from 'react';
import RiShareForwardLine from 'open-design-ui/icons/share-forward-line';
import { Button } from 'open-design-ui/button';
import { isCloudDomMarker } from '../../api/transport';
import { getReviewStudioCopy } from '../../i18n/review-studio';
import { useAppStore } from '../../store/useAppStore';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const LazyReviewShareModal = lazyWithRetry(
  () => import('../modals/ReviewShareModal').then((m) => ({ default: m.ReviewShareModal })),
  { name: 'ReviewShareModal' },
);

export function ReviewShareTrigger() {
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const projectAssets = useAppStore((s) => s.projectAssets);
  const [open, setOpen] = useState(false);

  const defaultAssetRel = useMemo(() => {
    if (!project) return '';
    const assets = projectAssets[project.id] ?? [];
    const video = assets.find((a) => a.kind === 'video' && a.relativePath);
    return video?.relativePath ?? '';
  }, [project, projectAssets]);

  if (!isCloudDomMarker() || !project) return null;

  const copy = getReviewStudioCopy(locale).reviewShare;

  return (
    <>
      <Button
        type="button"
        variant="plain"
        className="otv-badge otv-subbar-cast-pill otv-subbar-cast-idle"
        title={copy.title}
        aria-label={copy.title}
        data-testid="review-share-trigger"
        onClick={() => setOpen(true)}
      >
        <RiShareForwardLine size={12} aria-hidden="true" />
        <span className="otv-hide-label-md">{copy.title}</span>
      </Button>
      {open && (
        <Suspense fallback={null}>
          <LazyReviewShareModal
            projectId={project.id}
            defaultTitle={project.name}
            defaultAssetRel={defaultAssetRel}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
