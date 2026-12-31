import { lazy, Suspense, use, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiBox3Line from 'open-design-ui/icons/box-3-line';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiLandscapeLine from 'open-design-ui/icons/landscape-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiLockUnlockLine from 'open-design-ui/icons/lock-unlock-line';
import RiMicLine from 'open-design-ui/icons/mic-line';
import RiPencilLine from 'open-design-ui/icons/pencil-line';
import RiSparkling2Line from 'open-design-ui/icons/sparkling-2-line';
import RiUserLine from 'open-design-ui/icons/user-line';
import { Alert } from 'open-design-ui/alert';
import { Badge } from 'open-design-ui/badge';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { IconButton } from 'open-design-ui/icon-button';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import type { CanvasDocument, StoryEntity } from '@shared/types';
import { api } from '../../api/client';
import { isCloudDomMarker } from '../../api/transport';
import { getCastBibleCopy } from '../../i18n/cast-bible';
import { PortalContainer } from '../../productRoot';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { displayNodeLabel } from '../../utils/nodeVisuals';
import { LazyStyle } from '../common/LazyStyle';

const LazySeriesDamActions = lazy(() =>
  import('./SeriesDamActions').then((m) => ({ default: m.SeriesDamActions })),
);

const CAST_BIBLE_CSS = `
.otv-cast-backdrop { position: fixed; inset: 0; z-index: 100; background: var(--otv-overlay-backdrop, var(--od-scrim, transparent)); }
.otv-cast-viewport { position: fixed; inset: 0; z-index: 100; display: flex; justify-content: flex-end; pointer-events: none; }
.otv-cast-drawer {
  pointer-events: auto; width: min(460px, 100vw); height: 100%; display: flex; flex-direction: column;
  background: var(--otv-surface-1); border-left: 1px solid var(--otv-border); color: var(--otv-text-1); outline: none; overflow: hidden;
}
.otv-cast-header {
  display: flex; align-items: flex-start; justify-content: space-between; gap: var(--od-space-10);
  padding: var(--od-space-14) var(--od-space-16); border-bottom: 1px solid var(--otv-border-subtle); flex-shrink: 0;
}
.otv-cast-header-text { display: flex; flex-direction: column; gap: var(--od-space-4); min-width: 0; }
.otv-cast-title {
  margin: 0; font-size: var(--od-text-lg); font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1); display: flex; align-items: center; gap: var(--od-space-8);
}
.otv-cast-subtitle { margin: 0; font-size: var(--od-text-xs); color: var(--otv-text-3); line-height: var(--od-leading-body); }
.otv-cast-body {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: var(--od-space-14) var(--od-space-16);
  display: flex; flex-direction: column; gap: var(--od-space-12);
}
.otv-cast-section {
  display: flex; flex-direction: column; gap: var(--od-space-8); padding: var(--od-space-12);
  border-radius: var(--otv-radius-md); background: var(--otv-surface-2); border: 1px solid var(--otv-border-subtle);
}
.otv-cast-section.is-locked { border-color: var(--otv-accent); background: var(--otv-accent-soft); }
.otv-cast-row { display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-8); flex-wrap: wrap; }
.otv-cast-row-start { display: flex; align-items: center; gap: var(--od-space-6); min-width: 0; flex-wrap: wrap; }
.otv-cast-section-title {
  font-size: var(--od-text-sm); font-weight: var(--od-weight-semibold); color: var(--otv-text-1);
  display: inline-flex; align-items: center; gap: var(--od-space-6);
}
.otv-cast-hint { margin: 0; font-size: var(--od-text-xs); color: var(--otv-text-2); line-height: var(--od-leading-body); }
.otv-cast-field { display: flex; flex-direction: column; gap: var(--od-space-4); }
.otv-cast-field-label { font-size: var(--od-text-xs); font-weight: var(--od-weight-medium); color: var(--otv-text-2); }
.otv-cast-textarea { width: 100%; resize: vertical; min-height: 62px; font-size: var(--od-text-xs); line-height: var(--od-leading-body); }
.otv-cast-pill {
  display: inline-flex; align-items: center; gap: var(--od-space-4); padding: 2px var(--od-space-8);
  border-radius: var(--otv-radius-pill); border: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-1); color: var(--otv-text-2); font-size: var(--od-text-xs); line-height: 1.4;
}
.otv-cast-pill.is-locked { border-color: var(--otv-accent); color: var(--otv-accent-text); background: var(--otv-accent-soft); }
.otv-cast-list { display: flex; flex-direction: column; gap: var(--od-space-8); }
.otv-cast-card {
  display: flex; flex-direction: column; gap: var(--od-space-8); padding: var(--od-space-10);
  border-radius: var(--otv-radius-md); background: var(--otv-surface-2); border: 1px solid var(--otv-border-subtle);
}
.otv-cast-card.is-locked { border-color: var(--otv-accent); }
.otv-cast-card-head { display: flex; align-items: flex-start; gap: var(--od-space-10); min-width: 0; }
.otv-cast-avatar {
  width: 52px; height: 52px; border-radius: var(--otv-radius-sm); border: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-1); color: var(--otv-text-3);
  display: flex; align-items: center; justify-content: center; overflow: hidden; flex-shrink: 0;
}
.otv-cast-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.otv-cast-card-meta { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--od-space-4); }
.otv-cast-card-name {
  font-size: var(--od-text-sm); font-weight: var(--od-weight-semibold); color: var(--otv-text-1);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.otv-cast-card-desc { margin: 0; font-size: var(--od-text-xs); color: var(--otv-text-2); line-height: var(--od-leading-body); }
.otv-cast-prompt-box {
  margin: 0; padding: var(--od-space-6) var(--od-space-8); border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-1); border: 1px solid var(--otv-border-subtle);
  font-size: var(--od-text-xs); color: var(--otv-text-2); line-height: var(--od-leading-body); overflow-wrap: anywhere;
}
.otv-cast-empty {
  display: flex; flex-direction: column; align-items: center; text-align: center; gap: var(--od-space-8);
  padding: var(--od-space-20) var(--od-space-14); border-radius: var(--otv-radius-md);
  border: 1px dashed var(--otv-border); background: var(--otv-surface-2);
}
.otv-cast-empty-title { margin: 0; font-size: var(--od-text-sm); font-weight: var(--od-weight-semibold); color: var(--otv-text-1); }
.otv-cast-checkbox { display: inline-flex; align-items: center; gap: var(--od-space-6); font-size: var(--od-text-xs); color: var(--otv-text-2); cursor: pointer; }
.otv-cast-error { font-size: var(--od-text-xs); color: var(--otv-danger); }
.otv-cast-kind-picks { display: flex; gap: var(--od-space-6); flex-wrap: wrap; }
`;

export type EntityFilter = 'all' | StoryEntity['kind'];

interface EntityDraft {
  id?: string;
  name: string;
  kind: StoryEntity['kind'];
  description: string;
  visualPrompt: string;
  voiceId: string;
}

const ENTITY_KINDS: readonly StoryEntity['kind'][] = ['character', 'scene', 'prop'];

const emptyDraft = (): EntityDraft => ({ name: '', kind: 'character', description: '', visualPrompt: '', voiceId: '' });

const draftFromEntity = (e: StoryEntity): EntityDraft => ({
  id: e.id, name: e.name, kind: e.kind, description: e.description, visualPrompt: e.visualPrompt, voiceId: e.voiceId ?? '',
});

function createEntityId(): string {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `ent-${random}`;
}

export function collectCanvasScriptText(canvas?: CanvasDocument): string {
  if (!canvas) return '';
  const chunks: string[] = [];
  const seen = new Set<string>();
  const push = (raw?: string) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    chunks.push(trimmed);
  };
  for (const node of canvas.nodes) {
    if (node.type !== 'script' && node.type !== 'director' && node.type !== 'text') continue;
    push(node.data.prompt);
    push(node.data.outputText);
    for (const shot of node.data.scriptShots ?? []) {
      push([shot.title, shot.visualPrompt || shot.scene, shot.dialogue].filter(Boolean).join(': '));
    }
  }
  return chunks.join('\n\n');
}

