import { aiapbotDefaultMediaModel, defaultAiapbotTextModel, hasReadyAiapbotProvider } from '../../../shared/aiapbot-models.ts';
import { agentProviderModelId } from '../../../shared/agent-model-id.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../../../shared/model-presets.ts';
import { canonicalizeImageMode, canonicalizeVideoMode, isModelAvailable, modelMatchesMediaMode, selectMediaModel } from '../../../shared/model-capabilities.ts';
import type { ModelCatalog } from '@opendesignai/contracts';
import type { ModelDescriptor, ModelModality, ProviderConfig, UserSettingsConfig } from '../../../shared/types.ts';

type ModelRef = Pick<ModelDescriptor, 'id' | 'providerId'>;
type Defaults = UserSettingsConfig['defaultModels'];

// The local id may itself contain a prefix (opendesign:, fal:, …). Keep it
// intact for the OpenTV API. Only the catalog and picker use the composite id.
export function modelKey(model: ModelRef): string {
  return `${model.providerId}:${model.id}`;
}

// Account filtering affects new text nodes only. Existing bindings also drive
// the unavailable/login banner and cost estimate when absent from the picker.
export function nodeModelId(kind: ModelModality, bound: string | undefined, defaultText: string) {
  return bound || (kind === 'text' ? defaultText : undefined);
}

// Settings v1 stores a single wire id per modality. Remember its provider
// separately and ignore the pin if another client changes the wire id.
const pins = new Map<ModelModality, ModelRef>();
const storageKey = (kind: ModelModality) => `od.opentv.v1.defaultModel.${kind}`;

export function rememberProvider(model: ModelDescriptor) {
  const pin = { id: model.id, providerId: model.providerId };
  pins.set(model.modality, pin);
  try {
    localStorage.setItem(storageKey(model.modality), JSON.stringify(pin));
  } catch {
    // fail-open: storage may be disabled; current window retains its choice in memory
  }
}

export function pinnedKey(kind: ModelModality, id?: string): string | undefined {
  if (!id) return;
  let pin: ModelRef | null | undefined;
  try {
    pin = JSON.parse(localStorage.getItem(storageKey(kind)) ?? 'null');
  } catch {
    pin = pins.get(kind);
  }
  if (pin?.id === id && typeof pin.providerId === 'string' && pin.providerId) return modelKey(pin);
}

// Legacy catalogs can mark every chat endpoint as text. Check output modes
// so vision models that write scripts remain eligible.
function matchesDefaultModality(model: ModelDescriptor): boolean {
  const outputs = new Set<ModelModality>();
  const endpoint = model.id.split('/').at(-1) ?? '';
  for (const raw of [...(model.supportedModes ?? []), ...model.categories, endpoint]) {
    const mode = raw.trim().toLowerCase().replaceAll('_', '-');
    if (mode === 'upscale') continue; // Both image and video support this.
    if (mode === 'image-generation' || canonicalizeImageMode(mode)) outputs.add('image');
    else if (mode === 'video-generation' || canonicalizeVideoMode(mode)) outputs.add('video');
    else if (/^(?:text-to-)?(?:audio|speech|music|sfx|sound|tts)$/.test(mode)) outputs.add('audio');
    else if (mode.endsWith('-to-text')) outputs.add('text');
  }
  if (outputs.size) return outputs.has(model.modality);

  // Untyped Link rows only carry the generic LLM tag. Restrict the fallback
  // to known generation families, including provider-prefixed IDs.
  const imageFamily = /\b(?:gpt[- ]image[- ]\d+|gemini[- ]\d+(?:\.\d+)?[- ](?:flash|pro)[- ]image|nano[- ]banana)\b/i;
  return model.modality === 'image' || ![model.id, model.name, model.displayName].some(name => imageFamily.test(name));
}

export function defaultModelChoices(models: ModelDescriptor[], providers?: ProviderConfig[]) {
  const choices: Record<ModelModality, ModelDescriptor[]> = { text: [], image: [], video: [], audio: [] };
  // Standalone starts with unannotated AtlasCloud presets before /models
  // returns. Mounted catalogs own their credentials and availability.
  for (const model of models) {
    if (!matchesDefaultModality(model)) continue;
    const keyless = providers && model.providerKind === 'atlascloud' &&
      !providers.some(p => p.id === model.providerId && p.enabled && p.hasApiKey);
    choices[model.modality].push(keyless ? { ...model, available: false } : model);
  }
  for (const list of Object.values(choices)) {
    list.sort((a, b) => Number(isModelAvailable(b)) - Number(isModelAvailable(a)));
  }
  return choices;
}

