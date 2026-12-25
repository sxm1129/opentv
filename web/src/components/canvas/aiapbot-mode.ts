import { isMaasUnsupportedMode } from '../../../../shared/maas-mode.ts';
import type { ModelDescriptor, NodeType } from '../../../../shared/types.ts';
import { modelSupportsMode } from './nodeModeSelection.ts';

export function aiapbotModeLocked(
  model: ModelDescriptor | undefined,
  nodeType: NodeType,
  modeId: string,
  maasOnly = false,
): boolean {
  if (maasOnly && (nodeType === 'video' || nodeType === 'image' || nodeType === 'audio') && isMaasUnsupportedMode(modeId)) {
    return true;
  }
  if (!model || model.providerKind !== 'aiapbot') return false;
  if (nodeType !== 'video' && nodeType !== 'image' && nodeType !== 'audio') return false;
  return !modelSupportsMode(model, nodeType, modeId);
}
