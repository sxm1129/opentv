import type { CanvasNodeData, ModelDescriptor } from './types.ts';

export type SpeechData = Pick<CanvasNodeData, 'model' | 'providerId' | 'mode' | 'audioTrackKind' | 'voiceId' |
  'speakerVoice' | 'voiceSource' | 'previousVoice' | 'takeHistory' | 'outputAssets'>;

export function canUseBuiltInVoice(model?: ModelDescriptor) {
  const caps = model?.capabilities;
  return (model?.providerKind === 'openai-compatible' || model?.providerKind === 'aiapbot') && !caps?.voices?.length && !caps?.defaultVoice && !caps?.voiceRequired;
}

// Editing preserves existing IDs, including a voice whose catalog is unavailable.
// Only a new shot may inherit the declared default. Validate availability before running.
export function speechSelection(model: ModelDescriptor | undefined, data: SpeechData) {
  const speaker = data.speakerVoice?.trim();
  const id = data.voiceId?.trim();
  const requested = speaker || id;
  const conflict = speaker && id && speaker !== id;
  const hasNamedVoice = data.voiceSource === 'selected' || data.voiceSource === 'default' ||
    data.previousVoice || data.takeHistory?.some(take => take.voiceId);
  const hasVoiceover = (asset: { role?: string }) => !asset.role || asset.role === 'voiceover';
  const hasHistory = hasNamedVoice || data.voiceSource === 'unconfirmed' ||
    data.takeHistory?.some(take => !take.outputAssets?.length || take.outputAssets.some(hasVoiceover)) ||
    data.outputAssets?.some(hasVoiceover);
  const caps = model?.capabilities;
  const preferred = caps?.defaultVoice;
  const voice = requested || (!hasHistory && preferred && (caps?.voices?.length ? caps.voices : [preferred]).includes(preferred.trim())
    ? preferred.trim() : undefined);
  const source = requested ? data.voiceSource === 'default' ? 'default' : 'selected' : voice ? 'default' : undefined;
  return { requested, conflict, hasNamedVoice, hasHistory, voice, source } as const;
}
