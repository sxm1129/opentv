import { Suspense, useState } from 'react';
import RiTranslate2 from 'open-design-ui/icons/translate-2';
import { Button } from 'open-design-ui/button';
import { getDamLocalizationCopy } from '../../i18n/dam-localization';
import { useAppStore } from '../../store/useAppStore';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const LazyLocalizationExportModal = lazyWithRetry(
  () =>
    import('../modals/LocalizationExportModal').then((m) => ({
      default: m.LocalizationExportModal,
    })),
  { name: 'LocalizationExportModal' },
);

export function LocalizationTrigger() {
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const canvas = useAppStore((s) => s.getActiveCanvas());
  const [open, setOpen] = useState(false);

  if (!project || !canvas) return null;

  const copy = getDamLocalizationCopy(locale).localization;

  return (
    <>
      <Button
        type="button"
        variant="plain"
        className="otv-badge otv-subbar-cast-pill otv-subbar-cast-idle"
        title={copy.triggerAria}
        aria-label={copy.triggerAria}
        data-testid="localization-trigger"
        onClick={() => setOpen(true)}
      >
        <RiTranslate2 size={12} aria-hidden="true" />
        <span className="otv-hide-label-md">{copy.triggerLabel}</span>
      </Button>
      {open && (
        <Suspense fallback={null}>
          <LazyLocalizationExportModal onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
