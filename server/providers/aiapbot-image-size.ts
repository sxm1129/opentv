import { createHash } from 'node:crypto';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { aiapbotHeaders, cancelResponseBody, readJson, type AiapbotFetch } from './aiapbot-http.ts';
import { AiapbotImageAspectError } from './errors.ts';
import {
  H3_PIXEL_SIZES,
  aiapbotH3ImageAspectRatios,
  aiapbotUndeclaredImageAspectRatios,
  isAiapbotH3ImageModel,
  mappedAiapbotImagePixelSizes,
} from './aiapbot-image-tables.ts';
import type { ImageGenerationRequest } from './store.ts';

export { aiapbotH3ImageAspectRatios, aiapbotUndeclaredImageAspectRatios, isAiapbotH3ImageModel };

const SIZE_CACHE_TTL_MS = 10 * 60_000;
const SIZE_CACHE_MAX_ENTRIES = 512;
const sizeCache = new Map<string, { expiresAt: number; sizes: string[] }>();

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => typeof item === 'string' && item.trim() ? [item.trim()] : []);
}

/** Read declared image sizes from GET /v1/models/{id}. Unknown shapes yield no sizes. */
export function declaredAiapbotImageSizes(body: unknown): string[] {
  const root = asRecord(body);
  if (!root) return [];
  const data = asRecord(root.data) ?? root;
  const profile = asRecord(data.integration_profile) ?? asRecord(root.integration_profile) ?? data;
  const parameters = asRecord(profile.parameters) ?? asRecord(data.parameters);
  const size = asRecord(parameters?.size);
  return [...new Set(stringList(size?.enum))];
}

function parseRatio(value: string): { w: number; h: number } | undefined {
  const match = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)$/);
  if (!match) return;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (!(w > 0 && h > 0)) return;
  return { w, h };
}

function parsePixels(value: string): { w: number; h: number } | undefined {
  const match = value.trim().toLowerCase().match(/^(\d+)\s*x\s*(\d+)$/);
  if (!match) return;
  return { w: Number(match[1]), h: Number(match[2]) };
}

const NAMED_RATIOS: ReadonlyArray<readonly [string, number, number]> = [
  ['9:16', 9, 16], ['16:9', 16, 9], ['1:1', 1, 1], ['4:3', 4, 3],
  ['3:4', 3, 4], ['3:2', 3, 2], ['2:3', 2, 3], ['21:9', 21, 9],
];

function nearestNamedRatio(w: number, h: number): string | undefined {
  const value = w / h;
  let best: { name: string; delta: number } | undefined;
  for (const [name, nw, nh] of NAMED_RATIOS) {
    const delta = Math.abs(value - nw / nh);
    if (!best || delta < best.delta) best = { name, delta };
  }
  return best && best.delta <= 0.03 ? best.name : undefined;
}

function sizeRatioKey(size: string): string | undefined {
  const ratio = parseRatio(size);
  if (ratio) return nearestNamedRatio(ratio.w, ratio.h);
  const pixels = parsePixels(size);
  if (pixels) return nearestNamedRatio(pixels.w, pixels.h);
  const suffix = size.trim().toLowerCase().match(/(?:^|-)(\d+(?:\.\d+)?\s*[:x]\s*\d+(?:\.\d+)?)$/);
  if (suffix) {
    const parsed = parseRatio(suffix[1]!);
    if (parsed) return nearestNamedRatio(parsed.w, parsed.h);
  }
  if (/^(?:0\.5k|1k|2k|4k)$/i.test(size.trim())) return '1:1';
  return;
}

function requestedRatioKey(aspectRatio: string | undefined): string | undefined {
  const raw = aspectRatio?.trim().toLowerCase();
  if (!raw || raw === 'auto') return;
  const parsed = parseRatio(raw);
  return parsed ? nearestNamedRatio(parsed.w, parsed.h) : undefined;
}

/** MiniMax H3 Image accepts WIDTHxHEIGHT. Live Aiapbot defaults match the 4K table. */
export function mapAiapbotH3ImagePixelSize(input: {
  modelId: string;
  aspectRatio?: string;
  resolution?: string;
}): string | undefined {
  if (!isAiapbotH3ImageModel(input.modelId)) return;
  const ratio = requestedRatioKey(input.aspectRatio);
  if (!ratio) return;
  const area = input.resolution?.trim().toLowerCase() === '2k' ? '2K' : '4K';
  return H3_PIXEL_SIZES[area][ratio];
}

