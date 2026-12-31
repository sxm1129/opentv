import React from 'react';
import RiCursorLine from 'open-design-ui/icons/cursor-line';
import RiFolderAddLine from 'open-design-ui/icons/folder-add-line';
import RiImageAddLine from 'open-design-ui/icons/image-add-line';
import RiRhythmLine from 'open-design-ui/icons/rhythm-line';
import RiVideoLine from 'open-design-ui/icons/video-line';
import { Button } from 'open-design-ui/button';
import type { NodeType } from '@shared/types';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';

interface EmptyCanvasOverlayProps {
  isViewer: boolean;
  readOnlyHint: string;
  activeProjectId: string | null;
  onRequestLocalAssets: () => void;
  onSpawnNode: (nodeType: NodeType) => void;
}

export const EmptyCanvasOverlay: React.FC<EmptyCanvasOverlayProps> = ({
  isViewer,
  readOnlyHint,
  activeProjectId,
  onRequestLocalAssets,
  onSpawnNode,
}) => {
  const { emptyCanvas: copy } = useI18n();
  const workPayload = activeProjectId ? { work_id: activeProjectId } : {};

  return (
    <div className="otv-empty-canvas-overlay">
      <div className="otv-empty-canvas-box">
        {isViewer ? (
          <div className="otv-empty-hint-pill" data-testid="canvas-empty-viewer-readonly">
            <span>{readOnlyHint}</span>
          </div>
        ) : (
          <>
            <div className="otv-empty-hint-pill">
              <span>{copy.doubleClick}</span>
              <RiCursorLine size={13} className="otv-empty-hint-icon" aria-hidden="true" />
              <span>{copy.createNode}</span>
            </div>

            <div className="otv-empty-cards-4">
              <Button
                type="button"
                variant="plain"
                className="otv-empty-card"
                title={copy.localAssetsHint}
                onClick={() => {
                  trackUiClick('project_import', 'link_folder', workPayload);
                  onRequestLocalAssets();
                }}
              >
                <span className="otv-empty-card-icon">
                  <RiFolderAddLine size={20} aria-hidden="true" />
                </span>
                <span className="otv-empty-card-title">{copy.localAssetsTitle}</span>
              </Button>

              <Button
                type="button"
                variant="plain"
                className="otv-empty-card"
                title={copy.genImageHint}
                onClick={() => {
                  trackUiClick('canvas_create', 'add_node', { option_value: 'image', trigger: 'empty_guide', ...workPayload });
                  onSpawnNode('image');
                }}
              >
                <span className="otv-empty-card-icon">
                  <RiImageAddLine size={20} aria-hidden="true" />
                </span>
                <span className="otv-empty-card-title">{copy.genImageTitle}</span>
              </Button>

              <Button
                type="button"
                variant="plain"
                className="otv-empty-card"
                title={copy.genVideoHint}
                onClick={() => {
                  trackUiClick('canvas_create', 'add_node', { option_value: 'video', trigger: 'empty_guide', ...workPayload });
                  onSpawnNode('video');
                }}
              >
                <span className="otv-empty-card-icon">
                  <RiVideoLine size={20} aria-hidden="true" />
                </span>
                <span className="otv-empty-card-title">{copy.genVideoTitle}</span>
              </Button>

              <Button
                type="button"
                variant="plain"
                className="otv-empty-card"
                title={copy.genAudioHint}
                onClick={() => {
                  trackUiClick('canvas_create', 'add_node', { option_value: 'audio', trigger: 'empty_guide', ...workPayload });
                  onSpawnNode('audio');
                }}
              >
                <span className="otv-empty-card-icon">
                  <RiRhythmLine size={20} aria-hidden="true" />
                </span>
                <span className="otv-empty-card-title">{copy.genAudioTitle}</span>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