export function modelDefaults(
  models: ModelDescriptor[],
  preferred: Defaults,
  providers?: readonly ProviderConfig[],
): ModelCatalog['defaults'] {
  const defaults: Record<string, string> = {};
  const aiapbotReady = Boolean(providers && hasReadyAiapbotProvider(providers));
  const atlasReady = Boolean(providers?.some((p) => p.kind === 'atlascloud' && p.enabled && (p.hasApiKey || p.apiKey?.trim())));
  for (const kind of ['text', 'image', 'video', 'audio'] as const) {
    const id = preferred?.[kind];
    const key = pinnedKey(kind, id);
    const candidates = models.filter((m) => m.modality === kind);
    const matches = candidates.filter((m) => key ? modelKey(m) === key : m.id === id);
    // Keep explicit pins actionable when unavailable, just like native selection.
    if (matches.length > 1 || (key && !isModelAvailable(matches[0]))) continue;
    // A keyless preset can match by ID. Resolve the effective default from
    // the workspace catalog without overwriting the saved preference.
    let selected = matches.find(isModelAvailable);
    if (!selected) {
      const available = candidates.filter(isModelAvailable);
      const account = available.filter((m) => m.providerKind === 'opendesign-account');
      const aiapbot = aiapbotReady
        ? (kind === 'text'
          ? defaultAiapbotTextModel(available, () => true)
          : aiapbotDefaultMediaModel(candidates, providers!, kind, undefined, '', isModelAvailable, modelMatchesMediaMode))
        : undefined;
      const atlas = atlasReady ? available.filter((m) => m.providerKind === 'atlascloud') : [];
      selected = aiapbot
        ?? (atlas.length
          ? (kind === 'text' ? atlas.find((m) => m.isDefault) ?? atlas[0] : selectMediaModel(atlas, [...providers!], false, kind, id))
          : undefined)
        ?? (kind === 'text'
          ? account.find((m) => m.isDefault) ?? account[0]
          : selectMediaModel(account, [], true, kind, id));
      selected ??= available.find((m) => m.isDefault) ?? available[0];
    }
    if (selected) defaults[kind] = modelKey(selected);
  }
  return defaults;
}

