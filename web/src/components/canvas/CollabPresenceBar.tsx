import React, { useCallback, useEffect, useRef, useState } from 'react';
import RiEyeLine from 'open-design-ui/icons/eye-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CollabApiError,
  deleteCollabPresence,
  getCollabState,
  openCollabEventStream,
  upsertCollabPresence,
  type CollabPresencePeer,
  type CollabSyncStatus,
} from '../../api/cloud-collab';
import { isCloudDomMarker } from '../../api/transport';
import { getCollabStudioCopy } from '../../i18n/collab-studio';
import type { Locale } from '../../i18n/locale';
import { useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';
import { LazyStyle } from '../common/LazyStyle';
import collabPresenceCss from './collab-presence.css?inline';

export interface CollabPresenceViewProps {
  locale: Locale;
  peers: readonly CollabPresencePeer[];
  syncStatus: CollabSyncStatus;
  isViewer?: boolean;
  maxVisible?: number;
  visible?: boolean;
  onRetry?: () => void;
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
  maxVisible = 4,
  visible = true,
  onRetry,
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

        {shownPeers.length > 0 && (
          <div
            className="otv-collab-avatars"
            aria-label={copy.collaboratorCount(peers.length)}
            data-testid="collab-avatar-list"
          >
            {shownPeers.map((peer) => {
              const name = peer.displayName || copy.defaultPeerName;
              return (
                <span
                  key={peer.actorId}
                  className="otv-collab-avatar"
                  title={copy.peerActiveLabel(name)}
                  aria-label={copy.peerActiveLabel(name)}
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

  const [unavailable, setUnavailable] = useState(false);
  const [syncStatus, setSyncStatus] = useState<CollabSyncStatus>('syncing');
  const [peers, setPeers] = useState<CollabPresencePeer[]>([]);
  const [retryTick, setRetryTick] = useState(0);
  const lastSeqRef = useRef(0);

  const handleRetry = useCallback(() => {
    setUnavailable(false);
    setSyncStatus('syncing');
    setRetryTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!cloudActive || !projectId || !canvasId) return;
    const ctrl = new AbortController();
    let closeStream: (() => void) | null = null;
    let announced = false;

    void (async () => {
      try {
        const state = await getCollabState(projectId, canvasId, ctrl.signal);
        if (ctrl.signal.aborted) return;
        lastSeqRef.current = state.serverSeq;
        setPeers(state.presence);
        setUnavailable(false);
        setSyncStatus('connected');

        if (selfActorId) {
          announced = true;
          void upsertCollabPresence(
            projectId,
            canvasId,
            {
              actorId: selfActorId,
              displayName: session?.user.displayName || undefined,
            },
            ctrl.signal,
          )
            .then((nextPresence) => {
              if (!ctrl.signal.aborted) setPeers(nextPresence);
            })
            .catch(() => { // fail-open: initial state already populated presence without heartbeat write.
              return;
            });
        }

        closeStream = openCollabEventStream(projectId, canvasId, {
          sinceSeq: state.serverSeq,
          signal: ctrl.signal,
          onOpen: () => {
            if (!ctrl.signal.aborted) setSyncStatus('connected');
          },
          onOps: ({ serverSeq }) => {
            if (typeof serverSeq === 'number' && serverSeq > lastSeqRef.current) {
              lastSeqRef.current = serverSeq;
            }
          },
          onPresence: (nextPresence) => {
            if (!ctrl.signal.aborted) setPeers(nextPresence);
          },
          onError: () => {
            if (!ctrl.signal.aborted) setSyncStatus('offline');
          },
        });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof CollabApiError && (err.status === 404 || err.status === 403 || err.status === 501)) {
          setUnavailable(true);
          return;
        }
        setUnavailable(false);
        setSyncStatus('offline');
      }
    })();

    return () => {
      ctrl.abort();
      closeStream?.();
      if (selfActorId && announced) {
        void deleteCollabPresence(projectId, canvasId).catch(() => { // fail-open: presence TTL prunes stale actors on unmount.
          return;
        });
      }
    };
  }, [cloudActive, projectId, canvasId, selfActorId, session?.user.displayName, retryTick]);

  if (!cloudActive || unavailable || !projectId || !canvasId) return null;

  return (
    <>
      <CollabPresenceView
        locale={locale}
        peers={peers}
        syncStatus={syncStatus}
        isViewer={isViewer}
        maxVisible={maxVisible}
        visible
        onRetry={handleRetry}
      />
      {showCursors && (
        <CollabCursorOverlay
          locale={locale}
          peers={peers}
          selfActorId={selfActorId}
        />
      )}
    </>
  );
};

export default CollabPresenceBar;
