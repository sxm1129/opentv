import { Suspense, useRef, useState } from 'react';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiLockUnlockLine from 'open-design-ui/icons/lock-unlock-line';
import { Badge } from 'open-design-ui/badge';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { getCastBibleCopy } from '../../i18n/cast-bible';
import { useAppStore } from '../../store/useAppStore';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const LazyCastBibleDrawer = lazyWithRetry(
  () => import('../canvas/CastBibleDrawer').then((m) => ({ default: m.CastBibleDrawer })),
  { name: 'CastBibleDrawer' },
);

export function CastLockBadge() {
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const canvas = useAppStore((s) => s.getActiveCanvas());
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  if (!project) return null;

  const copy = getCastBibleCopy(locale);
  const entityCount = project.entities?.length ?? 0;
  const locked = Boolean(canvas?.consistencyLock?.locked);
  const ariaLabel = copy.badgeAria(locked, entityCount);

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="plain"
        className={cn(
          'otv-badge otv-subbar-jobs-pill',
          locked ? 'otv-badge-accent' : 'otv-subbar-jobs-idle',
        )}
        title={ariaLabel}
        aria-label={ariaLabel}
        aria-expanded={open}
        data-testid="cast-lock-badge"
        data-locked={locked ? 'true' : 'false'}
        data-entity-count={entityCount}
        onClick={() => setOpen(true)}
      >
        {locked ? (
          <RiLockLine size={12} aria-hidden="true" />
        ) : (
          <RiLockUnlockLine size={12} aria-hidden="true" />
        )}
        {entityCount > 0 && (
          <Badge count={entityCount} variant={locked ? 'brand' : 'neutral'} size="sm" />
        )}
        <span className="otv-hide-label-md">{copy.badgeTitle}</span>
      </Button>
      {open && (
        <Suspense fallback={null}>
          <LazyCastBibleDrawer
            open={open}
            onOpenChange={setOpen}
            returnFocus={triggerRef}
          />
        </Suspense>
      )}
    </>
  );
}
