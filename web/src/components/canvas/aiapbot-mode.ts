import { isMaasUnsupportedMode } from '../../../../shared/maas-mode.ts';
import { isModelAvailable } from '../../../../shared/model-capabilities.ts';
import type { ModelDescriptor, NodeType } from '../../../../shared/types.ts';
import { modelSupportsMode } from './nodeModeSelection.ts';

export function aiapbotModeLocked(
  model: ModelDescriptor | undefined,
  nodeType: NodeType,
  modeId: string,
  maasOnly = false,
  models?: readonly ModelDescriptor[],
): boolean {
  if (nodeType !== 'video' && nodeType !== 'image' && nodeType !== 'audio') return false;
  if (maasOnly && isMaasUnsupportedMode(modeId, undefined, nodeType)) return true;
  if (!model || model.providerKind !== 'aiapbot') return false;
  if (modelSupportsMode(model, nodeType, modeId)) return false;
  if (models) {
    const scoped = models.filter(
      (item) => item.modality === nodeType && item.providerKind === 'aiapbot' && isModelAvailable(item),
    );
    if (!scoped.length) return false;
    return !scoped.some((item) => modelSupportsMode(item, nodeType, modeId));
  }
  return true;
}
