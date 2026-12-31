import { Button } from 'open-design-ui/button';
import type { AgentPermissionMode } from '@shared/agent-types';
import type { AgentExecutionMode, AspectRatio } from '@shared/types';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';

interface HomeComposerSettingsPopoverProps {
  stepLabel: string;
  autoLabel: string;
  permissionMode: AgentPermissionMode;
  executionMode: AgentExecutionMode;
  aspectRatio: AspectRatio;
  onPermissionChange: (mode: AgentPermissionMode) => void;
  onExecutionModeChange: (mode: AgentExecutionMode) => void;
  onAspectRatioChange: (ratio: AspectRatio) => void;
}

export function HomeComposerSettingsPopover({
  stepLabel,
  autoLabel,
  permissionMode,
  executionMode,
  aspectRatio,
  onPermissionChange,
  onExecutionModeChange,
  onAspectRatioChange,
}: HomeComposerSettingsPopoverProps) {
  const { homeComposerSettings: copy } = useI18n();
  const modeOptions = [
    { id: 'auto', label: copy.modeFull },
    { id: 'plan', label: copy.modePlan },
    { id: 'canvas-only', label: copy.modeCanvasOnly },
  ] as const;

  return (
    <div
      className="otv-composer-settings-popover otv-home-popover otv-home-popover--end"
      role="dialog"
      aria-label={copy.dialogAria}
      data-testid="home-composer-settings-popover"
    >
      <div className="otv-composer-settings-group">
        <div className="otv-composer-settings-label">{copy.confirmationMode}</div>
        <div className="otv-composer-seg">
          <Button
            variant="plain"
            type="button"
            className="otv-composer-seg-btn"
            data-active={permissionMode === 'on-request' || undefined}
            onClick={() => {
              trackUiClick('home_composer', 'toggle_permission', { option_value: 'on-request' });
              onPermissionChange('on-request');
            }}
          >
            {stepLabel}
          </Button>
          <Button
            variant="plain"
            type="button"
            className="otv-composer-seg-btn"
            data-active={permissionMode === 'auto' || undefined}
            onClick={() => {
              trackUiClick('home_composer', 'toggle_permission', { option_value: 'auto' });
              onPermissionChange('auto');
            }}
          >
            {autoLabel}
          </Button>
        </div>
        <p className="otv-composer-settings-hint">
          {permissionMode === 'on-request' ? copy.confirmStepHint : copy.confirmAutoHint}
        </p>
      </div>

      <div className="otv-composer-settings-group">
        <div className="otv-composer-settings-label">{copy.workflowMode}</div>
        <div className="otv-composer-seg">
          {modeOptions.map((item) => (
            <Button
              key={item.id}
              variant="plain"
              type="button"
              className="otv-composer-seg-btn"
              data-active={executionMode === item.id || undefined}
              onClick={() => {
                trackUiClick('home_composer', 'switch_agent_mode', { option_value: item.id });
                onExecutionModeChange(item.id);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="otv-composer-settings-group">
        <div className="otv-composer-settings-label">{copy.aspectRatio}</div>
        <div className="otv-composer-seg">
          {(['9:16', '16:9', '1:1'] as const).map((ratio) => (
            <Button
              key={ratio}
              variant="plain"
              type="button"
              className="otv-composer-seg-btn"
              data-active={aspectRatio === ratio || undefined}
              onClick={() => {
                trackUiClick('home_composer', 'select_aspect_ratio', { option_value: ratio });
                onAspectRatioChange(ratio);
              }}
            >
              {ratio}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
