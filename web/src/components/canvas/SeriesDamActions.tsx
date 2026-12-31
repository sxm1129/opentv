import { useCallback, useEffect, useMemo, useState } from 'react';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiDownloadCloud2Line from 'open-design-ui/icons/download-cloud-2-line';
import RiFolderSharedLine from 'open-design-ui/icons/folder-shared-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiUploadCloud2Line from 'open-design-ui/icons/upload-cloud-2-line';
import { Alert } from 'open-design-ui/alert';
import { Badge } from 'open-design-ui/badge';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { StoryEntity } from '@shared/types';
import {
  createSeriesDamEntity,
  deleteSeriesDamEntity,
  listSeriesDamEntities,
  updateSeriesDamEntity,
  type SeriesDamEntity,
} from '../../api/cloud-studio';
import { isCloudDomMarker } from '../../api/transport';
import { getCastBibleCopy } from '../../i18n/cast-bible';
import { getReviewStudioCopy } from '../../i18n/review-studio';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';

export interface SeriesDamActionsProps {
  projectId: string;
  entities: StoryEntity[];
}

export function storyEntityFromDam(dam: SeriesDamEntity): StoryEntity {
  return {
    id: dam.id,
    name: dam.name,
    kind: dam.kind,
    description: dam.description,
    visualPrompt: dam.promptAnchor,
    ...(dam.voiceId ? { voiceId: dam.voiceId } : {}),
    ...(dam.referenceAssets[0] ? { refAssetPath: dam.referenceAssets[0] } : {}),
  };
}

export function mergeDamEntitiesIntoProject(
  current: StoryEntity[],
  incoming: SeriesDamEntity[],
): StoryEntity[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const dam of incoming) {
    const existing = byId.get(dam.id);
    const mapped = storyEntityFromDam(dam);
    byId.set(
      dam.id,
      existing
        ? {
            ...existing,
            ...mapped,
            refNodeId: existing.refNodeId,
            refAssetPath: mapped.refAssetPath ?? existing.refAssetPath,
          }
        : mapped,
    );
  }
  return [...byId.values()];
}

