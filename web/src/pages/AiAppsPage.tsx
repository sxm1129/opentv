import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import RiApps2AiLine from 'open-design-ui/icons/apps-2-ai-line';
import RiArrowLeftLine from 'open-design-ui/icons/arrow-left-line';
import RiArrowRightUpLine from 'open-design-ui/icons/arrow-right-up-line';
import RiCloudLine from 'open-design-ui/icons/cloud-line';
import RiGlobalLine from 'open-design-ui/icons/global-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiPlayLine from 'open-design-ui/icons/play-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiUploadCloud2Line from 'open-design-ui/icons/upload-cloud-2-line';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTrigger } from 'open-design-ui/tabs';
import { Link, useInRouterContext } from 'react-router';
import {
  validateAppFormInputs,
  type PublishedTemplateDetail,
  type PublishedTemplateSummary,
  type TemplateInputField,
} from '../../../shared/sync-and-apps.ts';
import {
  CloudSyncAppsApiError,
  formatMicroCnyCompact,
  formatShareBpsPercent,
  getCloudTemplate,
  listCloudTemplates,
  runCloudTemplateApp,
  type RunTemplateAppResponse,
} from '../api/cloud-sync-apps';
import { isCloudDomMarker } from '../api/transport';
import { LazyStyle } from '../components/common/LazyStyle';
import { getSyncAppsCopy } from '../i18n/sync-apps';
import { buildWorkspacePath } from '../router/paths';
import { useAppStore } from '../store/useAppStore';
import { useIsCloudViewer } from '../utils/cloudCapabilities';

const LazyTemplatePublishPanel = lazy(() =>
  import('../components/canvas/TemplatePublishPanel').then((m) => ({
    default: m.TemplatePublishPanel,
  })),
);

const ASPECT_RATIO_OPTIONS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '2.39:1', 'auto'] as const;

const AI_APPS_CSS = `
.otv-apps-page {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-16);
  padding: var(--od-space-20) var(--od-space-24);
  max-width: 1200px;
  width: 100%;
  margin: 0 auto;
  box-sizing: border-box;
}
.otv-apps-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--od-space-12);
  flex-wrap: wrap;
}
.otv-apps-title {
  margin: 0;
  font-size: var(--od-text-step-20);
  font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1);
}
.otv-apps-sub {
  margin: var(--od-space-4) 0 0;
  font-size: var(--od-text-sm);
  color: var(--otv-text-2);
  line-height: var(--od-leading-body);
}
.otv-apps-actions {
  display: flex;
  align-items: center;
  gap: var(--od-space-8);
  flex-wrap: wrap;
}
.otv-apps-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-12);
  flex-wrap: wrap;
}
.otv-apps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--od-space-12);
}
.otv-apps-card {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-10);
  padding: var(--od-space-16);
  border-radius: var(--otv-radius-md);
  background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle);
}
.otv-apps-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--od-space-8);
}
.otv-apps-card-title {
  margin: 0;
  font-size: var(--od-text-md);
  font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1);
}
.otv-apps-card-summary {
  margin: 0;
  font-size: var(--od-text-xs);
  color: var(--otv-text-2);
  line-height: var(--od-leading-body);
}
.otv-apps-pills {
  display: flex;
  align-items: center;
  gap: var(--od-space-6);
  flex-wrap: wrap;
}
.otv-apps-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--od-space-4);
  padding: 2px var(--od-space-8);
  border-radius: var(--otv-radius-pill);
  border: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-2);
  font-size: var(--od-text-xs);
  color: var(--otv-text-2);
}
.otv-apps-pill.is-accent {
  color: var(--od-accent);
  border-color: var(--od-accent);
}
.otv-apps-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-8);
  margin-top: auto;
}
.otv-apps-meta {
  font-size: var(--od-text-xs);
  color: var(--otv-text-3);
}
.otv-apps-form-card {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-14);
  padding: var(--od-space-20);
  border-radius: var(--otv-radius-md);
  background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle);
}
.otv-apps-field {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-6);
}
.otv-apps-label-row {
  display: flex;
  align-items: center;
  gap: var(--od-space-6);
  font-size: var(--od-text-xs);
  font-weight: var(--od-weight-medium);
  color: var(--otv-text-2);
}
.otv-apps-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--od-space-10);
  padding: var(--od-space-32) var(--od-space-20);
  border-radius: var(--otv-radius-md);
  background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle);
  text-align: center;
}
.otv-apps-run-receipt {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--od-space-8);
  padding: var(--od-space-12);
  border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-apps-receipt-item {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-2);
  font-size: var(--od-text-xs);
  color: var(--otv-text-2);
}
.otv-apps-receipt-val {
  font-family: var(--otv-font-mono);
  color: var(--otv-text-1);
  font-weight: var(--od-weight-semibold);
}
.otv-apps-draft-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-10);
  flex-wrap: wrap;
  margin-top: var(--od-space-10);
}
.otv-apps-draft-link {
  display: inline-flex;
  align-items: center;
  gap: var(--od-space-4);
  padding: var(--od-space-6) var(--od-space-10);
  border-radius: var(--otv-radius-sm);
  border: 1px solid var(--od-accent);
  background: var(--otv-surface-1);
  color: var(--od-accent);
  font-size: var(--od-text-xs);
  font-weight: var(--od-weight-semibold);
  text-decoration: none;
}
`;

