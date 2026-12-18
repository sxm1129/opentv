import type { ModelDescriptor, NodeType } from '../../../../shared/types.ts';
import { modelSupportsMode } from './nodeModeSelection.ts';

export function aiapbotModeLocked(model: ModelDescriptor | undefined, nodeType: NodeType, modeId: string): boolean {
  if (!model || model.providerKind !== 'aiapbot') return false;
  if (nodeType !== 'video' && nodeType !== 'image' && nodeType !== 'audio') return false;
  return !modelSupportsMode(model, nodeType, modeId);
}
