import type { RefObject } from 'react';
import { ConfirmDialog } from '../common/ConfirmDialog';

export interface CanvasDeleteTarget {
  projectId: string;
  canvasId: string;
  name: string;
  positionIndex: number;
  nodeCount: number;
  isActive: boolean;
  hasDuplicateName: boolean;
}

interface CanvasDeleteDialogProps {
  pendingDelete: CanvasDeleteTarget | null;
  deleteError: string | null;
  deletingCanvas: boolean;
  copy: {
    title: string;
    activeBadge: string;
    emptyCanvasCount: string;
    nodeCountSingle: string;
    nodeCountPlural: string;
    tabOrderLabel: string;
    duplicateHint: string;
    switchActiveNotice: string;
    impactEmpty: string;
    impactWithSingleNode: string;
    impactWithNodes: string;
    retryAction: string;
    confirmAction: string;
    deleting: string;
  };
  cancelLabel: string;
  closeLabel: string;
  finalFocusRef: RefObject<HTMLButtonElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}

export function CanvasDeleteDialog({
  pendingDelete,
  deleteError,
  deletingCanvas,
  copy: cd,
  cancelLabel,
  closeLabel,
  finalFocusRef,
  onConfirm,
  onCancel,
}: CanvasDeleteDialogProps) {
  return (
    <ConfirmDialog
      open={Boolean(pendingDelete)}
      title={cd.title}
      details={
        pendingDelete ? (
          <div className="otv-canvas-delete-summary" data-testid="delete-canvas-confirm-summary">
            <div className="otv-canvas-delete-summary-head">
              <span className="otv-canvas-delete-name">{pendingDelete.name}</span>
              {pendingDelete.isActive && (
                <span className="otv-canvas-switcher-active-pill">{cd.activeBadge}</span>
              )}
            </div>
            <div className="otv-canvas-delete-meta">
              <span>
                {pendingDelete.nodeCount === 0
                  ? cd.emptyCanvasCount
                  : pendingDelete.nodeCount === 1
                    ? cd.nodeCountSingle
                    : cd.nodeCountPlural.replace('{count}', String(pendingDelete.nodeCount))}
              </span>
              {pendingDelete.hasDuplicateName && (
                <>
                  <span className="otv-canvas-delete-meta-sep" aria-hidden="true">·</span>
                  <span>{cd.tabOrderLabel.replace('{n}', String(pendingDelete.positionIndex))}</span>
                </>
              )}
            </div>
            {pendingDelete.hasDuplicateName && (
              <p className="otv-canvas-delete-note">
                {cd.duplicateHint.replace('{n}', String(pendingDelete.positionIndex))}
              </p>
            )}
            {pendingDelete.isActive && <p className="otv-canvas-delete-note">{cd.switchActiveNotice}</p>}
          </div>
        ) : null
      }
      description={
        pendingDelete
          ? pendingDelete.nodeCount === 0
            ? cd.impactEmpty
            : pendingDelete.nodeCount === 1
              ? cd.impactWithSingleNode
              : cd.impactWithNodes.replace('{count}', String(pendingDelete.nodeCount))
          : ''
      }
      error={deleteError}
      confirmLabel={deleteError ? cd.retryAction : cd.confirmAction}
      loadingLabel={cd.deleting}
      cancelLabel={cancelLabel}
      closeLabel={closeLabel}
      confirmVariant="danger"
      loading={deletingCanvas}
      testId="delete-canvas-confirm-dialog"
      popupAttrs={pendingDelete ? { 'data-canvas-id': pendingDelete.canvasId } : undefined}
      finalFocusRef={finalFocusRef}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
