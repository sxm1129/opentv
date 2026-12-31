import { use, useCallback, useState } from 'react';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiCloudLine from 'open-design-ui/icons/cloud-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from 'open-design-ui/popover';
import {
  CloudSyncAppsApiError,
  ackProjectSync,
  diffProjectSync,
  getProjectSyncManifest,
  type ProjectSyncDiffResponse,
  type ProjectSyncManifest,
} from '../../api/cloud-sync-apps';
import { isCloudDomMarker } from '../../api/transport';
import { getSyncAppsCopy } from '../../i18n/sync-apps';
import { PortalContainer } from '../../productRoot';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { LazyStyle } from '../common/LazyStyle';

const CLOUD_SYNC_CSS = `
.otv-csb-popover {
  width: min(320px, calc(100vw - 24px));
  padding: var(--od-space-12);
  display: flex;
  flex-direction: column;
  gap: var(--od-space-10);
  background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle);
  border-radius: var(--otv-radius-md);
}
.otv-csb-meta {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-6);
  padding: var(--od-space-8) var(--od-space-10);
  border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-csb-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--od-space-8);
  font-size: var(--od-text-xs);
  color: var(--otv-text-2);
}
.otv-csb-mono {
  font-family: var(--otv-font-mono);
  color: var(--otv-text-1);
  font-size: var(--od-text-xs);
}
.otv-csb-diff-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--od-space-6);
}
.otv-csb-stat {
  display: flex;
  flex-direction: column;
  gap: var(--od-space-2);
  padding: var(--od-space-8);
  border-radius: var(--otv-radius-sm);
  background: var(--otv-surface-2);
  border: 1px solid var(--otv-border-subtle);
}
.otv-csb-stat-label {
  font-size: var(--od-text-xs);
  color: var(--otv-text-3);
}
.otv-csb-stat-value {
  font-size: var(--od-text-md);
  font-weight: var(--od-weight-semibold);
  color: var(--otv-text-1);
}
.otv-csb-stat-value.is-accent { color: var(--od-accent); }
.otv-csb-stat-value.is-warning { color: var(--otv-warning); }
.otv-csb-stat-value.is-success { color: var(--otv-success); }
.otv-csb-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--od-space-8);
  flex-wrap: wrap;
}
`;

export interface CloudSyncBadgeProps {
  initialManifest?: ProjectSyncManifest | null;
  initialDiff?: ProjectSyncDiffResponse | null;
  roleOverride?: 'owner' | 'admin' | 'editor' | 'viewer';
}

function formatShortHash(hash: string | null | undefined): string {
  if (!hash) return '—';
  return hash.length > 12 ? `${hash.slice(0, 12)}...` : hash;
}

function formatSyncTime(iso: string | null | undefined, fallback: string): string {
  if (!iso) return fallback;
  return iso.slice(0, 19).replace('T', ' ');
}