export function resolveEntityPreview(
  entity: StoryEntity,
  projectId: string,
  canvas?: CanvasDocument,
): { url?: string; refNodeLabel?: string } {
  const refNode = entity.refNodeId ? canvas?.nodes.find((n) => n.id === entity.refNodeId) : undefined;
  const refNodeLabel = refNode ? displayNodeLabel(refNode.data) : undefined;
  if (entity.refAssetPath) {
    return { url: api.getAssetFileUrl(projectId, { relativePath: entity.refAssetPath }), refNodeLabel };
  }
  const refImage = refNode?.data.outputAssets?.find((a) => a.kind === 'image');
  return refImage ? { url: api.getAssetFileUrl(projectId, refImage), refNodeLabel } : { refNodeLabel };
}

function EntityKindIcon({ kind, size = 18 }: { kind: StoryEntity['kind']; size?: number }) {
  if (kind === 'scene') return <RiLandscapeLine size={size} aria-hidden="true" />;
  if (kind === 'prop') return <RiBox3Line size={size} aria-hidden="true" />;
  return <RiUserLine size={size} aria-hidden="true" />;
}

export interface CastBibleDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLButtonElement | null>;
}

export function CastBibleDrawer({ open, onOpenChange, returnFocus }: CastBibleDrawerProps) {
  const project = useAppStore((s) => s.getActiveProject());
  const portalContainer = use(PortalContainer);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  if (!project) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={portalContainer}>
        <LazyStyle id="cast-bible-drawer" css={CAST_BIBLE_CSS} />
        <Dialog.Backdrop className="otv-cast-backdrop" />
        <Dialog.Viewport className="otv-cast-viewport">
          <Dialog.Popup
            className="otv-cast-drawer"
            data-testid="cast-bible-drawer"
            initialFocus={closeBtnRef}
            finalFocus={returnFocus}
            onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }}
          >
            <CastBibleDrawerContent
              open={open}
              onClose={() => onOpenChange(false)}
              closeBtnRef={closeBtnRef}
              useDialogTitle
            />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function CastBibleDrawerContent({
  open,
  onClose,
  closeBtnRef,
  useDialogTitle = false,
}: {
  open: boolean;
  onClose: () => void;
  closeBtnRef?: RefObject<HTMLButtonElement | null>;
  useDialogTitle?: boolean;
}) {
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const canvas = useAppStore((s) => s.getActiveCanvas());
  const updateProject = useAppStore((s) => s.updateProject);
  const updateCanvasConsistencyLock = useAppStore((s) => s.updateCanvasConsistencyLock);
  const extractEntities = useAppStore((s) => s.extractEntities);
  const isViewer = useIsCloudViewer();

  const [filter, setFilter] = useState<EntityFilter>('all');
  const [styleDraft, setStyleDraft] = useState('');
  const [savingLock, setSavingLock] = useState(false);
  const [savingStyle, setSavingStyle] = useState(false);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractText, setExtractText] = useState('');
  const [extractTouched, setExtractTouched] = useState(false);
  const [createNodes, setCreateNodes] = useState(true);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<EntityDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [savingEntity, setSavingEntity] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<string>>(() => new Set());

  const copy = getCastBibleCopy(locale);
  const entities = useMemo(() => project?.entities ?? [], [project?.entities]);
  const lock = canvas?.consistencyLock;
  const isLocked = Boolean(lock?.locked);
  const lockedIds = useMemo(() => lock?.characterIds ?? [], [lock?.characterIds]);
  const lockedIdSet = useMemo(() => new Set(lockedIds), [lockedIds]);
  const lockedEntityCount = useMemo(() => entities.filter((e) => lockedIdSet.has(e.id)).length, [entities, lockedIdSet]);
  const counts = useMemo(() => ({
    all: entities.length,
    character: entities.filter((e) => e.kind === 'character').length,
    scene: entities.filter((e) => e.kind === 'scene').length,
    prop: entities.filter((e) => e.kind === 'prop').length,
  }), [entities]);
  const filteredEntities = useMemo(
    () => (filter === 'all' ? entities : entities.filter((e) => e.kind === filter)),
    [entities, filter],
  );
  const seededScript = useMemo(() => collectCanvasScriptText(canvas), [canvas]);

  useEffect(() => {
    if (!open) return;
    setStyleDraft(lock?.stylePrompt ?? '');
    setExtractTouched(false);
    setExtractError(null);
    setDraftError(null);
    setConfirmDeleteId(null);
  }, [open, canvas?.id, lock?.stylePrompt]);

  useEffect(() => {
    if (open && !extractTouched) setExtractText(seededScript);
  }, [open, extractTouched, seededScript]);

  useEffect(() => {
    if (open && entities.length === 0) setExtractOpen(true);
  }, [open, entities.length]);

  if (!project) return null;

  const handleToggleLock = async () => {
    if (isViewer || !canvas || savingLock) return;
    setSavingLock(true);
    try {
      await updateCanvasConsistencyLock({ locked: !isLocked });
    } finally {
      setSavingLock(false);
    }
  };

  const handleSaveStyle = async () => {
    if (isViewer || !canvas || savingStyle) return;
    setSavingStyle(true);
    try {
      await updateCanvasConsistencyLock({ stylePrompt: styleDraft.trim() || undefined });
    } finally {
      setSavingStyle(false);
    }
  };

  const handleToggleEntityLock = async (entityId: string) => {
    if (isViewer || !canvas) return;
    const nextIds = lockedIdSet.has(entityId) ? lockedIds.filter((id) => id !== entityId) : [...lockedIds, entityId];
    await updateCanvasConsistencyLock({ characterIds: nextIds });
  };

  const handleExtract = async () => {
    if (isViewer || extracting) return;
    const text = extractText.trim();
    if (!text) {
      setExtractError(copy.extractNeedText);
      return;
    }
    setExtractError(null);
    setExtracting(true);
    try {
      const res = await extractEntities({ text, createCharacterNodes: createNodes });
      if (res.length > 0) setExtractOpen(false);
    } finally {
      setExtracting(false);
    }
  };

  const handleSaveDraft = async () => {
    if (isViewer || !editorDraft || savingEntity) return;
    const trimmedName = editorDraft.name.trim();
    if (!trimmedName) {
      setDraftError(copy.nameRequired);
      return;
    }
    setDraftError(null);
    setSavingEntity(true);
    const trimmedVoice = editorDraft.voiceId.trim();
    try {
      const nextEntities: StoryEntity[] = editorDraft.id
        ? entities.map((item) => item.id === editorDraft.id
          ? {
              ...item,
              name: trimmedName,
              kind: editorDraft.kind,
              description: editorDraft.description.trim(),
              visualPrompt: editorDraft.visualPrompt.trim(),
              voiceId: trimmedVoice || undefined,
            }
          : item)
        : [
            ...entities,
            {
              id: createEntityId(),
              name: trimmedName,
              kind: editorDraft.kind,
              description: editorDraft.description.trim(),
              visualPrompt: editorDraft.visualPrompt.trim(),
              ...(trimmedVoice ? { voiceId: trimmedVoice } : {}),
            },
          ];
      await updateProject(project.id, { entities: nextEntities });
      if (useAppStore.getState().syncState !== 'error') setEditorDraft(null);
    } finally {
      setSavingEntity(false);
    }
  };

  const handleRemoveEntity = async (entityId: string) => {
    if (isViewer || savingEntity) return;
    setSavingEntity(true);
    try {
      await updateProject(project.id, { entities: entities.filter((e) => e.id !== entityId) });
      if (useAppStore.getState().syncState !== 'error') {
        setConfirmDeleteId(null);
        if (editorDraft?.id === entityId) setEditorDraft(null);
        if (canvas && lockedIdSet.has(entityId)) {
          await updateCanvasConsistencyLock({ characterIds: lockedIds.filter((id) => id !== entityId) });
        }
      }
    } finally {
      setSavingEntity(false);
    }
  };

  const styleDirty = styleDraft.trim() !== (lock?.stylePrompt ?? '').trim();
  const lockIcon = (size: number) => isLocked ? <RiLockLine size={size} aria-hidden="true" /> : <RiLockUnlockLine size={size} aria-hidden="true" />;
  const headingBody = (
    <>
      {lockIcon(16)}
      <span>{copy.title}</span>
      <Badge count={entities.length} showZero variant={isLocked ? 'brand' : 'neutral'} size="sm" />
    </>
  );

  return (
    <>
      <div className="otv-cast-header">
        <div className="otv-cast-header-text">
          {useDialogTitle
            ? <Dialog.Title className="otv-cast-title">{headingBody}</Dialog.Title>
            : <h2 className="otv-cast-title">{headingBody}</h2>}
          {useDialogTitle
            ? <Dialog.Description className="otv-cast-subtitle">{copy.subtitle}</Dialog.Description>
            : <p className="otv-cast-subtitle">{copy.subtitle}</p>}
        </div>
        <IconButton
          ref={closeBtnRef}
          type="button"
          variant="ghost"
          size="sm"
          aria-label={copy.close}
          data-testid="cast-bible-close-btn"
          icon={<RiCloseLine size={16} aria-hidden="true" />}
          onClick={onClose}
        />
      </div>

      <div className="otv-cast-body">
        {isViewer && (
          <Alert variant="warning" data-testid="cast-bible-readonly-notice">{copy.readOnlyNotice}</Alert>
        )}

        <section className={cn('otv-cast-section', isLocked && 'is-locked')} aria-label={copy.lockSectionTitle}>
          <div className="otv-cast-row">
            <div className="otv-cast-row-start">
              <span className="otv-cast-section-title">{lockIcon(14)}{copy.lockSectionTitle}</span>
              <span className={cn('otv-cast-pill', isLocked && 'is-locked')} data-testid="cast-lock-status">
                {isLocked ? copy.lockOn : copy.lockOff}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant={isLocked ? 'secondary' : 'primary'}
              disabled={isViewer || !canvas || savingLock}
              loading={savingLock}
              icon={isLocked ? <RiLockUnlockLine size={13} aria-hidden="true" /> : <RiLockLine size={13} aria-hidden="true" />}
              data-testid="cast-lock-toggle-btn"
              onClick={() => void handleToggleLock()}
            >
              {isLocked ? copy.lockToggleOff : copy.lockToggleOn}
            </Button>
          </div>
          <p className="otv-cast-hint">{canvas ? copy.applyToShotsHint : copy.noActiveCanvas}</p>
          {canvas && (
            <>
              <div className="otv-cast-row">
                <span className="otv-cast-field-label">{copy.lockedCountSummary(lockedEntityCount, entities.length)}</span>
                <div className="otv-cast-row-start">
                  {lock?.styleId && <span className="otv-cast-pill">{copy.styleIdLabel}: {lock.styleId}</span>}
                  {lock?.paletteId && <span className="otv-cast-pill">{copy.paletteIdLabel}: {lock.paletteId}</span>}
                </div>
              </div>
              <label className="otv-cast-field">
                <span className="otv-cast-field-label">{copy.stylePromptLabel}</span>
                <textarea
                  className="otv-input otv-cast-textarea"
                  value={styleDraft}
                  disabled={isViewer || savingStyle}
                  placeholder={copy.stylePromptPlaceholder}
                  data-testid="cast-style-prompt-input"
                  onChange={(e) => setStyleDraft(e.target.value)}
                />
              </label>
              <div className="otv-cast-row">
                <span />
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isViewer || !styleDirty || savingStyle}
                  loading={savingStyle}
                  icon={<RiCheckLine size={13} aria-hidden="true" />}
                  data-testid="cast-style-save-btn"
                  onClick={() => void handleSaveStyle()}
                >
                  {savingStyle ? copy.saving : copy.saveStyle}
                </Button>
              </div>
            </>
          )}
        </section>

        <div className="otv-cast-row">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={isViewer}
            icon={<RiSparkling2Line size={14} aria-hidden="true" />}
            data-testid="cast-extract-toggle-btn"
            onClick={() => setExtractOpen((prev) => !prev)}
          >
            {copy.extractTitle}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={isViewer}
            icon={<RiAddLine size={14} aria-hidden="true" />}
            data-testid="cast-add-entity-btn"
            onClick={() => { setDraftError(null); setEditorDraft(emptyDraft()); }}
          >
            {copy.addEntity}
          </Button>
        </div>

        {extractOpen && (
          <section className="otv-cast-section" aria-label={copy.extractTitle} data-testid="cast-extract-panel">
            <label className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.extractSourceLabel}</span>
              <textarea
                className="otv-input otv-cast-textarea"
                rows={3}
                value={extractText}
                disabled={isViewer || extracting}
                placeholder={copy.extractSourcePlaceholder}
                data-testid="cast-extract-input"
                onChange={(e) => { setExtractTouched(true); setExtractError(null); setExtractText(e.target.value); }}
              />
            </label>
            <label className="otv-cast-checkbox">
              <input
                type="checkbox"
                checked={createNodes}
                disabled={isViewer || extracting}
                onChange={(e) => setCreateNodes(e.target.checked)}
              />
              <span>{copy.extractCreateNodes}</span>
            </label>
            {extractError && <span className="otv-cast-error" role="alert">{extractError}</span>}
            <div className="otv-cast-row">
              <Button type="button" size="xs" variant="ghost" disabled={extracting} onClick={() => setExtractOpen(false)}>
                {copy.cancel}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={isViewer || extracting}
                loading={extracting}
                icon={<RiSparkling2Line size={13} aria-hidden="true" />}
                data-testid="cast-extract-submit-btn"
                onClick={() => void handleExtract()}
              >
                {extracting ? copy.extracting : copy.extractButton}
              </Button>
            </div>
          </section>
        )}

        {editorDraft && (
          <section
            className="otv-cast-section"
            aria-label={editorDraft.id ? copy.editEntityTitle : copy.newEntityTitle}
            data-testid="cast-entity-form"
          >
            <span className="otv-cast-section-title">{editorDraft.id ? copy.editEntityTitle : copy.newEntityTitle}</span>
            <div className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.kindFieldLabel}</span>
              <div className="otv-cast-kind-picks">
                {ENTITY_KINDS.map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    size="xs"
                    variant={editorDraft.kind === kind ? 'primary' : 'secondary'}
                    disabled={isViewer || savingEntity}
                    icon={<EntityKindIcon kind={kind} size={13} />}
                    onClick={() => setEditorDraft({ ...editorDraft, kind })}
                  >
                    {copy.kindLabel[kind]}
                  </Button>
                ))}
              </div>
            </div>
            <label className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.nameLabel}</span>
              <input
                className="otv-input"
                value={editorDraft.name}
                disabled={isViewer || savingEntity}
                placeholder={copy.namePlaceholder}
                data-testid="cast-entity-name-input"
                onChange={(e) => { setDraftError(null); setEditorDraft({ ...editorDraft, name: e.target.value }); }}
              />
            </label>
            <label className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.descriptionLabel}</span>
              <textarea
                className="otv-input otv-cast-textarea"
                rows={2}
                value={editorDraft.description}
                disabled={isViewer || savingEntity}
                placeholder={copy.descriptionPlaceholder}
                onChange={(e) => setEditorDraft({ ...editorDraft, description: e.target.value })}
              />
            </label>
            <label className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.visualPromptLabel}</span>
              <textarea
                className="otv-input otv-cast-textarea"
                rows={2}
                value={editorDraft.visualPrompt}
                disabled={isViewer || savingEntity}
                placeholder={copy.visualPromptPlaceholder}
                data-testid="cast-entity-prompt-input"
                onChange={(e) => setEditorDraft({ ...editorDraft, visualPrompt: e.target.value })}
              />
            </label>
            <label className="otv-cast-field">
              <span className="otv-cast-field-label">{copy.voiceFieldLabel}</span>
              <input
                className="otv-input"
                value={editorDraft.voiceId}
                disabled={isViewer || savingEntity}
                placeholder={copy.voicePlaceholder}
                data-testid="cast-entity-voice-input"
                onChange={(e) => setEditorDraft({ ...editorDraft, voiceId: e.target.value })}
              />
            </label>
            {draftError && <span className="otv-cast-error" role="alert">{draftError}</span>}
            <div className="otv-cast-row">
              <Button type="button" size="xs" variant="ghost" disabled={savingEntity} onClick={() => setEditorDraft(null)}>
                {copy.cancel}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={isViewer || savingEntity}
                loading={savingEntity}
                icon={<RiCheckLine size={13} aria-hidden="true" />}
                data-testid="cast-entity-save-btn"
                onClick={() => void handleSaveDraft()}
              >
                {savingEntity ? copy.saving : copy.save}
              </Button>
            </div>
          </section>
        )}

        <Tabs variant="pill" size="sm" value={filter} onValueChange={(v) => setFilter(v as EntityFilter)}>
          <TabsList aria-label={copy.title}>
            <TabsIndicator />
            <TabsTrigger value="all">{copy.filterAll} ({counts.all})</TabsTrigger>
            <TabsTrigger value="character">{copy.kindLabel.character} ({counts.character})</TabsTrigger>
            <TabsTrigger value="scene">{copy.kindLabel.scene} ({counts.scene})</TabsTrigger>
            <TabsTrigger value="prop">{copy.kindLabel.prop} ({counts.prop})</TabsTrigger>
          </TabsList>
        </Tabs>

        {entities.length === 0 ? (
          <div className="otv-cast-empty" data-testid="cast-bible-empty">
            <RiUserLine size={28} aria-hidden="true" />
            <p className="otv-cast-empty-title">{copy.emptyTitle}</p>
            <p className="otv-cast-hint">{copy.emptyBody}</p>
          </div>
        ) : filteredEntities.length === 0 ? (
          <div className="otv-cast-empty"><p className="otv-cast-hint">{copy.emptyFilter}</p></div>
        ) : (
          <div className="otv-cast-list" data-testid="cast-entity-list">
            {filteredEntities.map((entity) => {
              const included = lockedIdSet.has(entity.id);
              const preview = resolveEntityPreview(entity, project.id, canvas);
              const showImg = Boolean(preview.url) && !brokenImages.has(entity.id);
              const confirming = confirmDeleteId === entity.id;
              return (
                <article
                  key={entity.id}
                  className={cn('otv-cast-card', included && isLocked && 'is-locked')}
                  data-testid={`cast-entity-${entity.id}`}
                >
                  <div className="otv-cast-card-head">
                    <div className="otv-cast-avatar" title={showImg ? copy.refImageAlt(entity.name) : copy.noRefImage}>
                      {showImg ? (
                        <img
                          src={preview.url}
                          alt={copy.refImageAlt(entity.name)}
                          onError={() => setBrokenImages((prev) => new Set(prev).add(entity.id))}
                        />
                      ) : <EntityKindIcon kind={entity.kind} />}
                    </div>
                    <div className="otv-cast-card-meta">
                      <div className="otv-cast-row-start">
                        <span className="otv-cast-card-name" title={entity.name}>{entity.name}</span>
                        <span className="otv-cast-pill">{copy.kindLabel[entity.kind]}</span>
                        <span className={cn('otv-cast-pill', included && 'is-locked')}>
                          {included ? copy.entityLocked : copy.entityUnlocked}
                        </span>
                      </div>
                      <div className="otv-cast-row-start">
                        {entity.voiceId && (
                          <span className="otv-cast-pill" data-testid={`cast-entity-voice-${entity.id}`}>
                            <RiMicLine size={12} aria-hidden="true" />
                            {copy.voiceLabel}: {entity.voiceId}
                          </span>
                        )}
                        {preview.refNodeLabel && (
                          <span className="otv-cast-pill">{copy.refNodeLabel}: {preview.refNodeLabel}</span>
                        )}
                      </div>
                      {entity.description && <p className="otv-cast-card-desc">{entity.description}</p>}
                    </div>
                  </div>
                  {entity.visualPrompt && <p className="otv-cast-prompt-box">{entity.visualPrompt}</p>}
                  <div className="otv-cast-row">
                    <Button
                      type="button"
                      size="xs"
                      variant={included ? 'secondary' : 'ghost'}
                      disabled={isViewer || !canvas}
                      icon={included ? <RiLockLine size={13} aria-hidden="true" /> : <RiLockUnlockLine size={13} aria-hidden="true" />}
                      data-testid={`cast-entity-lock-${entity.id}`}
                      onClick={() => void handleToggleEntityLock(entity.id)}
                    >
                      {included ? copy.excludeFromLock : copy.includeInLock}
                    </Button>
                    <div className="otv-cast-row-start">
                      {confirming ? (
                        <>
                          <Button type="button" size="xs" variant="ghost" disabled={savingEntity} onClick={() => setConfirmDeleteId(null)}>
                            {copy.cancel}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={isViewer || savingEntity}
                            loading={savingEntity}
                            data-testid={`cast-entity-confirm-delete-${entity.id}`}
                            onClick={() => void handleRemoveEntity(entity.id)}
                          >
                            {copy.confirmRemove}
                          </Button>
                        </>
                      ) : (
                        <>
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={isViewer}
                            aria-label={copy.edit}
                            title={copy.edit}
                            data-testid={`cast-entity-edit-${entity.id}`}
                            icon={<RiPencilLine size={13} aria-hidden="true" />}
                            onClick={() => { setDraftError(null); setEditorDraft(draftFromEntity(entity)); }}
                          />
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={isViewer}
                            aria-label={copy.remove}
                            title={copy.remove}
                            data-testid={`cast-entity-delete-${entity.id}`}
                            icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                            onClick={() => setConfirmDeleteId(entity.id)}
                          />
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {isCloudDomMarker() && (
          <Suspense fallback={null}>
            <LazySeriesDamActions projectId={project.id} entities={entities} />
          </Suspense>
        )}
      </div>
    </>
  );
}
