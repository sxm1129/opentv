import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { MissingProviderCredentialsError } from './errors.ts';

export type SaveOutputs = (
  outputs: Array<{ buffer: Buffer; mimeType: string }>,
  saveToPath?: string,
) => Promise<Array<{ buffer: Buffer; mimeType: string }>>;

export type DownloadMedia = (
  url: string,
  options: { signal?: AbortSignal },
) => Promise<{ buffer: Buffer; mimeType: string }>;

export async function runFalOrWaveSpeedMedia(input: {
  provider: ProviderConfig;
  model: ModelDescriptor;
  modality: 'image' | 'video' | 'audio';
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  signal?: AbortSignal;
  download: DownloadMedia;
  save: SaveOutputs;
}) {
  const { provider, model, modality, prompt, image, extraParams, saveToPath, signal, download, save } = input;
  if (provider.kind === 'fal') {
    if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('fal API key is missing.');
    const { generateFalMedia } = await import('./fal.ts');
    const res = await generateFalMedia({
      apiKey: provider.apiKey, model: model.id, modality, prompt,
      ...(image !== undefined ? { image } : {}),
      extraParams, baseUrl: provider.baseUrl, signal,
    });
    const downloaded = await Promise.all(res.urls.map((u) => download(u, { signal })));
    return { modelId: model.id, providerId: provider.id, predictionId: res.requestId, estimatedCostUsd: 0, outputs: await save(downloaded, saveToPath) };
  }
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('WaveSpeed API key is missing.');
  const { generateWaveSpeedMedia } = await import('./wavespeed.ts');
  const res = await generateWaveSpeedMedia({
    apiKey: provider.apiKey, model: model.id, modality, prompt,
    ...(image !== undefined ? { image } : {}),
    extraParams, baseUrl: provider.baseUrl, signal,
  });
  const downloaded = await Promise.all(res.urls.map((u) => download(u, { signal })));
  return { modelId: model.id, providerId: provider.id, predictionId: res.predictionId, estimatedCostUsd: 0, outputs: await save(downloaded, saveToPath) };
}
