import { useMemo, useState } from 'react';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiClosedCaptioningLine from 'open-design-ui/icons/closed-captioning-line';
import RiCodeBoxLine from 'open-design-ui/icons/code-box-line';
import RiDownloadLine from 'open-design-ui/icons/download-line';
import RiFileCodeLine from 'open-design-ui/icons/file-code-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiGlobalLine from 'open-design-ui/icons/global-line';
import RiPlayLine from 'open-design-ui/icons/play-line';
import {
  LOCALIZATION_LOCALES,
  buildLocalizationPlan,
  buildSrtFromCues,
  extractSubtitleCuesFromCanvas,
  srtToVtt,
  type LocalizationLocale,
  type LocalizationNodeTask,
} from '../../../../shared/localization.ts';
import {
  buildNleProjectModel,
  exportFcpxml,
  exportJianyingDraftJson,
  exportPremiereXml,
} from '../../../../shared/nle-export.ts';
import { getDamLocalizationCopy } from '../../i18n/dam-localization';
import { getEnterpriseCopy } from '../../i18n/enterprise';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { LazyStyle } from '../common/LazyStyle';
import { ModalDialog, ModalTitle } from './ModalDialog';

const LOCALIZATION_MODAL_CSS = `
.otv-loc-modal {
  width: min(640px, calc(100vw - 32px)); max-height: calc(100vh - 48px);
  display: flex; flex-direction: column; overflow: hidden;
}
.otv-loc-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: var(--od-space-10);
  padding: var(--od-space-16); border-bottom: 1px solid var(--otv-border-subtle);
}
.otv-loc-title {
  margin: 0; font-size: var(--od-text-lg); font-weight: var(--od-weight-semibold);
  display: flex; align-items: center; gap: var(--od-space-8); color: var(--otv-text-1);
}
.otv-loc-sub {
  margin: var(--od-space-4) 0 0; font-size: var(--od-text-xs);
  color: var(--otv-text-3); line-height: var(--od-leading-body);
}
.otv-loc-body {
  flex: 1 1 auto; overflow-y: auto; padding: var(--od-space-16);
  display: flex; flex-direction: column; gap: var(--od-space-14);
}
.otv-loc-section {
  display: flex; flex-direction: column; gap: var(--od-space-8);
}
.otv-loc-section-head {
  display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-8); flex-wrap: wrap;
}
.otv-loc-label {
  font-size: var(--od-text-xs); font-weight: var(--od-weight-medium); color: var(--otv-text-2);
}
.otv-loc-locales { display: flex; flex-wrap: wrap; gap: var(--od-space-6); }
.otv-loc-chip {
  display: inline-flex; align-items: center; gap: var(--od-space-6);
  padding: var(--od-space-6) var(--od-space-10); border-radius: var(--otv-radius-pill);
  border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-2);
  color: var(--otv-text-2); font-size: var(--od-text-xs); cursor: pointer;
}
.otv-loc-chip.is-selected {
  border-color: var(--od-accent); background: var(--otv-surface-1); color: var(--od-accent);
}
.otv-loc-iso {
  font-family: var(--otv-font-mono); color: var(--otv-text-3); font-size: var(--od-text-xs);
}
.otv-loc-plan-list { display: flex; flex-direction: column; gap: var(--od-space-10); }
.otv-loc-plan-card {
  display: flex; flex-direction: column; gap: var(--od-space-8); padding: var(--od-space-12);
  border-radius: var(--otv-radius-md); background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-loc-plan-row {
  display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-8); flex-wrap: wrap;
}
.otv-loc-pills { display: flex; flex-wrap: wrap; gap: var(--od-space-6); }
.otv-loc-pill {
  display: inline-flex; align-items: center; gap: var(--od-space-4);
  padding: 2px var(--od-space-8); border-radius: var(--otv-radius-pill);
  border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1);
  color: var(--otv-text-2); font-size: var(--od-text-xs);
}
.otv-loc-mono {
  font-family: var(--otv-font-mono); font-size: var(--od-text-xs); color: var(--otv-text-2);
}
.otv-loc-foot {
  display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-10);
  flex-wrap: wrap; padding: var(--od-space-12) var(--od-space-16);
  border-top: 1px solid var(--otv-border-subtle);
}
`;