/** Live Aiapbot image details omit size enums; these verified models honor WIDTHxHEIGHT. */
export function mapAiapbotUndeclaredImagePixelSize(input: {
  modelId: string;
  aspectRatio?: string;
  resolution?: string;
}): string | undefined {
  const h3 = mapAiapbotH3ImagePixelSize(input);
  if (h3) return h3;
  const ratio = requestedRatioKey(input.aspectRatio);
  if (!ratio) return;
  return mappedAiapbotImagePixelSizes(input.modelId)?.[ratio];
}

/** Map a node aspect/resolution onto a declared size enum. Unknown combinations stay omitted. */
export function mapAiapbotImageSize(input: {
  aspectRatio?: string;
  resolution?: string;
  sizes: readonly string[];
}): string | undefined {
  const wanted = requestedRatioKey(input.aspectRatio);
  if (!wanted || input.sizes.length === 0) return;
  const matches = input.sizes.filter((size) => sizeRatioKey(size) === wanted);
  if (matches.length === 0) return;
  const resolution = input.resolution?.trim().toLowerCase();
  if (resolution) {
    const ranked = matches.find((size) => size.toLowerCase().includes(resolution));
    if (ranked) return ranked;
  }
  return matches[0];
}

export function aiapbotAspectRatiosFromSizes(sizes: readonly string[]): string[] {
  const ratios = new Set<string>(['auto']);
  for (const size of sizes) {
    const key = sizeRatioKey(size);
    if (key) ratios.add(key);
  }
  return ['auto', ...NAMED_RATIOS.map(([name]) => name).filter((name) => ratios.has(name))];
}

export async function loadAiapbotImageSizes(opts: {
  baseUrl?: string;
  apiKey: string;
  modelId: string;
  request?: AiapbotFetch;
  signal?: AbortSignal;
}): Promise<string[]> {
  const baseUrl = (opts.baseUrl?.trim() || AIAPBOT_BASE_URL).replace(/\/+$/, '');
  const accountHash = createHash('sha256').update(opts.apiKey.trim()).digest('hex');
  const cacheKey = `${baseUrl}\n${accountHash}\n${opts.modelId}`;
  const cached = sizeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.sizes;
  const request = opts.request ?? fetch;
  try {
    const response = await request(`${baseUrl}/models/${encodeURIComponent(opts.modelId)}`, {
      method: 'GET',
      headers: aiapbotHeaders(opts.apiKey, true),
      signal: opts.signal,
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      return [];
    }
    const sizes = declaredAiapbotImageSizes(await readJson(response, opts.apiKey));
    if (sizes.length > 0) {
      if (sizeCache.size >= SIZE_CACHE_MAX_ENTRIES) {
        const oldest = sizeCache.keys().next().value;
        if (oldest !== undefined) sizeCache.delete(oldest);
      }
      sizeCache.set(cacheKey, { expiresAt: Date.now() + SIZE_CACHE_TTL_MS, sizes });
    }
    return sizes;
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return [];
  }
}

export function clearAiapbotImageSizeCache() {
  sizeCache.clear();
}

export async function resolveAiapbotImageSize(
  req: ImageGenerationRequest,
  apiKey: string,
  modelId: string,
  baseUrl: string,
  request: AiapbotFetch,
  signal: AbortSignal,
): Promise<string | undefined> {
  const aspect = req.aspectRatio?.trim();
  if (!aspect || aspect === 'auto') return;
  const sizes = await loadAiapbotImageSizes({
    baseUrl, apiKey, modelId, request, signal,
  });
  const mapped = mapAiapbotImageSize({ aspectRatio: aspect, resolution: req.resolution, sizes })
    ?? (sizes.length === 0 ? mapAiapbotUndeclaredImagePixelSize({
      modelId, aspectRatio: aspect, resolution: req.resolution,
    }) : undefined);
  if (!mapped) {
    throw new AiapbotImageAspectError(modelId, aspect);
  }
  return mapped;
}

export async function enrichAiapbotImageCapabilities(
  models: ModelDescriptor[],
  opts: { baseUrl: string; apiKey: string; request: AiapbotFetch; signal?: AbortSignal },
) {
  await Promise.all(models.map(async (model) => {
    if (model.modality !== 'image' || model.available === false) return;
    if (model.supportedModes?.length === 1 && model.supportedModes[0] === 'upscale') return;
    const sizes = await loadAiapbotImageSizes({ ...opts, modelId: model.id });
    const aspectRatios = sizes.length
      ? aiapbotAspectRatiosFromSizes(sizes)
      : aiapbotUndeclaredImageAspectRatios(model.id) ?? ['auto'];
    model.capabilities = { ...model.capabilities, aspectRatios };
  }));
}
