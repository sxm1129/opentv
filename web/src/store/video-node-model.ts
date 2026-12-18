import { defaultAiapbotVideoModelId, hasReadyAiapbotProvider } from '../../../shared/aiapbot-models.ts';
import { selectMediaModel } from '../../../shared/model-capabilities.ts';
import type { ModelDescriptor, ProviderConfig } from '../../../shared/types.ts';

function preferredVideoModel(models: ModelDescriptor[], preferred: string | undefined, mode: string): ModelDescriptor | undefined {
  const id = preferred?.trim();
  if (!id) return undefined;
  const normalized = mode.trim().toLowerCase();
  return models.find((model) => {
    if (model.available === false || model.modality !== 'video') return false;
    const named = model.id === id || model.aliases?.includes(id);
    if (!named) return false;
    return !normalized || !model.supportedModes?.length || model.supportedModes.includes(normalized);
  });
}

export function pickVideoNodeModel(
  models: ModelDescriptor[],
  providers: readonly ProviderConfig[],
  signedIn: boolean | undefined,
  preferred: string | undefined,
  mode: string,
): ModelDescriptor | undefined {
  const saved = preferredVideoModel(models, preferred, mode);
  if (saved) return saved;
  const aiapbotDefault = hasReadyAiapbotProvider(providers) ? defaultAiapbotVideoModelId(mode) : undefined;
  if (!aiapbotDefault) return selectMediaModel(models, [...providers], signedIn, 'video', preferred, mode);
  return models.find((model) => model.id === aiapbotDefault && model.providerKind === 'aiapbot') ?? {
    id: aiapbotDefault,
    name: 'MiniMax H3',
    displayName: 'MiniMax H3',
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    modality: 'video',
    categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME'],
    costTier: 'standard',
    supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'],
    supportsFirstLastFrame: true,
    supportsReferenceImages: false,
    available: true,
  };
}