type CanvasLike = {
  nodes?: ReadonlyArray<{ id?: string; type?: string; data?: Record<string, unknown> }>;
};

export interface LocalizationExportModalProps {
  onClose: () => void;
  initialSelectedLocales?: readonly LocalizationLocale[];
  canvasOverride?: CanvasLike | null;
  projectNameOverride?: string;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
}

function safeDownloadStem(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 64) || 'opentv-project';
}

const DEFAULT_LOCALES: readonly LocalizationLocale[] = ['en-US', 'ja-JP'];
const ACTION_ORDER: readonly LocalizationNodeTask['action'][] = [
  'translate_script',
  'dub_tts',
  'lip_sync',
  'burn_subtitles',
];

export function downloadSubtitleBlob(fileName: string, content: string, mimeType: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    return true;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function LocalizationExportModal({
  onClose,
  initialSelectedLocales,
  canvasOverride,
  projectNameOverride,
  roleOverride,
}: LocalizationExportModalProps) {
  const locale = useAppStore((s) => s.locale);
  const storeCanvas = useAppStore((s) => s.getActiveCanvas());
  const storeProjectName = useAppStore((s) => s.projects.find((p) => p.id === s.activeProjectId)?.name);
  const storeIsViewer = useIsCloudViewer();
  const isViewer = roleOverride ? roleOverride === 'viewer' : storeIsViewer;
  const copy = getDamLocalizationCopy(locale).localization;
  const nleCopy = getEnterpriseCopy(locale).nle;

  const canvas = canvasOverride === undefined ? storeCanvas : canvasOverride;
  const projectName = (projectNameOverride ?? storeProjectName ?? 'OpenTV Project').trim() || 'OpenTV Project';
  const fileStem = useMemo(() => safeDownloadStem(projectName), [projectName]);
  const [selectedLocales, setSelectedLocales] = useState<LocalizationLocale[]>(
    () => [...(initialSelectedLocales ?? DEFAULT_LOCALES)],
  );
  const [notice, setNotice] = useState<string | null>(null);

  const localeMetaMap = useMemo(
    () => new Map(LOCALIZATION_LOCALES.map((item) => [item.locale, item])),
    [],
  );

  const sourceCues = useMemo(() => extractSubtitleCuesFromCanvas(canvas), [canvas]);
  const srtContent = useMemo(() => buildSrtFromCues(sourceCues), [sourceCues]);
  const vttContent = useMemo(() => srtToVtt(srtContent), [srtContent]);
  const plans = useMemo(
    () => buildLocalizationPlan(canvas, selectedLocales),
    [canvas, selectedLocales],
  );
  const nleModel = useMemo(
    () => buildNleProjectModel(projectName, canvas),
    [projectName, canvas],
  );

  const toggleLocale = (target: LocalizationLocale) => {
    setNotice(null);
    setSelectedLocales((prev) =>
      prev.includes(target) ? prev.filter((item) => item !== target) : [...prev, target],
    );
  };

  const handleDownload = (fileName: string, content: string, mimeType: string) => {
    if (downloadSubtitleBlob(fileName, content, mimeType)) {
      setNotice(copy.exportSuccess(fileName));
    }
  };

  const handleExportNle = (format: 'fcpxml' | 'premiere' | 'jianying') => {
    const fileName =
      format === 'fcpxml'
        ? `${fileStem}.fcpxml`
        : format === 'premiere'
          ? `${fileStem}.xml`
          : `${fileStem}.jianying.json`;
    const content =
      format === 'fcpxml'
        ? exportFcpxml(nleModel)
        : format === 'premiere'
          ? exportPremiereXml(nleModel)
          : exportJianyingDraftJson(nleModel);
    const mimeType =
      format === 'jianying' ? 'application/json;charset=utf-8' : 'application/xml;charset=utf-8';
    if (downloadSubtitleBlob(fileName, content, mimeType)) {
      setNotice(nleCopy.exportSuccess(fileName));
    }
  };

  const handleQueuePipeline = () => {
    if (isViewer || plans.length === 0) return;
    setNotice(copy.pipelineQueued(plans.length));
  };

  return (
    <ModalDialog
      onDismiss={onClose}
      testId="localization-export-modal"
      className="otv-modal otv-loc-modal"
    >
      <LazyStyle id="otv-localization-modal" css={LOCALIZATION_MODAL_CSS} />
      <div className="otv-loc-head">
        <div>
          <ModalTitle className="otv-loc-title">
            <RiGlobalLine size={18} aria-hidden="true" />
            <span>{copy.modalTitle}</span>
          </ModalTitle>
          <p className="otv-loc-sub">{copy.modalSubtitle}</p>
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          aria-label={copy.close}
          icon={<RiCloseLine size={16} aria-hidden="true" />}
          onClick={onClose}
        />
      </div>

      <div className="otv-loc-body">
        {!canvas && <Alert variant="info" compact>{copy.noCanvasHint}</Alert>}

        <div className="otv-loc-section">
          <div className="otv-loc-section-head">
            <span className="otv-loc-label">{copy.localesLabel}</span>
            <div className="otv-loc-locales">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setSelectedLocales(LOCALIZATION_LOCALES.map((m) => m.locale))}
              >
                {copy.selectAllLocales}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setSelectedLocales([])}
              >
                {copy.clearLocales}
              </Button>
            </div>
          </div>

          <div className="otv-loc-locales" data-testid="loc-locale-picker">
            {LOCALIZATION_LOCALES.map((meta) => {
              const selected = selectedLocales.includes(meta.locale);
              return (
                <Button
                  key={meta.locale}
                  type="button"
                  variant="plain"
                  size="xs"
                  className={`otv-loc-chip${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  data-testid={`loc-locale-${meta.locale}`}
                  onClick={() => toggleLocale(meta.locale)}
                >
                  <span>{meta.nativeLabel}</span>
                  <span className="otv-loc-iso">{meta.iso639_2}</span>
                </Button>
              );
            })}
          </div>
        </div>

        <div className="otv-loc-section">
          <div className="otv-loc-section-head">
            <span className="otv-loc-label">{copy.planSummaryTitle}</span>
            <span className="otv-loc-pill">
              <RiClosedCaptioningLine size={12} aria-hidden="true" />
              <span>{copy.sourceCuesLabel(sourceCues.length)}</span>
            </span>
          </div>

          {sourceCues.length === 0 && <Alert variant="warning" compact>{copy.noCuesWarning}</Alert>}

          {plans.length === 0 ? (
            <Alert variant="info" compact>{copy.noLocalesSelected}</Alert>
          ) : (
            <div className="otv-loc-plan-list">
              {plans.map((plan) => {
                const meta = localeMetaMap.get(plan.locale);
                const actionCounts = new Map<LocalizationNodeTask['action'], number>();
                for (const task of plan.tasks) {
                  actionCounts.set(task.action, (actionCounts.get(task.action) ?? 0) + 1);
                }
                return (
                  <div
                    key={plan.locale}
                    className="otv-loc-plan-card"
                    data-testid={`loc-plan-${plan.locale}`}
                  >
                    <div className="otv-loc-plan-row">
                      <div className="otv-loc-locales">
                        <strong style={{ fontSize: 'var(--od-text-sm)', color: 'var(--otv-text-1)' }}>
                          {meta ? `${meta.label} (${meta.nativeLabel})` : plan.locale}
                        </strong>
                        <span className="otv-loc-pill">{plan.iso639_2}</span>
                      </div>
                      <div className="otv-loc-locales">
                        <span className="otv-loc-pill">{copy.taskCountLabel(plan.tasks.length)}</span>
                        <span className="otv-loc-pill">{copy.cueCountLabel(plan.sourceCueCount)}</span>
                      </div>
                    </div>

                    <div className="otv-loc-pills">
                      {ACTION_ORDER.map((action) => (
                        <span key={action} className="otv-loc-pill">
                          <span>{copy.actions[action]}</span>
                          <strong>{actionCounts.get(action) ?? 0}</strong>
                        </span>
                      ))}
                    </div>

                    <div className="otv-loc-plan-row">
                      <div className="otv-loc-locales">
                        <span className="otv-loc-mono">{copy.srtFileLabel}: {plan.subtitleFileName}</span>
                        <span className="otv-loc-mono">{copy.vttFileLabel}: {plan.vttFileName}</span>
                      </div>
                      <div className="otv-loc-locales">
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          icon={<RiDownloadLine size={12} aria-hidden="true" />}
                          data-testid={`loc-download-srt-${plan.locale}`}
                          onClick={() => handleDownload(plan.subtitleFileName, srtContent, 'application/x-subrip;charset=utf-8')}
                        >
                          {copy.downloadSrt}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          icon={<RiDownloadLine size={12} aria-hidden="true" />}
                          data-testid={`loc-download-vtt-${plan.locale}`}
                          onClick={() => handleDownload(plan.vttFileName, vttContent, 'text/vtt;charset=utf-8')}
                        >
                          {copy.downloadVtt}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="otv-loc-plan-card" data-testid="loc-nle-export-section">
          <div className="otv-loc-section-head">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-2)' }}>
              <span className="otv-loc-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)' }}>
                <RiFilmLine size={13} aria-hidden="true" />
                <span>{nleCopy.sectionTitle}</span>
              </span>
              <span className="otv-loc-sub" style={{ margin: 0 }}>{nleCopy.sectionDesc}</span>
            </div>
            <span className="otv-loc-pill">
              {nleCopy.statsLabel(nleModel.videoClips.length, nleModel.audioClips.length, nleModel.subtitles.length)}
            </span>
          </div>
          <div className="otv-loc-locales">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              icon={<RiFileCodeLine size={12} aria-hidden="true" />}
              data-testid="loc-export-fcpxml"
              onClick={() => handleExportNle('fcpxml')}
            >
              {nleCopy.fcpxmlBtn}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              icon={<RiFileCodeLine size={12} aria-hidden="true" />}
              data-testid="loc-export-premiere"
              onClick={() => handleExportNle('premiere')}
            >
              {nleCopy.premiereBtn}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              icon={<RiCodeBoxLine size={12} aria-hidden="true" />}
              data-testid="loc-export-jianying"
              onClick={() => handleExportNle('jianying')}
            >
              {nleCopy.jianyingBtn}
            </Button>
          </div>
          <span className="otv-loc-sub" style={{ margin: 0 }}>{nleCopy.viewerHint}</span>
        </div>

        {notice && <Alert variant="success" compact>{notice}</Alert>}
        {isViewer && <Alert variant="info" compact>{copy.viewerQueueDisabled}</Alert>}
      </div>

      <div className="otv-loc-foot">
        <Button type="button" size="sm" variant="secondary" onClick={onClose}>
          {copy.close}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={isViewer || plans.length === 0}
          title={isViewer ? copy.viewerQueueDisabled : copy.queuePipeline}
          icon={<RiPlayLine size={13} aria-hidden="true" />}
          data-testid="loc-queue-pipeline-btn"
          onClick={handleQueuePipeline}
        >
          {copy.queuePipeline}
        </Button>
      </div>
    </ModalDialog>
  );
}