export function SeriesDamActions({ projectId, entities }: SeriesDamActionsProps) {
  const locale = useAppStore((s) => s.locale);
  const updateProject = useAppStore((s) => s.updateProject);
  const isViewer = useIsCloudViewer();
  const cloudMode = isCloudDomMarker();
  const copy = getReviewStudioCopy(locale).seriesDam;
  const kindCopy = getCastBibleCopy(locale).kindLabel;

  const [damEntities, setDamEntities] = useState<SeriesDamEntity[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const damIdSet = useMemo(() => new Set(damEntities.map((item) => item.id)), [damEntities]);
  const projectIdSet = useMemo(() => new Set(entities.map((item) => item.id)), [entities]);

  const loadLibrary = useCallback(async (signal?: AbortSignal) => {
    if (!cloudMode) return;
    setLoading(true);
    setError(null);
    try {
      const items = await listSeriesDamEntities(signal);
      setDamEntities(items);
    } catch {
      if (!signal?.aborted) setError(copy.loadFailed);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [cloudMode, copy.loadFailed]);

  useEffect(() => {
    if (!cloudMode) return;
    const ctrl = new AbortController();
    void loadLibrary(ctrl.signal);
    return () => ctrl.abort();
  }, [cloudMode, loadLibrary]);

  if (!cloudMode) return null;

  const persistToDam = async (item: StoryEntity) => {
    const payload = {
      id: item.id,
      kind: item.kind,
      name: item.name,
      description: item.description,
      promptAnchor: item.visualPrompt,
      ...(item.voiceId ? { voiceId: item.voiceId } : {}),
      referenceAssets: item.refAssetPath ? [item.refAssetPath] : [],
    };
    return damIdSet.has(item.id)
      ? updateSeriesDamEntity(item.id, payload)
      : createSeriesDamEntity(payload);
  };

  const handleSaveOne = async (item: StoryEntity) => {
    if (isViewer || busyKey) return;
    setBusyKey(`save:${item.id}`);
    setError(null);
    setNotice(null);
    try {
      const saved = await persistToDam(item);
      setDamEntities((prev) => {
        const next = prev.filter((e) => e.id !== saved.id);
        return [saved, ...next];
      });
      setNotice(copy.savedCount(1));
    } catch {
      setError(copy.actionFailed);
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveAll = async () => {
    if (isViewer || busyKey || entities.length === 0) return;
    setBusyKey('save:all');
    setError(null);
    setNotice(null);
    try {
      const nextMap = new Map(damEntities.map((item) => [item.id, item]));
      for (const item of entities) {
        const saved = await persistToDam(item);
        nextMap.set(saved.id, saved);
      }
      setDamEntities([...nextMap.values()]);
      setNotice(copy.savedCount(entities.length));
    } catch {
      setError(copy.actionFailed);
    } finally {
      setBusyKey(null);
    }
  };

  const handleImport = async (items: SeriesDamEntity[]) => {
    if (isViewer || busyKey || items.length === 0) return;
    setBusyKey(items.length === 1 ? `import:${items[0].id}` : 'import:all');
    setError(null);
    setNotice(null);
    try {
      const merged = mergeDamEntitiesIntoProject(entities, items);
      await updateProject(projectId, { entities: merged });
      if (useAppStore.getState().syncState !== 'error') {
        setNotice(copy.importedCount(items.length));
      } else {
        setError(copy.actionFailed);
      }
    } catch {
      setError(copy.actionFailed);
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (isViewer || busyKey) return;
    setBusyKey(`delete:${id}`);
    setError(null);
    setNotice(null);
    try {
      await deleteSeriesDamEntity(id);
      setDamEntities((prev) => prev.filter((item) => item.id !== id));
      setConfirmDeleteId(null);
      setNotice(copy.deletedLabel);
    } catch {
      setError(copy.actionFailed);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section
      className="otv-cast-section"
      aria-label={copy.title}
      data-testid="series-dam-section"
    >
      <div className="otv-cast-row">
        <div className="otv-cast-row-start">
          <span className="otv-cast-section-title">
            <RiFolderSharedLine size={14} aria-hidden="true" />
            <span>{copy.title}</span>
          </span>
          <Badge count={damEntities.length} showZero variant="neutral" size="sm" />
        </div>
        <IconButton
          type="button"
          size="xs"
          variant="ghost"
          aria-label={copy.refresh}
          title={copy.refresh}
          disabled={loading || Boolean(busyKey)}
          data-testid="series-dam-refresh-btn"
          icon={<RiRefreshLine size={13} aria-hidden="true" />}
          onClick={() => void loadLibrary()}
        />
      </div>

      <p className="otv-cast-hint">{copy.subtitle}</p>
      {isViewer && (
        <Alert variant="warning" compact data-testid="series-dam-viewer-hint">
          {copy.viewerHint}
        </Alert>
      )}
      {error && <span className="otv-cast-error" role="alert">{error}</span>}
      {notice && <Alert variant="success" compact>{notice}</Alert>}

      <div className="otv-cast-row">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={isViewer || entities.length === 0 || Boolean(busyKey)}
          loading={busyKey === 'save:all'}
          icon={<RiUploadCloud2Line size={13} aria-hidden="true" />}
          data-testid="series-dam-save-all-btn"
          onClick={() => void handleSaveAll()}
        >
          {busyKey === 'save:all' ? copy.saving : copy.saveAll}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="primary"
          disabled={isViewer || damEntities.length === 0 || Boolean(busyKey)}
          loading={busyKey === 'import:all'}
          icon={<RiDownloadCloud2Line size={13} aria-hidden="true" />}
          data-testid="series-dam-import-all-btn"
          onClick={() => void handleImport(damEntities)}
        >
          {busyKey === 'import:all' ? copy.importing : copy.importAll}
        </Button>
      </div>

      {entities.length === 0 ? (
        <p className="otv-cast-hint">{copy.noLocalEntities}</p>
      ) : (
        <div className="otv-cast-list" data-testid="series-dam-local-actions">
          {entities.map((entity) => (
            <div key={entity.id} className="otv-cast-row">
              <div className="otv-cast-row-start">
                <span className="otv-cast-field-label">{entity.name}</span>
                {damIdSet.has(entity.id) && (
                  <span className="otv-cast-pill is-locked">{copy.existsInDam}</span>
                )}
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isViewer || Boolean(busyKey)}
                loading={busyKey === `save:${entity.id}`}
                icon={<RiUploadCloud2Line size={12} aria-hidden="true" />}
                data-testid={`series-dam-save-${entity.id}`}
                onClick={() => void handleSaveOne(entity)}
              >
                {copy.saveOne}
              </Button>
            </div>
          ))}
        </div>
      )}

      {damEntities.length === 0 ? (
        <p className="otv-cast-hint" data-testid="series-dam-empty">{copy.empty}</p>
      ) : (
        <div className="otv-cast-list" data-testid="series-dam-list">
          {damEntities.map((dam) => {
            const confirming = confirmDeleteId === dam.id;
            return (
              <div key={dam.id} className="otv-cast-card" data-testid={`series-dam-item-${dam.id}`}>
                <div className="otv-cast-row">
                  <div className="otv-cast-row-start">
                    <span className="otv-cast-card-name">{dam.name}</span>
                    <span className="otv-cast-pill">{kindCopy[dam.kind]}</span>
                    {projectIdSet.has(dam.id) && (
                      <span className="otv-cast-pill is-locked">
                        <RiCheckLine size={11} aria-hidden="true" />
                        {copy.existsInProject}
                      </span>
                    )}
                  </div>
                </div>
                {dam.description && <p className="otv-cast-card-desc">{dam.description}</p>}
                <div className="otv-cast-row">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={isViewer || Boolean(busyKey)}
                    loading={busyKey === `import:${dam.id}`}
                    icon={<RiDownloadCloud2Line size={12} aria-hidden="true" />}
                    data-testid={`series-dam-import-${dam.id}`}
                    onClick={() => void handleImport([dam])}
                  >
                    {copy.importOne}
                  </Button>
                  <div className="otv-cast-row-start">
                    {confirming ? (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={Boolean(busyKey)}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {copy.cancel}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={isViewer || Boolean(busyKey)}
                          loading={busyKey === `delete:${dam.id}`}
                          data-testid={`series-dam-confirm-delete-${dam.id}`}
                          onClick={() => void handleDelete(dam.id)}
                        >
                          {copy.confirmDelete}
                        </Button>
                      </>
                    ) : (
                      <IconButton
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isViewer || Boolean(busyKey)}
                        aria-label={copy.delete}
                        title={copy.delete}
                        data-testid={`series-dam-delete-${dam.id}`}
                        icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                        onClick={() => setConfirmDeleteId(dam.id)}
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export default SeriesDamActions;