export function selectTextModels(
  models: ModelDescriptor[],
  providers: ProviderConfig[],
  signedIn?: boolean,
  preferred?: string,
  selected?: string,
  choice?: string,
  options: { hostDefaults?: Record<string, string>; native?: boolean; agentSession?: boolean } = {},
) {
  const text = models.filter((m) => m.modality === 'text' && (signedIn || m.providerKind !== 'opendesign-account'));
  const atlas = providers.find((p) => p.kind === 'atlascloud' && p.enabled && p.hasApiKey);
  const scoped = signedIn && !atlas ? text.filter((m) => m.providerKind !== 'atlascloud') : text;
  const aiapbotReady = hasReadyAiapbotProvider(providers);
  const aiapbotInScoped = aiapbotReady ? Boolean(defaultAiapbotTextModel(scoped, isModelAvailable)) : false;
  const atlasInScoped = Boolean(atlas && scoped.some((item) => item.providerId === atlas.id && isModelAvailable(item)));
  // Keep host/default pins and canvas bindings on their catalog keys. Mounted
  // hostDefaults are automatic defaults, so an explicit user pin or ready
  // Aiapbot/AtlasCloud default takes precedence over hostDefaults. A pi session
  // also needs the endpoint encoded in its single persisted modelId.
  const userPin = pinnedKey('text', preferred);
  const uniquePref = !userPin && preferred
    ? scoped.filter((m) => isModelAvailable(m) && (m.id === preferred || (options.agentSession && m.id === agentProviderModelId(m.providerId, preferred))))
    : [];
  const rawPin = options.hostDefaults
    ? (userPin ?? (uniquePref.length === 1 ? modelKey(uniquePref[0]) : (!preferred && (aiapbotInScoped || atlasInScoped) ? undefined : options.hostDefaults.text)))
    : userPin;
  const rows = options.agentSession ? scoped.map(m => {
    if (m.providerKind !== 'openai-compatible' && !(m.providerKind === 'atlascloud' && atlas) && !(m.providerKind === 'aiapbot' && aiapbotReady)) return m;
    const name = providers.find(p => p.id === m.providerId)?.name ?? m.providerId;
    return { ...m, id: agentProviderModelId(m.providerId, m.id), displayName: m.displayName + ' · ' + name };
  }) : scoped;
  const pinned = rawPin && scoped.findIndex(m => modelKey(m) === rawPin);
  const pin = typeof pinned === 'number' && pinned >= 0 ? modelKey(rows[pinned]) : rawPin;
  const usable = rows.filter(isModelAvailable);
  // Standalone setup previews keyless presets. Execution still checks credentials.
  const preview = !signedIn && !options.hostDefaults && !usable.length && scoped.length > 0;
  const available = preview ? rows.map(m => ({ ...m, available: true })) : usable;
  const textModels = preview ? available : [...available, ...rows.filter(m => !isModelAvailable(m))];
  const account = available.find(m => m.providerKind === 'opendesign-account' && m.isDefault)
    ?? available.find(m => m.providerKind === 'opendesign-account');
  const session = available.find((m) => m.id === selected ||
    (Boolean(options.agentSession) && m.providerKind === 'aiapbot' && typeof selected === 'string' && selected.length > 0 && m.id === agentProviderModelId(m.providerId, selected)));
  if (options.agentSession && selected && selected !== 'default' && (!session || preview)) {
    return { textModels, selectedKey: '', selectedModelId: '', unavailable: true };
  }
  const saved = available.find((m) => pin ? modelKey(m) === pin : m.id === preferred ||
    (options.agentSession && preferred && m.id === agentProviderModelId(m.providerId, preferred)));
  // A missing explicit provider must not silently switch a native request to
  // another account. Unpinned presets retain the normal Link/Atlas fallback.
  if (options.native !== false && !session && !choice && pin && !saved) {
    return agentSelection(textModels, pin, preferred ?? '');
  }
  const aiapbotText = aiapbotReady
    ? defaultAiapbotTextModel(available, () => true, (item, targetId) =>
      item.id === targetId || (Boolean(options.agentSession) && item.id === agentProviderModelId(item.providerId, targetId)))
    : undefined;
  const model = session ?? saved
    ?? (preview ? available.find(m => m.id === DEFAULT_MODEL_BY_MODALITY.text)
      : (pin ? undefined : aiapbotText) ?? (atlas && available.find(m => m.providerId === atlas.id)))
    ?? account ?? available[0];
  return agentSelection(textModels, choice ?? (model === saved ? pin : undefined), model?.id ?? '');
}

// The agent endpoint accepts only a wire id. Never dispatch an ambiguous
// choice or replace a missing provider with another one after a refresh.
export function agentSelection(models: ModelDescriptor[], choice: string | undefined, fallback: string) {
  const textModels = models.filter((m) => m.modality === 'text');
  const selected = choice
    ? textModels.find((m) => modelKey(m) === choice)
    : textModels.find((m) => m.id === fallback);
  const selectedModelId = selected?.id ?? fallback;
  const ambiguous = textModels.filter((m) => m.id === selectedModelId).length > 1;
  return {
    textModels,
    selectedModelId,
    selectedKey: choice ?? (selected ? modelKey(selected) : selectedModelId),
    unavailable: selected?.available === false || ambiguous || Boolean(choice && !selected),
  };
}

export function textModelOptions(models: ModelDescriptor[], surface: 'home' | 'agent') {
  const ids = new Set<string>();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const m of models) {
    if (ids.has(m.id)) duplicates.add(m.id);
    if (names.has(m.displayName)) duplicates.add(m.displayName);
    ids.add(m.id);
    names.add(m.displayName);
  }
  return models.map((m) => {
    const detail = surface === 'home' ? m.priceLabel : m.providerKind === 'opendesign-account' ? 'OpenDesign' : '';
    const provider = duplicates.has(m.id) || duplicates.has(m.displayName) ? ` (${m.providerId})` : '';
    return { value: modelKey(m), label: m.displayName + provider + (detail ? ` (${detail})` : '') };
  });
}