export type AiAppsTab = 'all' | 'apps' | 'workspace';

export interface AiAppsPageProps {
  initialTemplates?: PublishedTemplateSummary[];
  initialSelected?: PublishedTemplateDetail | null;
  initialRunResult?: RunTemplateAppResponse | null;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
  initialPublishOpen?: boolean;
}

function DraftProjectLink({ to, label }: { to: string; label: string }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return (
      <Link to={to} className="otv-apps-draft-link" data-testid="open-draft-project-btn">
        <span>{label}</span>
        <RiArrowRightUpLine size={14} aria-hidden="true" />
      </Link>
    );
  }
  return (
    <a href={to} className="otv-apps-draft-link" data-testid="open-draft-project-btn">
      <span>{label}</span>
      <RiArrowRightUpLine size={14} aria-hidden="true" />
    </a>
  );
}

function buildInitialFormValues(schema: readonly TemplateInputField[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of schema) {
    if (field.defaultValue !== undefined) {
      values[field.key] = String(field.defaultValue);
    } else if (field.type === 'aspect_ratio') {
      values[field.key] = '16:9';
    } else {
      values[field.key] = '';
    }
  }
  return values;
}

function buildRawInputs(
  schema: readonly TemplateInputField[],
  formValues: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  for (const field of schema) {
    const val = formValues[field.key] ?? '';
    if (val === '' && !field.required) continue;
    raw[field.key] = field.type === 'number' && val.trim() !== '' ? Number(val) : val;
  }
  return raw;
}

