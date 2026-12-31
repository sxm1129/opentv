import { useMemo, useState, type FormEvent } from 'react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiShieldCheckLine from 'open-design-ui/icons/shield-check-line';
import RiUploadCloud2Line from 'open-design-ui/icons/upload-cloud-2-line';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  DEFAULT_REVENUE_SHARE_BPS,
  MAX_REVENUE_SHARE_BPS,
  sanitizeCanvasForTemplatePublish,
  validateTemplateInputSchema,
  type PublishedTemplateSummary,
  type TemplateInputField,
  type TemplateInputType,
  type TemplateVisibility,
} from '../../../../shared/sync-and-apps.ts';
import {
  CloudSyncAppsApiError,
  formatShareBpsPercent,
  publishCloudTemplate,
} from '../../api/cloud-sync-apps';
import { getSyncAppsCopy } from '../../i18n/sync-apps';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { LazyStyle } from '../common/LazyStyle';

const CATEGORY_RE = /^[a-z0-9_-]{1,32}$/;
const INPUT_TYPES: readonly TemplateInputType[] = [
  'text',
  'textarea',
  'select',
  'image_url',
  'aspect_ratio',
  'number',
];

const PUBLISH_PANEL_CSS = `
.otv-tpp-panel {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-14);
  padding: var(--od-space-16);
  border-radius: var(--otv-radius-md);
  background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle);
}
.otv-tpp-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--od-space-10);
}
.otv-tpp-title {
  margin: 0;
  font-size: var(--od-text-lg);
  font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1);
}
.otv-tpp-sub {
  margin: var(--od-space-4) 0 0;
  font-size: var(--od-text-xs);
  color: var(--otv-text-3);
  line-height: var(--od-leading-body);
}
.otv-tpp-sanitize {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-4);
  padding: var(--od-space-10) var(--od-space-12);
  border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-tpp-sanitize-head {
  display: flex;
  align-items: center;
  gap: var(--od-space-6);
  font-size: var(--od-text-xs);
  font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1);
}
.otv-tpp-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--od-space-4);
  padding: 2px var(--od-space-8);
  border-radius: var(--otv-radius-pill);
  border: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-1);
  color: var(--od-accent);
  font-size: var(--od-text-xs);
  font-weight: var(--od-weight-medium);
}
.otv-tpp-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--od-space-10);
}
.otv-tpp-field {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-4);
}
.otv-tpp-field--full { grid-column: 1 / -1; }
.otv-tpp-label {
  font-size: var(--od-text-xs);
  font-weight: var(--od-weight-medium);
  color: var(--otv-text-2);
}
.otv-tpp-check {
  display: inline-flex;
  align-items: center;
  gap: var(--od-space-6);
  font-size: var(--od-text-xs);
  color: var(--otv-text-2);
  cursor: pointer;
}
.otv-tpp-schema-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-8);
  flex-wrap: wrap;
}
.otv-tpp-schema-row {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-8);
  padding: var(--od-space-10);
  border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-tpp-schema-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--od-space-8);
}
.otv-tpp-row-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-8);
}
.otv-tpp-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--od-space-8);
}
@media (max-width: 720px) {
  .otv-tpp-grid, .otv-tpp-schema-grid { grid-template-columns: 1fr; }
}
`;

interface DraftSchemaField {
  id: number;
  key: string;
  label: string;
  type: TemplateInputType;
  required: boolean;
  optionsText: string;
  defaultValue: string;
  minText: string;
  maxText: string;
  nodeId: string;
}

export interface TemplatePublishPanelProps {
  canvas?: Record<string, unknown> | null;
  defaultTitle?: string;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
  initialSchema?: TemplateInputField[];
  onPublished?: (result: { template: PublishedTemplateSummary; strippedCount: number }) => void;
  onClose?: () => void;
}

function toDraftFields(initial?: TemplateInputField[]): DraftSchemaField[] {
  if (!initial?.length) return [];
  return initial.map((field, idx) => ({
    id: idx + 1,
    key: field.key,
    label: field.label,
    type: field.type,
    required: Boolean(field.required),
    optionsText: field.options?.join(', ') ?? '',
    defaultValue: field.defaultValue !== undefined ? String(field.defaultValue) : '',
    minText: field.min !== undefined ? String(field.min) : '',
    maxText: field.max !== undefined ? String(field.max) : '',
    nodeId: field.nodeId ?? '',
  }));
}

