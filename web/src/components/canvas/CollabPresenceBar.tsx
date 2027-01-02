import React, { useCallback, useEffect, useRef, useState } from 'react';
import RiEyeLine from 'open-design-ui/icons/eye-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import { IconButton } from 'open-design-ui/icon-button';
import {
  deleteCollabPresence,
  getCollabState,
  openCollabEventStream,
  postCollabOps,
  upsertCollabPresence,
  type CollabPresencePeer,
  type CollabSyncStatus,
} from '../../api/cloud-collab';
import { isCloudDomMarker } from '../../api/transport';
import { getCollabStudioCopy } from '../../i18n/collab-studio';
import type { Locale } from '../../i18n/locale';
import { rememberCanvasBase } from '../../store/canvasBase';
import { useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';
import { LazyStyle } from '../common/LazyStyle';
import {
  createCollabSyncController,
  type CollabSyncController,
  type CollabSyncSnapshot,
} from './collabSyncController';
import collabPresenceCss from './collab-presence.css?inline';

export interface CollabPresenceViewProps {
  locale: Locale;
  peers: readonly CollabPresencePeer[];
  syncStatus: CollabSyncStatus;
  isViewer?: boolean;
  pendingCount?: number;
  maxVisible?: number;
  visible?: boolean;
  onRetry?: () => void;
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

export interface CollabCursorOverlayProps {
  locale: Locale;
  peers: readonly CollabPresencePeer[];
  selfActorId?: string;
}

export interface CollabPresenceBarProps {
  projectId: string;
  canvasId: string;
  maxVisible?: number;
  showCursors?: boolean;
}

function peerInitials(name: string, fallback: string): string {
  const cleaned = name.trim() || fallback;
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export const CollabCursorOverlay: React.FC<CollabCursorOverlayProps> = ({
  locale,
  peers,
  selfActorId,
}) => {
  const copy = getCollabStudioCopy(locale).presence;
  const activePeers = peers.filter(
    (peer) => peer.cursor && (!selfActorId || peer.actorId !== selfActorId),
  );
  if (activePeers.length === 0) return null;

  return (
    <div
      className="otv-collab-cursors"
      aria-hidden="true"
      data-testid="collab-cursor-overlay"
    >
      {activePeers.map((peer) => {
        const x = peer.cursor?.x ?? 0;
        const y = peer.cursor?.y ?? 0;
        const name = peer.displayName || copy.defaultPeerName;
        return (
          <div
            key={peer.actorId}
            className="otv-collab-cursor"
            data-testid={`collab-cursor-${peer.actorId}`}
            style={{ transform: `translate3d(${x}px, ${y}px, 0)` }}
          >
            <span
              className="otv-collab-cursor-dot"
              style={{ backgroundColor: peer.color }}
            />
            <span className="otv-collab-cursor-label" title={copy.cursorLabel(name)}>
              {name}
            </span>
          </div>
        );
      })}
    </div>
  );
};

export const CollabPresenceView: React.FC<CollabPresenceViewProps> = ({
  locale,
  peers,
  syncStatus,
  isViewer = false,
  pendingCount = 0,
  maxVisible = 4,
  visible = true,
  onRetry,
  containerRef,
}) => {
  if (!visible) return null;
  const copy = getCollabStudioCopy(locale).presence;
  const cap = Math.max(1, maxVisible);
  const shownPeers = peers.slice(0, cap);
  const overflowCount = Math.max(0, peers.length - shownPeers.length);
  const statusText =
    syncStatus === 'connected'
      ? copy.connected
      : syncStatus === 'syncing'
        ? copy.syncing
        : copy.offline;

  return (
    <>
      <LazyStyle id="collab-presence" css={collabPresenceCss} />
      <div
        ref={containerRef}
        className="otv-collab-bar"
        role="status"
        aria-live="polite"
        aria-label={copy.ariaLabel}
        data-testid="collab-presence-bar"
        data-sync-status={syncStatus}
      >
        <span className="otv-collab-status">
          <span
            className={`otv-collab-dot is-${syncStatus}`}
            aria-hidden="true"
            data-testid="collab-sync-dot"
          />
          <span className="otv-collab-status-text">{statusText}</span>
        </span>

        {pendingCount > 0 && (
          <span
            className="otv-collab-pending"
            title={copy.pendingOps(pendingCount)}
            data-testid="collab-pending-count"
          >
            {copy.pendingOps(pendingCount)}
          </span>
        )}

        {shownPeers.length > 0 && (
          <div
            className="otv-collab-avatars"
            aria-label={copy.collaboratorCount(peers.length)}
            data-testid="collab-avatar-list"
          >
            {shownPeers.map((peer) => {
              const name = peer.displayName || copy.defaultPeerName;
              const selectedCount = peer.selectedNodeIds?.length ?? 0;
              const label =
                selectedCount > 0
                  ? copy.peerSelectedCount(name, selectedCount)
                  : copy.peerActiveLabel(name);
              return (
                <span
                  key={peer.actorId}
                  className="otv-collab-avatar"
                  title={label}
                  aria-label={label}
                  data-testid={`collab-avatar-${peer.actorId}`}
                  style={{ borderColor: peer.color }}
                >
                  {peerInitials(name, copy.defaultPeerName)}
                </span>
              );
            })}
            {overflowCount > 0 && (
              <span
                className="otv-collab-avatar is-overflow"
                title={copy.overflowLabel(overflowCount)}
                aria-label={copy.overflowLabel(overflowCount)}
                data-testid="collab-avatar-overflow"
              >
                +{overflowCount}
              </span>
            )}
          </div>
        )}

        {isViewer && (
          <span
            className="otv-collab-viewer-badge"
            data-testid="collab-viewer-badge"
          >
            <RiEyeLine size={12} aria-hidden="true" />
            <span>{copy.readOnlyViewer}</span>
          </span>
        )}

        {syncStatus === 'offline' && onRetry && (
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={copy.retryLabel}
            onClick={onRetry}
            data-testid="collab-retry-btn"
            icon={<RiRefreshLine size={12} aria-hidden="true" />}
          />
        )}
      </div>
    </>
  );
};

const INITIAL_SNAPSHOT: CollabSyncSnapshot = {
  syncStatus: 'syncing',
  peers: [],
  pendingCount: 0,
  readOnly: false,
  unavailable: false,
  lastSeq: 0,
};

export const CollabPresenceBar: React.FC<CollabPresenceBarProps> = ({
  projectId,
  canvasId,
  maxVisible = 4,
  showCursors = true,
}) => {
  const locale = useAppStore((s) => s.locale);
  const session = useCloudSession((s) => s.session);
  const cloudActive = isCloudDomMarker() && session?.cloudMode === true;
  const isViewer = session?.user.role === 'viewer';
  const selfActorId = session?.user.id || undefined;
  const displayName = session?.user.displayName || undefined;

  const [snapshot, setSnapshot] = useState<CollabSyncSnapshot>({
    ...INITIAL_SNAPSHOT,
    readOnly: isViewer,
  });
  const barRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<CollabSyncController | null>(null);

  const handleRetry = useCallback(() => {
    controllerRef.current?.retry();
  }, []);

  useEffect(() => {
    if (!cloudActive || !projectId || !canvasId) return;
    const stageElement =
      barRef.current?.closest('.otv-responsive-canvas, .otv-flow-wrap, .otv-canvas-stage') ??
      (typeof document !== 'undefined'
        ? document.querySelector('.otv-responsive-canvas, .otv-flow-wrap, .otv-canvas-stage')
        : null);

    const controller = createCollabSyncController({
      projectId,
      canvasId,
      actorId: selfActorId,
      displayName,
      isViewer,
      store: useAppStore,
      client: {
        getState: getCollabState,
        postOps: postCollabOps,
        upsertPresence: upsertCollabPresence,
        deletePresence: deleteCollabPresence,
        openStream: openCollabEventStream,
      },
      rememberBase: rememberCanvasBase,
      stageElement,
      onSnapshot: setSnapshot,
    });
    controllerRef.current = controller;
    controller.start();

    return () => {
      controller.stop();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [cloudActive, projectId, canvasId, selfActorId, displayName, isViewer]);

  if (!cloudActive || snapshot.unavailable || !projectId || !canvasId) return null;

  return (
    <>
      <CollabPresenceView
        locale={locale}
        peers={snapshot.peers}
        syncStatus={snapshot.syncStatus}
        isViewer={isViewer || snapshot.readOnly}
        pendingCount={snapshot.pendingCount}
        maxVisible={maxVisible}
        visible
        onRetry={handleRetry}
        containerRef={barRef}
      />
      {showCursors && (
        <CollabCursorOverlay
          locale={locale}
          peers={snapshot.peers}
          selfActorId={selfActorId}
        />
      )}
    </>
  );
};

export default CollabPresenceBar;