function AiAppFieldControl({
  field,
  value,
  disabled,
  placeholder,
  selectPlaceholder,
  onChange,
}: {
  field: TemplateInputField;
  value: string;
  disabled: boolean;
  placeholder: string;
  selectPlaceholder: string;
  onChange: (next: string) => void;
}) {
  if (field.type === 'textarea') {
    return (
      <textarea
        className="otv-input"
        rows={3}
        value={value}
        disabled={disabled}
        placeholder={field.placeholder || placeholder}
        data-testid={`ai-app-field-${field.key}`}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  if (field.type === 'select') {
    return (
      <select
        className="otv-input"
        value={value}
        disabled={disabled}
        data-testid={`ai-app-field-${field.key}`}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{selectPlaceholder}</option>
        {(field.options ?? []).map((opt) => (
          <option key={opt} value={opt}>{opt}</option>
        ))}
      </select>
    );
  }
  if (field.type === 'aspect_ratio') {
    return (
      <select
        className="otv-input"
        value={value}
        disabled={disabled}
        data-testid={`ai-app-field-${field.key}`}
        onChange={(e) => onChange(e.target.value)}
      >
        {ASPECT_RATIO_OPTIONS.map((ratio) => (
          <option key={ratio} value={ratio}>{ratio}</option>
        ))}
      </select>
    );
  }
  if (field.type === 'number') {
    return (
      <input
        className="otv-input"
        type="number"
        value={value}
        disabled={disabled}
        min={field.min}
        max={field.max}
        placeholder={field.placeholder}
        data-testid={`ai-app-field-${field.key}`}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <input
      className="otv-input"
      type={field.type === 'image_url' ? 'url' : 'text'}
      value={value}
      disabled={disabled}
      placeholder={field.placeholder || (field.type === 'image_url' ? placeholder : undefined)}
      data-testid={`ai-app-field-${field.key}`}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function AiAppsPage({
  initialTemplates,
  initialSelected = null,
  initialRunResult = null,
  roleOverride,
  initialPublishOpen = false,
}: AiAppsPageProps = {}) {
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const storeIsViewer = useIsCloudViewer();
  const isViewer = roleOverride ? roleOverride === 'viewer' : storeIsViewer;
  const copy = getSyncAppsCopy(locale).appsPage;

  const isCloud = isCloudDomMarker() || initialTemplates !== undefined || initialSelected !== null;

  const [tab, setTab] = useState<AiAppsTab>('all');
  const [category, setCategory] = useState('');
  const [templates, setTemplates] = useState<PublishedTemplateSummary[]>(initialTemplates ?? []);
  const [loading, setLoading] = useState(initialTemplates === undefined && isCloudDomMarker());
  const [error, setError] = useState<string | null>(null);
  const [publishOpen, setPublishOpen] = useState(initialPublishOpen);

  const [selected, setSelected] = useState<PublishedTemplateDetail | null>(initialSelected);
  const [detailLoading, setDetailLoading] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, string>>(() =>
    initialSelected ? buildInitialFormValues(initialSelected.inputSchema) : {},
  );
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<RunTemplateAppResponse | null>(initialRunResult);
  const lastRun = runResult?.run ?? null;
  const draftProjectPath = runResult?.createdProjectId
    ? buildWorkspacePath(runResult.createdProjectId, 'canvas', runResult.canvasId)
    : null;

  const loadTemplates = useCallback(async () => {
    if (!isCloudDomMarker()) return;
    setLoading(true);
    setError(null);
    try {
      const list = await listCloudTemplates({
        appMode: tab === 'apps' ? true : undefined,
        scope: tab === 'workspace' ? 'workspace' : 'all',
        category: category || undefined,
      });
      setTemplates(list);
    } catch (err) {
      // fail-open: preserve previously loaded catalog while displaying localized error.
      setError(err instanceof CloudSyncAppsApiError ? err.message : copy.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [category, copy.loadFailed, tab]);

  useEffect(() => {
    if (initialTemplates !== undefined) return;
    if (!isCloudDomMarker()) return;
    void loadTemplates();
  }, [initialTemplates, loadTemplates]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const tpl of templates) {
      if (tpl.category) set.add(tpl.category);
    }
    return [...set].sort();
  }, [templates]);

  const visibleTemplates = useMemo(() => {
    return templates.filter((tpl) => {
      if (tab === 'apps' && !tpl.appMode) return false;
      if (tab === 'workspace' && !tpl.isOwner && tpl.visibility !== 'workspace') return false;
      if (category && tpl.category !== category) return false;
      return true;
    });
  }, [category, tab, templates]);

  const handleOpenTemplate = async (item: PublishedTemplateSummary) => {
    setDetailLoading(true);
    setError(null);
    setRunError(null);
    setRunResult(null);
    try {
      const detail = await getCloudTemplate(item.id);
      setSelected(detail);
      setFormValues(buildInitialFormValues(detail.inputSchema));
    } catch (err) {
      // fail-open: keep catalog visible when template detail load fails.
      setError(err instanceof CloudSyncAppsApiError ? err.message : copy.detailLoadFailed);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRunApp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || isViewer || running) return;
    setRunError(null);
    setRunResult(null);

    const validated = validateAppFormInputs(
      selected.inputSchema,
      buildRawInputs(selected.inputSchema, formValues),
    );
    if (!validated.ok) {
      setRunError(validated.error || copy.invalidInputFallback);
      return;
    }

    setRunning(true);
    try {
      const result = await runCloudTemplateApp(selected.id, validated.values, {
        createProject: true,
      });
      setRunResult(result);
      setSelected((prev) => (prev ? { ...prev, runCount: prev.runCount + 1 } : prev));
      setTemplates((prev) =>
        prev.map((item) => (item.id === selected.id ? { ...item, runCount: item.runCount + 1 } : item)),
      );
    } catch (err) {
      if (
        err instanceof CloudSyncAppsApiError &&
        (err.status === 402 || err.code === 'INSUFFICIENT_BALANCE')
      ) {
        setRunError(copy.insufficientBalance);
      } else {
        // fail-open: preserve form values and show localized run error.
        setRunError(err instanceof CloudSyncAppsApiError ? err.message : copy.runFailed);
      }
    } finally {
      setRunning(false);
    }
  };

  if (!isCloud) {
    return (
      <div className="otv-apps-page" data-testid="ai-apps-cloud-only">
        <LazyStyle id="otv-ai-apps-page" css={AI_APPS_CSS} />
        <div className="otv-apps-empty">
          <RiCloudLine size={28} aria-hidden="true" />
          <h1 className="otv-apps-card-title">{copy.cloudOnlyTitle}</h1>
          <p className="otv-apps-card-summary">{copy.cloudOnlyDesc}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="otv-apps-page" data-testid="ai-apps-page">
      <LazyStyle id="otv-ai-apps-page" css={AI_APPS_CSS} />
      <div className="otv-apps-header">
        <div>
          <h1 className="otv-apps-title">{copy.title}</h1>
          <p className="otv-apps-sub">{copy.subtitle}</p>
        </div>
        <div className="otv-apps-actions">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading}
            icon={<RiRefreshLine size={14} aria-hidden="true" />}
            onClick={() => void loadTemplates()}
          >
            {copy.refresh}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={isViewer}
            title={isViewer ? copy.viewerPublishDisabled : publishOpen ? copy.closePublish : copy.openPublish}
            icon={<RiUploadCloud2Line size={14} aria-hidden="true" />}
            data-testid="ai-apps-publish-toggle"
            onClick={() => {
              if (isViewer) return;
              setPublishOpen((prev) => !prev);
            }}
          >
            {publishOpen ? copy.closePublish : copy.openPublish}
          </Button>
        </div>
      </div>

      {publishOpen && (
        <Suspense fallback={null}>
          <LazyTemplatePublishPanel
            defaultTitle={project?.name ?? ''}
            roleOverride={roleOverride}
            onClose={() => setPublishOpen(false)}
            onPublished={({ template }) => {
              setTemplates((prev) => [template, ...prev.filter((item) => item.id !== template.id)]);
            }}
          />
        </Suspense>
      )}

      {error && <Alert variant="error" compact>{error}</Alert>}

      {selected ? (
        <form className="otv-apps-form-card" onSubmit={(e) => void handleRunApp(e)} data-testid="ai-app-form-view">
          <div className="otv-apps-card-head">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-6)' }}>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon={<RiArrowLeftLine size={14} aria-hidden="true" />}
                onClick={() => {
                  setSelected(null);
                  setRunError(null);
                  setRunResult(null);
                }}
              >
                {copy.backToList}
              </Button>
              <h2 className="otv-apps-title">{selected.title}</h2>
              {selected.summary && <p className="otv-apps-sub">{selected.summary}</p>}
            </div>
            <div className="otv-apps-pills">
              <span className="otv-apps-pill is-accent" data-testid="ai-app-share-badge">
                {copy.shareBpsLabel(formatShareBpsPercent(selected.revenueShareBps))}
              </span>
              <span className="otv-apps-pill">{copy.runCountLabel(selected.runCount)}</span>
            </div>
          </div>

          <div className="otv-apps-field">
            <span className="otv-apps-card-title">{copy.runFormTitle}</span>
            <span className="otv-apps-card-summary">{copy.runFormDesc}</span>
          </div>

          {selected.inputSchema.length === 0 ? (
            <span className="otv-apps-meta">{copy.noInputsNeeded}</span>
          ) : (
            selected.inputSchema.map((field) => (
              <label key={field.key} className="otv-apps-field">
                <span className="otv-apps-label-row">
                  <span>{field.label}</span>
                  {field.required && <span className="otv-apps-pill">{copy.requiredMarker}</span>}
                </span>
                <AiAppFieldControl
                  field={field}
                  value={formValues[field.key] ?? ''}
                  disabled={isViewer || running}
                  placeholder={copy.imageUrlPlaceholder}
                  selectPlaceholder={copy.selectPlaceholder}
                  onChange={(next) => setFormValues((prev) => ({ ...prev, [field.key]: next }))}
                />
              </label>
            ))
          )}

          {isViewer && <Alert variant="warning" compact>{copy.viewerRunDisabled}</Alert>}
          {runError && <Alert variant="error" compact>{runError}</Alert>}
          {lastRun && (
            <div data-testid="ai-app-run-receipt">
              <Alert variant="success" title={copy.runSuccessTitle}>
                <div className="otv-apps-run-receipt">
                  <div className="otv-apps-receipt-item">
                    <span>{copy.runIdLabel}</span>
                    <span className="otv-apps-receipt-val">{lastRun.id}</span>
                  </div>
                  <div className="otv-apps-receipt-item">
                    <span>{copy.runStatusLabel}</span>
                    <span className="otv-apps-receipt-val">{lastRun.status}</span>
                  </div>
                  <div className="otv-apps-receipt-item">
                    <span>{copy.runChargeLabel}</span>
                    <span className="otv-apps-receipt-val">{formatMicroCnyCompact(lastRun.chargeMicro)}</span>
                  </div>
                  <div className="otv-apps-receipt-item">
                    <span>{copy.runCreatorShareLabel}</span>
                    <span className="otv-apps-receipt-val">{formatMicroCnyCompact(lastRun.creatorShareMicro)}</span>
                  </div>
                </div>
                {draftProjectPath && (
                  <div className="otv-apps-draft-row">
                    <span className="otv-apps-meta">{copy.createdProjectHint}</span>
                    <DraftProjectLink to={draftProjectPath} label={copy.openDraftProject} />
                  </div>
                )}
              </Alert>
            </div>
          )}

          <div className="otv-apps-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={running}
              onClick={() => {
                setFormValues(buildInitialFormValues(selected.inputSchema));
                setRunError(null);
              }}
            >
              {copy.resetForm}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={isViewer || running}
              title={isViewer ? copy.viewerRunDisabled : copy.runButton}
              icon={<RiPlayLine size={14} aria-hidden="true" />}
              data-testid="ai-app-run-btn"
            >
              {running ? copy.runningButton : copy.runButton}
            </Button>
          </div>
        </form>
      ) : (
        <Tabs
          value={tab}
          variant="line"
          size="small"
          onValueChange={(next) => {
            if (next === 'all' || next === 'apps' || next === 'workspace') setTab(next);
          }}
        >
          <div className="otv-apps-toolbar">
            <TabsList>
              <TabsTrigger value="all" data-testid="ai-apps-tab-all">{copy.tabs.all}</TabsTrigger>
              <TabsTrigger value="apps" data-testid="ai-apps-tab-apps">{copy.tabs.apps}</TabsTrigger>
              <TabsTrigger value="workspace" data-testid="ai-apps-tab-workspace">{copy.tabs.workspace}</TabsTrigger>
              <TabsIndicator />
            </TabsList>
            <select
              className="otv-input"
              aria-label={copy.categoryFilterLabel}
              value={category}
              data-testid="ai-apps-category-filter"
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">{copy.categoryAll}</option>
              {categories.map((cat) => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>

          <TabsPanel value={tab}>
            {visibleTemplates.length === 0 ? (
              <div className="otv-apps-empty" data-testid="ai-apps-empty">
                <RiApps2AiLine size={28} aria-hidden="true" />
                <h2 className="otv-apps-card-title">{copy.emptyTitle}</h2>
                <p className="otv-apps-card-summary">{copy.emptyDesc}</p>
              </div>
            ) : (
              <div className="otv-apps-grid" data-testid="ai-apps-grid">
                {visibleTemplates.map((tpl) => (
                  <article key={tpl.id} className="otv-apps-card" data-testid={`ai-app-card-${tpl.id}`}>
                    <div className="otv-apps-card-head">
                      <h2 className="otv-apps-card-title">{tpl.title}</h2>
                      <span className="otv-apps-pill is-accent">
                        {copy.shareBpsLabel(formatShareBpsPercent(tpl.revenueShareBps))}
                      </span>
                    </div>
                    {tpl.summary && <p className="otv-apps-card-summary">{tpl.summary}</p>}
                    <div className="otv-apps-pills">
                      <span className="otv-apps-pill">
                        {tpl.appMode ? copy.appBadge : copy.templateBadge}
                      </span>
                      <span className="otv-apps-pill">
                        {tpl.visibility === 'public' ? (
                          <RiGlobalLine size={11} aria-hidden="true" />
                        ) : (
                          <RiLockLine size={11} aria-hidden="true" />
                        )}
                        {tpl.visibility === 'public' ? copy.publicBadge : copy.workspaceBadge}
                      </span>
                      <span className="otv-apps-pill">{tpl.category}</span>
                      {tpl.isOwner && <span className="otv-apps-pill">{copy.ownerBadge}</span>}
                    </div>
                    <div className="otv-apps-card-foot">
                      <span className="otv-apps-meta">
                        {copy.runCountLabel(tpl.runCount)} · {copy.fieldCountLabel(tpl.inputSchema.length)}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={detailLoading}
                        data-testid={`ai-app-open-${tpl.id}`}
                        onClick={() => void handleOpenTemplate(tpl)}
                      >
                        {copy.openAppCta}
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </TabsPanel>
        </Tabs>
      )}
    </div>
  );
}

export default AiAppsPage;