function buildSchemaEntries(drafts: readonly DraftSchemaField[]): TemplateInputField[] {
  return drafts.map((draft) => {
    const entry: TemplateInputField = {
      key: draft.key.trim(),
      label: draft.label.trim() || draft.key.trim(),
      type: draft.type,
      ...(draft.required ? { required: true } : {}),
      ...(draft.nodeId.trim() ? { nodeId: draft.nodeId.trim() } : {}),
    };
    if (draft.type === 'select' && draft.optionsText.trim()) {
      entry.options = draft.optionsText.split(',').map((opt) => opt.trim()).filter(Boolean);
    }
    if (draft.type === 'number') {
      if (draft.minText.trim() !== '') entry.min = Number(draft.minText);
      if (draft.maxText.trim() !== '') entry.max = Number(draft.maxText);
      if (draft.defaultValue.trim() !== '') entry.defaultValue = Number(draft.defaultValue);
    } else if (draft.defaultValue.trim() !== '') {
      entry.defaultValue = draft.defaultValue;
    }
    return entry;
  });
}

export function TemplatePublishPanel({
  canvas,
  defaultTitle = '',
  roleOverride,
  initialSchema,
  onPublished,
  onClose,
}: TemplatePublishPanelProps) {
  const locale = useAppStore((s) => s.locale);
  const storeCanvas = useAppStore((s) => s.getActiveCanvas());
  const storeIsViewer = useIsCloudViewer();
  const isViewer = roleOverride ? roleOverride === 'viewer' : storeIsViewer;
  const copy = getSyncAppsCopy(locale).publishPanel;

  const effectiveCanvas =
    canvas !== undefined ? canvas : storeCanvas ? (storeCanvas as unknown as Record<string, unknown>) : null;
  const sanitizePreview = useMemo(
    () => (effectiveCanvas ? sanitizeCanvasForTemplatePublish(effectiveCanvas) : null),
    [effectiveCanvas],
  );

  const [title, setTitle] = useState(defaultTitle);
  const [summary, setSummary] = useState('');
  const [category, setCategory] = useState('short-drama');
  const [visibility, setVisibility] = useState<TemplateVisibility>('workspace');
  const [appMode, setAppMode] = useState(true);
  const [revenueShareBpsText, setRevenueShareBpsText] = useState(String(DEFAULT_REVENUE_SHARE_BPS));
  const [fields, setFields] = useState<DraftSchemaField[]>(() => toDraftFields(initialSchema));
  const [nextFieldId, setNextFieldId] = useState(() => (initialSchema?.length ?? 0) + 1);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const parsedBps = Number(revenueShareBpsText);
  const sharePreviewPct =
    Number.isInteger(parsedBps) && parsedBps >= 0 && parsedBps <= MAX_REVENUE_SHARE_BPS
      ? formatShareBpsPercent(parsedBps)
      : '—';

  const addField = () => {
    if (fields.length >= 16) {
      setError(copy.schemaMaxReached);
      return;
    }
    setError(null);
    setFields((prev) => [
      ...prev,
      {
        id: nextFieldId,
        key: '',
        label: '',
        type: 'text',
        required: true,
        optionsText: '',
        defaultValue: '',
        minText: '',
        maxText: '',
        nodeId: '',
      },
    ]);
    setNextFieldId((n) => n + 1);
  };

  const updateField = (id: number, patch: Partial<DraftSchemaField>) => {
    setFields((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const removeField = (id: number) => {
    setFields((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isViewer || submitting) return;
    setError(null);
    setSuccess(null);

    if (!effectiveCanvas) {
      setError(copy.canvasRequired);
      return;
    }
    const trimmedTitle = title.trim();
    if (!trimmedTitle || trimmedTitle.length > 120) {
      setError(copy.titleRequired);
      return;
    }
    const trimmedCategory = category.trim().toLowerCase();
    if (!CATEGORY_RE.test(trimmedCategory)) {
      setError(copy.categoryInvalid);
      return;
    }
    if (!Number.isInteger(parsedBps) || parsedBps < 0 || parsedBps > MAX_REVENUE_SHARE_BPS) {
      setError(copy.revenueShareInvalid);
      return;
    }
    const schemaCheck = validateTemplateInputSchema(buildSchemaEntries(fields));
    if (!schemaCheck.ok) {
      setError(schemaCheck.error);
      return;
    }

    setSubmitting(true);
    try {
      const result = await publishCloudTemplate({
        title: trimmedTitle,
        summary: summary.trim() || undefined,
        category: trimmedCategory,
        visibility,
        appMode,
        revenueShareBps: parsedBps,
        inputSchema: schemaCheck.schema,
        canvas: effectiveCanvas,
      });
      setSuccess(copy.publishSuccess(result.template.title, result.strippedCount));
      onPublished?.(result);
    } catch (err) {
      // fail-open: preserve form inputs and show localized publish failure.
      setError(err instanceof CloudSyncAppsApiError ? err.message : copy.publishFailed);
    } finally {
      setSubmitting(false);
    }
  };

  const strippedCount = sanitizePreview?.strippedCount ?? 0;

  return (
    <form className="otv-tpp-panel" onSubmit={(e) => void handleSubmit(e)} data-testid="template-publish-panel">
      <LazyStyle id="otv-template-publish-panel" css={PUBLISH_PANEL_CSS} />
      <div className="otv-tpp-head">
        <div>
          <h2 className="otv-tpp-title">{copy.title}</h2>
          <p className="otv-tpp-sub">{copy.subtitle}</p>
        </div>
        {onClose && (
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            aria-label={copy.close}
            title={copy.close}
            icon={<RiCloseLine size={15} aria-hidden="true" />}
            onClick={onClose}
          />
        )}
      </div>

      <div className="otv-tpp-sanitize" data-testid="template-publish-sanitize-preview">
        <div className="otv-tpp-sanitize-head">
          <RiShieldCheckLine size={14} aria-hidden="true" />
          <span>{copy.sanitizedTitle}</span>
          <span className="otv-tpp-pill" data-testid="template-publish-stripped-count">
            {strippedCount}
          </span>
        </div>
        <span className="otv-tpp-sub">
          {strippedCount > 0 ? copy.sanitizedCount(strippedCount) : copy.sanitizedNone}
        </span>
        <span className="otv-tpp-sub">{copy.sanitizedHint}</span>
      </div>

      <div className="otv-tpp-grid">
        <label className="otv-tpp-field">
          <span className="otv-tpp-label">{copy.titleLabel}</span>
          <input
            className="otv-input"
            value={title}
            maxLength={120}
            placeholder={copy.titlePlaceholder}
            disabled={isViewer}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="template-publish-title"
          />
        </label>

        <label className="otv-tpp-field">
          <span className="otv-tpp-label">{copy.categoryLabel}</span>
          <input
            className="otv-input"
            value={category}
            maxLength={32}
            placeholder={copy.categoryPlaceholder}
            disabled={isViewer}
            onChange={(e) => setCategory(e.target.value)}
            data-testid="template-publish-category"
          />
        </label>

        <label className="otv-tpp-field otv-tpp-field--full">
          <span className="otv-tpp-label">{copy.summaryLabel}</span>
          <textarea
            className="otv-input"
            rows={2}
            maxLength={1000}
            value={summary}
            placeholder={copy.summaryPlaceholder}
            disabled={isViewer}
            onChange={(e) => setSummary(e.target.value)}
            data-testid="template-publish-summary"
          />
        </label>

        <label className="otv-tpp-field">
          <span className="otv-tpp-label">{copy.visibilityLabel}</span>
          <select
            className="otv-input"
            value={visibility}
            disabled={isViewer}
            onChange={(e) => setVisibility(e.target.value === 'public' ? 'public' : 'workspace')}
            data-testid="template-publish-visibility"
          >
            <option value="workspace">{copy.visibilityWorkspace}</option>
            <option value="public">{copy.visibilityPublic}</option>
          </select>
        </label>

        <label className="otv-tpp-field">
          <span className="otv-tpp-label">{copy.revenueShareLabel}</span>
          <input
            className="otv-input"
            type="number"
            min={0}
            max={MAX_REVENUE_SHARE_BPS}
            step={50}
            value={revenueShareBpsText}
            disabled={isViewer}
            onChange={(e) => setRevenueShareBpsText(e.target.value)}
            data-testid="template-publish-revenue-share"
          />
          <span className="otv-tpp-sub">{copy.revenueShareHint(sharePreviewPct)}</span>
        </label>

        <div className="otv-tpp-field otv-tpp-field--full">
          <label className="otv-tpp-check">
            <input
              type="checkbox"
              checked={appMode}
              disabled={isViewer}
              onChange={(e) => setAppMode(e.target.checked)}
              data-testid="template-publish-app-mode"
            />
            <span>{copy.appModeLabel}</span>
          </label>
          <span className="otv-tpp-sub">{copy.appModeHint}</span>
        </div>
      </div>

      <div className="otv-tpp-field">
        <div className="otv-tpp-schema-head">
          <span className="otv-tpp-label">{copy.schemaTitle}</span>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={isViewer || fields.length >= 16}
            icon={<RiAddLine size={13} aria-hidden="true" />}
            data-testid="template-publish-add-field"
            onClick={addField}
          >
            {copy.addField}
          </Button>
        </div>
        {fields.length === 0 ? (
          <span className="otv-tpp-sub">{copy.emptySchemaHint}</span>
        ) : (
          fields.map((field) => (
            <div key={field.id} className="otv-tpp-schema-row" data-testid={`template-schema-field-${field.id}`}>
              <div className="otv-tpp-schema-grid">
                <input
                  className="otv-input"
                  value={field.key}
                  disabled={isViewer}
                  placeholder={copy.fieldKeyPlaceholder}
                  aria-label={copy.fieldKeyLabel}
                  onChange={(e) => updateField(field.id, { key: e.target.value })}
                />
                <input
                  className="otv-input"
                  value={field.label}
                  disabled={isViewer}
                  placeholder={copy.fieldLabelPlaceholder}
                  aria-label={copy.fieldLabelLabel}
                  onChange={(e) => updateField(field.id, { label: e.target.value })}
                />
                <select
                  className="otv-input"
                  value={field.type}
                  disabled={isViewer}
                  aria-label={copy.fieldTypeLabel}
                  onChange={(e) => updateField(field.id, { type: e.target.value as TemplateInputType })}
                >
                  {INPUT_TYPES.map((type) => (
                    <option key={type} value={type}>{copy.fieldTypes[type]}</option>
                  ))}
                </select>
              </div>
              <div className="otv-tpp-schema-grid">
                <input
                  className="otv-input"
                  value={field.defaultValue}
                  disabled={isViewer}
                  placeholder={copy.fieldDefaultLabel}
                  aria-label={copy.fieldDefaultLabel}
                  onChange={(e) => updateField(field.id, { defaultValue: e.target.value })}
                />
                <input
                  className="otv-input"
                  value={field.nodeId}
                  disabled={isViewer}
                  placeholder={copy.fieldNodeIdPlaceholder}
                  aria-label={copy.fieldNodeIdLabel}
                  onChange={(e) => updateField(field.id, { nodeId: e.target.value })}
                />
                {field.type === 'select' && (
                  <input
                    className="otv-input"
                    value={field.optionsText}
                    disabled={isViewer}
                    placeholder={copy.fieldOptionsPlaceholder}
                    aria-label={copy.fieldOptionsLabel}
                    onChange={(e) => updateField(field.id, { optionsText: e.target.value })}
                  />
                )}
                {field.type === 'number' && (
                  <div style={{ display: 'flex', gap: 'var(--od-space-6)' }}>
                    <input
                      className="otv-input"
                      type="number"
                      value={field.minText}
                      disabled={isViewer}
                      placeholder={copy.fieldMinLabel}
                      aria-label={copy.fieldMinLabel}
                      onChange={(e) => updateField(field.id, { minText: e.target.value })}
                    />
                    <input
                      className="otv-input"
                      type="number"
                      value={field.maxText}
                      disabled={isViewer}
                      placeholder={copy.fieldMaxLabel}
                      aria-label={copy.fieldMaxLabel}
                      onChange={(e) => updateField(field.id, { maxText: e.target.value })}
                    />
                  </div>
                )}
              </div>
              <div className="otv-tpp-row-actions">
                <label className="otv-tpp-check">
                  <input
                    type="checkbox"
                    checked={field.required}
                    disabled={isViewer}
                    onChange={(e) => updateField(field.id, { required: e.target.checked })}
                  />
                  <span>{copy.fieldRequiredLabel}</span>
                </label>
                <IconButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={isViewer}
                  aria-label={copy.removeField}
                  title={copy.removeField}
                  icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                  onClick={() => removeField(field.id)}
                />
              </div>
            </div>
          ))
        )}
      </div>

      {isViewer && <Alert variant="warning" compact>{copy.viewerPublishDisabled}</Alert>}
      {error && <Alert variant="error" compact>{error}</Alert>}
      {success && <Alert variant="success" compact>{success}</Alert>}

      <div className="otv-tpp-footer">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={isViewer || submitting || !effectiveCanvas}
          title={isViewer ? copy.viewerPublishDisabled : !effectiveCanvas ? copy.canvasRequired : copy.publishButton}
          icon={<RiUploadCloud2Line size={14} aria-hidden="true" />}
          data-testid="template-publish-submit"
        >
          {submitting ? copy.publishingButton : copy.publishButton}
        </Button>
      </div>
    </form>
  );
}

export default TemplatePublishPanel;
