import { defaultAiapbotVideoModelId, hasReadyAiapbotProvider } from '../../../shared/aiapbot-models.ts';
import { isModelAvailable, selectMediaModel } from '../../../shared/model-capabilities.ts';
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
  const aiapbotReady = hasReadyAiapbotProvider(providers);
  const aiapbotDefault = aiapbotReady ? defaultAiapbotVideoModelId(mode) : undefined;
  const catalogAiapbot = aiapbotDefault
    ? models.find((model) => model.id === aiapbotDefault && model.providerKind === 'aiapbot' && isModelAvailable(model))
    : undefined;
  if (catalogAiapbot) return catalogAiapbot;
  const pool = aiapbotReady ? models : models.filter((model) => model.providerKind !== 'aiapbot');
  return selectMediaModel(pool, [...providers], signedIn, 'video', preferred, mode);
}