export function CloudSyncBadge({
  initialManifest = null,
  initialDiff = null,
  roleOverride,
}: CloudSyncBadgeProps = {}) {
  const locale = useAppStore((s) => s.locale);
  const portalContainer = use(PortalContainer);
  const project = useAppStore((s) => s.getActiveProject());
  const storeIsViewer = useIsCloudViewer();
  const isViewer = roleOverride ? roleOverride === 'viewer' : storeIsViewer;

  const [open, setOpen] = useState(false);
  const [manifest, setManifest] = useState<ProjectSyncManifest | null>(initialManifest);
  const [diff, setDiff] = useState<ProjectSyncDiffResponse | null>(initialDiff);
  const [checking, setChecking] = useState(false);
  const [acking, setAcking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const copy = getSyncAppsCopy(locale).syncBadge;

  const handleCheckDiff = useCallback(async () => {
    if (!project || checking) return;
    setChecking(true);
    setError(null);
    setNotice(null);
    try {
      const nextManifest = await getProjectSyncManifest(project.id);
      setManifest(nextManifest);
      const localBaseline = nextManifest.assets.map(({ rel, sha256, sizeBytes }) => ({
        rel,
        sha256,
        sizeBytes,
      }));
      const nextDiff = await diffProjectSync(project.id, localBaseline);
      setDiff(nextDiff);
    } catch (err) {
      // fail-open: preserve last manifest/diff state and show localized error feedback.
      setError(err instanceof CloudSyncAppsApiError ? err.message : copy.diffFailed);
    } finally {
      setChecking(false);
    }
  }, [checking, copy.diffFailed, project]);

  const handleAck = useCallback(async () => {
    if (!project || isViewer || acking) return;
    setAcking(true);
    setError(null);
    setNotice(null);
    try {
      const ack = await ackProjectSync(project.id, {
        expectedRevision: manifest?.syncRevision,
        canvasSha256: manifest?.canvasSha256 ?? undefined,
      });
      setManifest((prev) => ({
        projectId: ack.projectId,
        syncRevision: ack.syncRevision,
        canvasSha256: ack.canvasSha256,
        lastSyncedAt: ack.lastSyncedAt,
        assets: prev?.assets ?? [],
      }));
      setNotice(copy.ackSuccess(ack.syncRevision));
    } catch (err) {
      // fail-open: surface conflict or API error so user can refresh manifest safely.
      if (err instanceof CloudSyncAppsApiError && (err.status === 409 || err.code === 'SYNC_REVISION_CONFLICT')) {
        setError(copy.syncConflict);
      } else {
        setError(err instanceof CloudSyncAppsApiError ? err.message : copy.ackFailed);
      }
    } finally {
      setAcking(false);
    }
  }, [acking, copy, isViewer, manifest, project]);

  if (!isCloudDomMarker() || !project) return null;

  const revision = manifest?.syncRevision ?? null;
  const triggerAria = copy.triggerAria(revision);

  return (
    <>
      <LazyStyle id="otv-cloud-sync-badge" css={CLOUD_SYNC_CSS} />
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen && !manifest && !checking) {
            void handleCheckDiff();
          }
        }}
      >
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="plain"
              className="otv-badge otv-subbar-cast-pill otv-subbar-cast-idle"
              title={triggerAria}
              aria-label={triggerAria}
              data-testid="cloud-sync-badge"
            >
              <RiCloudLine size={12} aria-hidden="true" />
              <span className="otv-hide-label-md">
                {revision !== null ? `${copy.triggerLabel} · r${revision}` : copy.triggerLabel}
              </span>
            </Button>
          }
        />
        <PopoverContent
          container={portalContainer}
          placement="bottom-end"
          arrow={false}
          sideOffset={6}
          positionerClassName="otv-od-positioner"
          className="otv-popover otv-csb-popover"
          data-testid="cloud-sync-popover"
        >
          <PopoverTitle style={{ fontSize: 'var(--od-text-sm)' }}>
            {copy.popoverTitle}
          </PopoverTitle>

          <div className="otv-csb-meta">
            <div className="otv-csb-row">
              <span>{copy.revisionLabel}</span>
              <span className="otv-csb-mono" data-testid="cloud-sync-revision">
                {revision !== null ? `r${revision}` : '—'}
              </span>
            </div>
            <div className="otv-csb-row">
              <span>{copy.lastSyncedLabel}</span>
              <span>{formatSyncTime(manifest?.lastSyncedAt, copy.neverSynced)}</span>
            </div>
            <div className="otv-csb-row">
              <span>{copy.canvasHashLabel}</span>
              <span className="otv-csb-mono">{formatShortHash(manifest?.canvasSha256)}</span>
            </div>
            {manifest && (
              <div className="otv-csb-row">
                <span>{copy.assetCountLabel(manifest.assets.length)}</span>
              </div>
            )}
          </div>

          {diff && (
            <div className="otv-csb-diff-grid" data-testid="cloud-sync-diff-grid">
              <div className="otv-csb-stat">
                <span className="otv-csb-stat-label">{copy.unchangedLabel}</span>
                <span className="otv-csb-stat-value is-success">{diff.unchanged.length}</span>
              </div>
              <div className="otv-csb-stat">
                <span className="otv-csb-stat-label">{copy.reusableLabel}</span>
                <span className="otv-csb-stat-value is-accent">{diff.reusableBySha256.length}</span>
              </div>
              <div className="otv-csb-stat">
                <span className="otv-csb-stat-label">{copy.missingCloudLabel}</span>
                <span className="otv-csb-stat-value is-warning">{diff.missingOnCloud.length}</span>
              </div>
              <div className="otv-csb-stat">
                <span className="otv-csb-stat-label">{copy.missingLocalLabel}</span>
                <span className="otv-csb-stat-value">{diff.missingOnLocal.length}</span>
              </div>
            </div>
          )}

          {error && <Alert variant="error" compact>{error}</Alert>}
          {notice && <Alert variant="success" compact>{notice}</Alert>}

          <div className="otv-csb-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={checking}
              icon={<RiRefreshLine size={13} aria-hidden="true" />}
              data-testid="cloud-sync-check-diff"
              onClick={() => void handleCheckDiff()}
            >
              {checking ? copy.checkingDiff : copy.checkDiff}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={isViewer || acking}
              title={isViewer ? copy.viewerAckDisabled : copy.ackSync}
              icon={<RiCheckLine size={13} aria-hidden="true" />}
              data-testid="cloud-sync-ack-btn"
              onClick={() => void handleAck()}
            >
              {acking ? copy.ackingSync : copy.ackSync}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}

export default CloudSyncBadge;
