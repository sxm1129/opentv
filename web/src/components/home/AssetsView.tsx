import { MediaThumbnail } from '@/components/common/MediaThumbnail';
import { ModelAssetIcon } from '@/components/common/ToolIcons';
import { use, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { isSubtitlePath } from '@shared/asset-urls';
import type { AssetItem } from '@shared/types';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiArrowRightUpLine from 'open-design-ui/icons/arrow-right-up-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiDownloadLine from 'open-design-ui/icons/download-line';
import RiFileTextLine from 'open-design-ui/icons/file-text-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiImageLine from 'open-design-ui/icons/image-line';
import RiMusic2Line from 'open-design-ui/icons/music-2-line';
import RiPriceTag3Line from 'open-design-ui/icons/price-tag-3-line';
import RiSearchLine from 'open-design-ui/icons/search-line';
import RiStarFill from 'open-design-ui/icons/star-fill';
import RiStarLine from 'open-design-ui/icons/star-line';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import { useNavigate } from 'react-router';
import { api } from '../../api/client';
import { isCloudDomMarker } from '../../api/transport';
import { getDamLocalizationCopy } from '../../i18n/dam-localization';
import { PortalContainer } from '../../productRoot';
import { buildWorkspacePath } from '../../router/paths';
import { useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { LazyStyle } from '../common/LazyStyle';
import assetsViewCss from './assets-view.css?inline';
import {
  addAssetTag, collectDamModels, collectDamTags, damAssetKey, filterDamAssets,
  loadWorkspaceDamMeta, removeAssetTag, safeAssetDownloadUrl, saveWorkspaceDamMeta,
  setAssetsFavorite, toggleAssetFavorite, type DamKindFilter, type WorkspaceDamMetaMap,
} from './damHelpers';

const PAGE_SIZE = 24;
const WAVE_HEIGHTS = [12, 22, 16, 30, 20, 34, 18, 28, 14, 26, 20, 32, 16, 24, 12];
const REMAKE_PREFIX_RE = /^(orig-shot-|orig-clip-|orig-audio-|remake-image-|remake-video-|remake-audio-|role-)/;

const DAM_EXTRA_CSS = `
.otv-dam-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--od-space-8); }
.otv-dam-select { height: 30px; padding: 0 var(--od-space-8); border-radius: var(--otv-radius-sm); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1); color: var(--otv-text-1); font-size: var(--od-text-xs); }
.otv-dam-chips { display: flex; flex-wrap: wrap; align-items: center; gap: var(--od-space-6); }
.otv-dam-chip { display: inline-flex; align-items: center; gap: var(--od-space-4); padding: 2px var(--od-space-8); border-radius: var(--otv-radius-pill); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1); color: var(--otv-text-2); font-size: var(--od-text-xs); cursor: pointer; }
.otv-dam-chip.is-active { border-color: var(--od-accent); color: var(--od-accent); background: var(--otv-surface-2); }
.otv-dam-batch-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--od-space-8); padding: var(--od-space-8) var(--od-space-12); border-radius: var(--otv-radius-md); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-2); }
.otv-dam-batch-group { display: flex; flex-wrap: wrap; align-items: center; gap: var(--od-space-6); }
.otv-dam-meta-row, .otv-dam-actions, .otv-dam-tag-row, .otv-dam-tag-form { position: relative; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--od-space-6); }
.otv-dam-meta-row, .otv-dam-actions { justify-content: space-between; }
.otv-dam-check-wrap { display: inline-flex; align-items: center; gap: var(--od-space-4); font-size: var(--od-text-xs); color: var(--otv-text-2); cursor: pointer; }
.otv-dam-check-wrap input { accent-color: var(--od-accent); cursor: pointer; }
.otv-dam-model-pill { padding: 1px var(--od-space-6); border-radius: var(--otv-radius-sm); background: var(--otv-surface-2); border: 1px solid var(--otv-border-subtle); color: var(--otv-text-3); font-size: var(--od-text-xs); max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otv-dam-tag-chip { display: inline-flex; align-items: center; gap: 2px; padding: 1px var(--od-space-6); border-radius: var(--otv-radius-pill); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-2); color: var(--otv-text-2); font-size: var(--od-text-xs); }
.otv-dam-tag-remove { border: 0; background: transparent; color: var(--otv-text-3); padding: 0; display: inline-flex; align-items: center; cursor: pointer; }
.otv-dam-tag-input { flex: 1 1 80px; min-width: 0; height: 24px; padding: 0 var(--od-space-6); border-radius: var(--otv-radius-sm); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1); color: var(--otv-text-1); font-size: var(--od-text-xs); }
.otv-dam-download-link { display: inline-flex; align-items: center; gap: 3px; font-size: var(--od-text-xs); color: var(--otv-text-2); text-decoration: none; }
.otv-dam-download-link:hover { color: var(--otv-text-1); }
.otv-dam-icon-active { color: var(--otv-warning); }
.otv-dam-danger-text { color: var(--otv-danger); }
`;

export interface AssetsViewProps {
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
  initialMeta?: WorkspaceDamMetaMap;
  initialSelectedKeys?: string[];
  initialModelFilter?: string;
  initialTagFilter?: string;
  initialFavoritesOnly?: boolean;
}

function triggerSafeDownload(url: string, fileName: string): void {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function AssetsView({
  roleOverride,
  initialMeta,
  initialSelectedKeys,
  initialModelFilter = 'all',
  initialTagFilter = 'all',
  initialFavoritesOnly = false,
}: AssetsViewProps = {}) {
  const t = useI18n();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const preferences = useAppStore((s) => s.preferences);
  const allAssets = useAppStore((s) => s.allAssets);
  const refreshAllAssets = useAppStore((s) => s.refreshAllAssets);
  const workspaceId = useCloudSession((s) => s.session?.workspace.id ?? null);
  const storeIsViewer = useIsCloudViewer();
  const isViewer = roleOverride ? roleOverride === 'viewer' : storeIsViewer;
  const copy = getDamLocalizationCopy(locale).dam;

  const [kindFilter, setKindFilter] = useState<DamKindFilter>('all');
  const [modelFilter, setModelFilter] = useState(initialModelFilter);
  const [tagFilter, setTagFilter] = useState(initialTagFilter);
  const [favoritesOnly, setFavoritesOnly] = useState(initialFavoritesOnly);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [damMeta, setDamMeta] = useState<WorkspaceDamMetaMap>(() => initialMeta ?? loadWorkspaceDamMeta(workspaceId, preferences));
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set(initialSelectedKeys ?? []));
  const [tagEditorKey, setTagEditorKey] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [preview] = useState(() => Dialog.createHandle<AssetItem>());
  const portal = use(PortalContainer);
  const prevWorkspaceRef = useRef(workspaceId);

  useEffect(() => {
    if (prevWorkspaceRef.current === workspaceId) return;
    prevWorkspaceRef.current = workspaceId;
    setDamMeta(loadWorkspaceDamMeta(workspaceId, preferences));
    setSelectedKeys(new Set());
    setConfirmDeleteKey(null);
    setConfirmBatchDelete(false);
  }, [preferences, workspaceId]);

  useEffect(() => {
    void refreshAllAssets();
    const handleFocus = () => { void refreshAllAssets(); };
    const handleVisibility = () => { if (document.visibilityState === 'visible') void refreshAllAssets(); };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshAllAssets]);

  const updateMeta = (updater: (prev: WorkspaceDamMetaMap) => WorkspaceDamMetaMap) => {
    setDamMeta((prev) => {
      const next = updater(prev);
      saveWorkspaceDamMeta(workspaceId, next, preferences);
      return next;
    });
  };

  const visibleAssets = useMemo(
    () =>
      allAssets.filter((a) => {
        if (a.kind === 'script' && a.source === 'local' && /^readme(\.(md|markdown|txt))?$/i.test(a.name)) return false;
        return !REMAKE_PREFIX_RE.test(a.name.toLowerCase());
      }),
    [allAssets],
  );

  const counts = useMemo(
    () => ({
      all: visibleAssets.length,
      image: visibleAssets.filter((a) => a.kind === 'image').length,
      video: visibleAssets.filter((a) => a.kind === 'video').length,
      audio: visibleAssets.filter((a) => a.kind === 'audio').length,
      script: visibleAssets.filter((a) => a.kind === 'script').length,
    }),
    [visibleAssets],
  );

  const models = useMemo(() => collectDamModels(visibleAssets), [visibleAssets]);
  const tags = useMemo(() => collectDamTags(visibleAssets, damMeta), [visibleAssets, damMeta]);
  const filtered = useMemo(
    () => filterDamAssets(visibleAssets, { kind: kindFilter, model: modelFilter, tag: tagFilter, favoritesOnly, query, meta: damMeta }),
    [visibleAssets, kindFilter, modelFilter, tagFilter, favoritesOnly, query, damMeta],
  );

  const pages = Math.ceil(filtered.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, Math.max(0, pages - 1)));
  const pageItems = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const assetByKey = useMemo(() => new Map(visibleAssets.map((a) => [damAssetKey(a), a])), [visibleAssets]);
  const activeSelectedKeys = useMemo(() => [...selectedKeys].filter((key) => assetByKey.has(key)), [selectedKeys, assetByKey]);
  const hasExtraFilters = modelFilter !== 'all' || tagFilter !== 'all' || favoritesOnly;
  const hasAnyFilter = hasExtraFilters || query.trim().length > 0 || kindFilter !== 'all';

  const badgeLabel = ({ kind, category, relativePath }: AssetItem) => {
    if (isSubtitlePath(relativePath)) return t.assets.subtitles;
    if (kind === 'video' && category === 'final') return t.assets.final;
    if (kind in copy.kindLabels) {
      return copy.kindLabels[kind as keyof typeof copy.kindLabels];
    }
    return category ?? kind;
  };

  const toggleSelect = (key: string) => {
    setConfirmBatchDelete(false);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleSelectPage = () => {
    setConfirmBatchDelete(false);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const item of pageItems) next.add(damAssetKey(item));
      return next;
    });
  };

  const handleClearSelection = () => {
    setConfirmBatchDelete(false);
    setSelectedKeys(new Set());
  };

  const handleDownloadSelected = () => {
    for (const key of activeSelectedKeys) {
      const asset = assetByKey.get(key);
      if (!asset) continue;
      const safeUrl = safeAssetDownloadUrl(api.getAssetFileUrl(asset.projectId, asset));
      if (safeUrl) triggerSafeDownload(safeUrl, asset.name);
    }
  };

  const handleDeleteOne = async (asset: AssetItem, key: string) => {
    if (isViewer || deletingKey) return;
    setDeletingKey(key);
    setActionError(null);
    try {
      await api.deleteAsset(asset.projectId, asset.relativePath);
      setConfirmDeleteKey(null);
      setSelectedKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      await refreshAllAssets();
    } catch {
      // fail-open: preserve gallery state and surface localized deletion error.
      setActionError(copy.deleteFailed);
    } finally {
      setDeletingKey(null);
    }
  };

  const handleDeleteSelected = async () => {
    if (isViewer || batchDeleting || activeSelectedKeys.length === 0) return;
    setBatchDeleting(true);
    setActionError(null);
    let deleted = 0;
    let failed = 0;
    const removed = new Set<string>();
    for (const key of activeSelectedKeys) {
      const asset = assetByKey.get(key);
      if (!asset) continue;
      try {
        await api.deleteAsset(asset.projectId, asset.relativePath);
        deleted += 1;
        removed.add(key);
      } catch {
        failed += 1;
      }
    }
    setConfirmBatchDelete(false);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const key of removed) next.delete(key);
      return next;
    });
    await refreshAllAssets();
    if (failed > 0) setActionError(copy.batchDeletePartial(deleted, failed));
    setBatchDeleting(false);
  };

  const handleAddTagSubmit = (key: string) => {
    if (!tagDraft.trim()) return;
    updateMeta((prev) => addAssetTag(prev, key, tagDraft));
    setTagDraft('');
    setTagEditorKey(null);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-18)' }} data-testid="assets-view">
      <LazyStyle id="otv-assets-view" css={assetsViewCss} />
      <LazyStyle id="otv-dam-extra" css={DAM_EXTRA_CSS} />
      <div className="otv-page-header">
        <div>
          <h1 className="otv-page-title">{t.app.assets}</h1>
          <div className="otv-page-subtitle">
            {isCloudDomMarker() ? t.cloud.assetsSubtitle : copy.localSubtitle}
          </div>
        </div>
      </div>

      <div className="otv-filter-bar">
        <Tabs
          variant="pill"
          size="sm"
          value={kindFilter}
          onValueChange={(value) => { setKindFilter(value as DamKindFilter); setPage(0); }}
          className="otv-od-tabs-scroll"
        >
          <TabsList aria-label={t.app.assets}>
            <TabsIndicator />
            {([
              { id: 'all', label: t.assets.all, count: counts.all },
              { id: 'image', label: t.assets.images, count: counts.image },
              { id: 'video', label: t.assets.videos, count: counts.video },
              { id: 'audio', label: t.assets.audio, count: counts.audio },
              { id: 'script', label: t.assets.scripts, count: counts.script },
            ] as const).map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id}>
                <span>{tab.label}</span>
                <span className="otv-pill-count">{tab.count}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="otv-search-wrap" style={{ width: 'min(240px, 100%)', maxWidth: '100%' }}>
          <RiSearchLine size={14} className="otv-subtle" />
          <input
            type="text"
            placeholder={t.app.search}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPage(0); }}
          />
        </div>
      </div>

      <div className="otv-dam-toolbar">
        <select
          className="otv-dam-select"
          aria-label={copy.modelFilterLabel}
          data-testid="dam-model-filter"
          value={modelFilter}
          onChange={(e) => { setModelFilter(e.target.value); setPage(0); }}
        >
          <option value="all">{copy.modelAll}</option>
          {models.map((model) => <option key={model} value={model}>{model}</option>)}
        </select>

        <div className="otv-dam-chips">
          <Button
            type="button"
            variant="plain"
            size="xs"
            className={`otv-dam-chip${favoritesOnly ? ' is-active' : ''}`}
            aria-pressed={favoritesOnly}
            data-testid="dam-favorites-filter"
            onClick={() => { setFavoritesOnly((v) => !v); setPage(0); }}
          >
            {favoritesOnly ? <RiStarFill size={12} aria-hidden="true" /> : <RiStarLine size={12} aria-hidden="true" />}
            <span>{copy.favoritesOnly}</span>
          </Button>
          {tags.length > 0 && (
            <Button type="button" variant="plain" size="xs" className={`otv-dam-chip${tagFilter === 'all' ? ' is-active' : ''}`} aria-pressed={tagFilter === 'all'} onClick={() => { setTagFilter('all'); setPage(0); }}>
              {copy.allTags}
            </Button>
          )}
          {tags.map((tag) => (
            <Button
              key={tag}
              type="button"
              variant="plain"
              size="xs"
              className={`otv-dam-chip${tagFilter.toLowerCase() === tag.toLowerCase() ? ' is-active' : ''}`}
              aria-pressed={tagFilter.toLowerCase() === tag.toLowerCase()}
              data-testid={`dam-tag-filter-${tag}`}
              onClick={() => { setTagFilter((cur) => (cur.toLowerCase() === tag.toLowerCase() ? 'all' : tag)); setPage(0); }}
            >
              <RiPriceTag3Line size={11} aria-hidden="true" />
              <span>{tag}</span>
            </Button>
          ))}
          {hasExtraFilters && (
            <Button type="button" size="xs" variant="ghost" onClick={() => { setModelFilter('all'); setTagFilter('all'); setFavoritesOnly(false); setPage(0); }}>
              {copy.clearFilters}
            </Button>
          )}
        </div>
      </div>

      {activeSelectedKeys.length > 0 && (
        <div className="otv-dam-batch-bar" data-testid="dam-batch-bar">
          <div className="otv-dam-batch-group">
            <span className="otv-badge">{copy.selectedCount(activeSelectedKeys.length)}</span>
            <Button type="button" size="xs" variant="secondary" onClick={handleSelectPage}>{copy.selectPage}</Button>
            <Button type="button" size="xs" variant="ghost" onClick={handleClearSelection}>{copy.clearSelection}</Button>
          </div>
          <div className="otv-dam-batch-group">
            <Button type="button" size="xs" variant="secondary" icon={<RiStarFill size={12} aria-hidden="true" />} onClick={() => updateMeta((prev) => setAssetsFavorite(prev, activeSelectedKeys, true))}>
              {copy.favoriteSelected}
            </Button>
            <Button type="button" size="xs" variant="secondary" icon={<RiDownloadLine size={12} aria-hidden="true" />} data-testid="dam-batch-download" onClick={handleDownloadSelected}>
              {copy.downloadSelected}
            </Button>
            {confirmBatchDelete && !isViewer ? (
              <>
                <Button type="button" size="xs" variant="primary" disabled={batchDeleting} data-testid="dam-batch-delete-confirm" onClick={() => void handleDeleteSelected()}>
                  {batchDeleting ? copy.deleting : copy.confirmDeleteSelected(activeSelectedKeys.length)}
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={batchDeleting} onClick={() => setConfirmBatchDelete(false)}>
                  {copy.cancelDelete}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={isViewer || batchDeleting}
                title={isViewer ? copy.viewerDeleteDisabled : copy.deleteSelected}
                icon={<RiDeleteBinLine size={12} aria-hidden="true" />}
                data-testid="dam-batch-delete"
                onClick={() => { if (!isViewer) setConfirmBatchDelete(true); }}
              >
                {copy.deleteSelected}
              </Button>
            )}
          </div>
        </div>
      )}

      {actionError && <Alert variant="error" compact>{actionError}</Alert>}

      {pages > 1 && (
        <div className="otv-form-row">
          <Button size="sm" variant="secondary" disabled={current === 0} onClick={() => setPage(current - 1)}>{copy.previous}</Button>
          <span aria-live="polite">{current + 1} / {pages}</span>
          <Button size="sm" variant="secondary" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>{copy.next}</Button>
        </div>
      )}
      {filtered.length === 0 ? (
        <div className="otv-card otv-card-pad" style={{ padding: 'var(--od-space-48)', alignItems: 'center', gap: 'var(--od-space-10)' }}>
          <RiImageLine size={24} className="otv-subtle" />
          <p className="otv-muted" style={{ margin: 0 }}>
            {hasAnyFilter ? t.assets.noMatches : isCloudDomMarker() ? t.cloud.assetsEmpty : t.assets.empty}
          </p>
        </div>
      ) : (
        <div className="otv-grid-4">
          {pageItems.map((asset) => {
            const key = damAssetKey(asset);
            const mediaUrl = api.getAssetFileUrl(asset.projectId, asset);
            const safeDownload = safeAssetDownloadUrl(mediaUrl);
            const meta = damMeta[key];
            const isFav = Boolean(meta?.favorite);
            const isConfirming = confirmDeleteKey === key;
            const FileIcon = asset.kind === 'model3d' ? ModelAssetIcon : RiFileTextLine;
            return (
              <div key={key} className="otv-card otv-asset-card">
                <div className="otv-media-stage">
                  {(asset.kind === 'image' || asset.kind === 'video') && (
                    <Dialog.Trigger handle={preview} payload={asset} className="otv-asset-preview" aria-label={`${t.assets.preview} ${asset.name}`}>
                      <MediaThumbnail src={mediaUrl} kind={asset.kind} alt={asset.name} />
                    </Dialog.Trigger>
                  )}
                  {asset.kind === 'audio' && (
                    <div className="otv-audio-stage">
                      <div className="otv-audio-waves" aria-hidden="true">
                        {WAVE_HEIGHTS.map((h, idx) => <span key={idx} style={{ height: h }} />)}
                      </div>
                      <audio src={mediaUrl} controls preload="none" />
                    </div>
                  )}
                  {asset.kind !== 'image' && asset.kind !== 'video' && asset.kind !== 'audio' && (
                    <div className="otv-script-stage">
                      <FileIcon size={20} className="otv-muted" />
                      <div className="otv-script-lines" aria-hidden="true">
                        <span style={{ width: '82%' }} />
                        <span style={{ width: '64%' }} />
                        <span style={{ width: '74%' }} />
                      </div>
                    </div>
                  )}
                  <span className="otv-media-badge">
                    {asset.kind === 'image' && <RiImageLine size={11} />}
                    {asset.kind === 'video' && <RiFilmLine size={11} />}
                    {asset.kind === 'audio' && <RiMusic2Line size={11} />}
                    {asset.kind !== 'image' && asset.kind !== 'video' && asset.kind !== 'audio' && <FileIcon size={11} />}
                    <span>{badgeLabel(asset)}</span>
                  </span>
                </div>

                <div className="otv-asset-body">
                  <div style={{ fontWeight: 600, fontSize: 'var(--od-text-md)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={asset.name}>
                    {asset.name}
                  </div>
                  <div className="otv-dam-meta-row">
                    <label className="otv-dam-check-wrap">
                      <input type="checkbox" checked={selectedKeys.has(key)} aria-label={copy.selectAsset(asset.name)} data-testid={`dam-select-${key}`} onChange={() => toggleSelect(key)} />
                      <span className="otv-subtle" style={{ maxWidth: '120px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {asset.projectName ?? asset.projectId}
                      </span>
                    </label>
                    <div className="otv-dam-batch-group">
                      {asset.model && <span className="otv-dam-model-pill">{asset.model}</span>}
                      <IconButton
                        type="button" variant="ghost" size="xs" aria-pressed={isFav}
                        aria-label={isFav ? copy.unfavorite : copy.favorite}
                        title={isFav ? copy.unfavorite : copy.favorite}
                        data-testid={`dam-fav-${key}`}
                        icon={isFav ? <RiStarFill size={13} className="otv-dam-icon-active" aria-hidden="true" /> : <RiStarLine size={13} aria-hidden="true" />}
                        onClick={() => updateMeta((prev) => toggleAssetFavorite(prev, key))}
                      />
                    </div>
                  </div>
                  <div className="otv-dam-tag-row">
                    {(meta?.tags ?? []).map((tag) => (
                      <span key={tag} className="otv-dam-tag-chip">
                        <span>{tag}</span>
                        <IconButton type="button" variant="ghost" size="xs" className="otv-dam-tag-remove" aria-label={copy.removeTag(tag)} icon={<RiCloseLine size={11} aria-hidden="true" />} onClick={() => updateMeta((prev) => removeAssetTag(prev, key, tag))} />
                      </span>
                    ))}
                    <Button type="button" variant="plain" size="xs" className="otv-dam-chip" aria-label={copy.addTag} data-testid={`dam-tag-toggle-${key}`} onClick={() => { setTagEditorKey((cur) => (cur === key ? null : key)); setTagDraft(''); }}>
                      <RiAddLine size={11} aria-hidden="true" />
                      <span>{copy.addTag}</span>
                    </Button>
                  </div>
                  {tagEditorKey === key && (
                    <form className="otv-dam-tag-form" onSubmit={(e) => { e.preventDefault(); handleAddTagSubmit(key); }}>
                      <input className="otv-dam-tag-input" type="text" value={tagDraft} placeholder={copy.tagPlaceholder} aria-label={copy.tagPlaceholder} onChange={(e) => setTagDraft(e.target.value)} />
                      <Button type="submit" size="xs" variant="secondary">{copy.addTag}</Button>
                    </form>
                  )}
                  <div className="otv-dam-actions">
                    <div className="otv-dam-batch-group">
                      {safeDownload && (
                        <a href={safeDownload} download={asset.name} rel="noopener noreferrer" className="otv-dam-download-link" data-testid={`dam-download-${key}`}>
                          <RiDownloadLine size={12} aria-hidden="true" />
                          <span>{copy.download}</span>
                        </a>
                      )}
                      <Button type="button" variant="plain" className="otv-link-action" onClick={() => void navigate(buildWorkspacePath(asset.projectId, 'canvas', asset.canvasId))}>
                        <span>{copy.openProject}</span>
                        <RiArrowRightUpLine size={12} aria-hidden="true" />
                      </Button>
                    </div>
                    {isConfirming && !isViewer ? (
                      <div className="otv-dam-batch-group">
                        <Button type="button" size="xs" variant="primary" disabled={deletingKey === key} data-testid={`dam-delete-confirm-${key}`} onClick={() => void handleDeleteOne(asset, key)}>
                          {deletingKey === key ? copy.deleting : copy.confirmDelete}
                        </Button>
                        <Button type="button" size="xs" variant="ghost" disabled={deletingKey === key} onClick={() => setConfirmDeleteKey(null)}>
                          {copy.cancelDelete}
                        </Button>
                      </div>
                    ) : (
                      <IconButton
                        type="button" variant="ghost" size="xs" disabled={isViewer || deletingKey === key}
                        aria-label={copy.delete} title={isViewer ? copy.viewerDeleteDisabled : copy.delete}
                        data-testid={`dam-delete-${key}`}
                        icon={<RiDeleteBinLine size={13} className="otv-dam-danger-text" aria-hidden="true" />}
                        onClick={() => { if (!isViewer) setConfirmDeleteKey(key); }}
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Dialog.Root handle={preview}>
        {({ payload }) => payload && (
          <Dialog.Portal container={portal}>
            <Dialog.Viewport className="otv-modal-backdrop">
              <Dialog.Popup className="otv-modal otv-asset-dialog">
                <div className="otv-modal-header">
                  <Dialog.Title className="otv-modal-title" title={payload.name}>{payload.name}</Dialog.Title>
                  <Dialog.Close render={<IconButton variant="ghost" size="sm" aria-label={t.app.close} icon={<RiCloseLine size={16} />} />} />
                </div>
                {payload.kind === 'video'
                  ? <video src={api.getAssetFileUrl(payload.projectId, payload)} controls autoPlay playsInline />
                  : <img src={api.getAssetFileUrl(payload.projectId, payload)} alt={payload.name} />}
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </div>
  );
}
