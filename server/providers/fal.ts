import { hash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelDescriptor, ModelModality } from '../../shared/types.ts';
import { toAtlasMediaInput } from './atlascloud.ts';
import { providerHttpError, redactProviderDetail } from './errors.ts';
import { DEFAULT_FAL_CATALOG_URL, DEFAULT_FAL_QUEUE_URL, falCatalogUrl } from './byok-defaults.ts';

export { DEFAULT_FAL_CATALOG_URL, DEFAULT_FAL_QUEUE_URL, falCatalogUrl };

const CATALOG_TTL_MS = 15 * 60_000;
let cachedFalModels: { key: string; fetchedAt: number; models: ModelDescriptor[] } | null = null;

function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function falHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
}

function classifyFalCategory(category: string, id: string): ModelModality | null {
  const text = `${category} ${id}`.toLowerCase().replace(/_/g, '-');
  if (/to-text|transcri|speech-recognition|embedding|segmentation/.test(text)) return null;
  if (/text-to-speech|text-to-audio|text-to-music|sound-effect|sfx|kokoro|elevenlabs/.test(text)) return 'audio';
  if (/text-to-video|image-to-video|reference-to-video|video/.test(text)) return 'video';
  if (/text-to-image|image-to-image|flux|kontext/.test(text)) return 'image';
  return null;
}

export async function listFalModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  const catalogUrl = falCatalogUrl(options.baseUrl);
  const key = hash('sha256', JSON.stringify([catalogUrl, options.apiKey]));
  const cached = !options.preview && !options.forceRefresh && cachedFalModels?.key === key ? cachedFalModels : null;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.models;

  const models: ModelDescriptor[] = [];
  let cursor = '';
  try {
    for (let page = 0; page < 2; page++) {
      const params = new URLSearchParams({ limit: '100', status: 'active' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(`${catalogUrl}?${params}`, {
        headers: {
          'User-Agent': 'OpenTV/1.0',
          Accept: 'application/json',
          ...(options.apiKey ? { Authorization: `Key ${options.apiKey}` } : {}),
        },
        signal: withTimeoutSignal(options.signal, 12_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined); // fail-open: release unread catalog error body
        return [];
      }
      const body = (await res.json()) as { models?: any[]; next_cursor?: string };
      const rows = Array.isArray(body.models) ? body.models : [];
      for (const row of rows) {
        const id = typeof row?.endpoint_id === 'string' ? row.endpoint_id : typeof row?.id === 'string' ? row.id : '';
        if (!id) continue;
        const meta = row?.metadata ?? row;
        const catStr = [meta?.category, ...(Array.isArray(row?.categories) ? row.categories : []), ...(Array.isArray(row?.tags) ? row.tags : [])]
          .filter(Boolean)
          .join(' ');
        const modality = classifyFalCategory(catStr, id);
        if (!modality) continue;
        const label = String(meta?.display_name ?? row?.displayName ?? row?.name ?? id);
        models.push({
          id: `fal:${id}`,
          name: label,
          displayName: label,
          providerId: 'fal',
          providerKind: 'fal',
          modality,
          categories: [String(meta?.category || modality).toUpperCase()],
          description: typeof meta?.description === 'string' ? meta.description.slice(0, 300) : undefined,
          costTier: 'standard',
          priceLabel: 'Fal BYOK',
        });
      }
      if (!body.next_cursor) break;
      cursor = String(body.next_cursor);
    }
    if (!options.preview) cachedFalModels = { key, fetchedAt: Date.now(), models };
    return models;
  } catch (error) {
    options.onCatalogError?.(error);
    return cached?.models ?? [];
  }
}

function extractFalOutputs(result: any, modality: ModelModality): string[] {
  const raw =
    result?.outputs ??
    (modality === 'image'
      ? result?.images ?? result?.image
      : modality === 'video'
        ? result?.video ?? result?.videos
        : result?.audio ?? result?.audio_file ?? result?.audios);
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .flatMap((item) =>
      typeof item === 'string'
        ? [item]
        : item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string'
          ? [(item as { url: string }).url]
          : [],
    )
    .slice(0, 8);
}

export async function generateFalMedia(opts: {
  apiKey: string;
  model: string;
  modality: Exclude<ModelModality, 'text'>;
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ urls: string[]; requestId: string }> {
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).replace(/\/$/, '');
  const modelId = opts.model.startsWith('fal:') ? opts.model.slice(4) : opts.model;
  const headers = falHeaders(opts.apiKey, { 'Content-Type': 'application/json' });

  const isElevenLabsSfx = /(?:^|\/)elevenlabs\/sound-effects(?:\/|$)/i.test(modelId);
  const isKokoro = /(?:^|\/)kokoro(?:[-_./]|$)/i.test(modelId);
  const useTextField = opts.modality === 'audio' && (isElevenLabsSfx || (modelId.includes('tts') && !isKokoro));

  const payload: Record<string, unknown> = {
    ...(opts.extraParams ?? {}),
    [useTextField ? 'text' : 'prompt']: opts.prompt,
  };
  if (opts.image) {
    payload.image_url = await toAtlasMediaInput(opts.image);
  }

  const submitRes = await fetch(`${queueBase}/${modelId}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: withTimeoutSignal(opts.signal, 90_000),
  });
  if (!submitRes.ok) {
    const safe = redactProviderDetail(await submitRes.text().catch(() => ''), opts.apiKey); // fail-open: unreadable error body falls back to empty detail before throwing HTTP error
    throw providerHttpError({ status: submitRes.status, message: `fal submit HTTP ${submitRes.status}: ${safe.slice(0, 300)}`, providerId: 'fal', providerKind: 'fal', safeDetail: safe });
  }
  const submitted = (await submitRes.json()) as {
    request_id?: string;
    status_url?: string;
    response_url?: string;
  };
  if (!submitted.status_url || !submitted.response_url) {
    throw new Error('fal did not return queue status/response URLs');
  }
  const statusUrl = new URL(submitted.status_url);
  const responseUrl = new URL(submitted.response_url);
  const expectedOrigin = new URL(queueBase).origin;
  if (statusUrl.origin !== expectedOrigin || responseUrl.origin !== expectedOrigin) {
    throw new Error('fal returned untrusted queue URL');
  }

  const deadline = Date.now() + (opts.timeoutMs ?? (opts.modality === 'video' ? 300_000 : 180_000));
  while (Date.now() < deadline) {
    opts.signal?.throwIfAborted();
    await delay(2_500, undefined, { signal: opts.signal });
    const statusRes = await fetch(statusUrl.href, {
      headers: falHeaders(opts.apiKey),
      signal: withTimeoutSignal(opts.signal, 30_000),
    });
    if (!statusRes.ok) {
      if (statusRes.status >= 500 || statusRes.status === 429) {
        await statusRes.body?.cancel().catch(() => undefined); // fail-open: discard transient poll error body before retry
        continue;
      }
      await statusRes.body?.cancel().catch(() => undefined); // fail-open: release unread poll error body
      throw providerHttpError({
        status: statusRes.status, message: `fal status poll HTTP ${statusRes.status}`, providerId: 'fal', providerKind: 'fal',
        taskId: submitted.request_id, code: statusRes.status === 402 ? 'provider_billing_open' : undefined,
      });
    }
    const statusJson = (await statusRes.json()) as { status?: string; error?: unknown };
    if (statusJson.status === 'COMPLETED') {
      if (statusJson.error) {
        throw new Error(`fal generation failed: ${JSON.stringify(statusJson.error)}`);
      }
      const res = await fetch(responseUrl.href, {
        headers: falHeaders(opts.apiKey),
        signal: withTimeoutSignal(opts.signal, 30_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined); // fail-open: release unread result error body
        throw providerHttpError({
          status: res.status, message: `fal result fetch HTTP ${res.status}`, providerId: 'fal', providerKind: 'fal',
          taskId: submitted.request_id, code: res.status === 402 ? 'provider_billing_open' : undefined,
        });
      }
      const resultJson = await res.json();
      const urls = extractFalOutputs(resultJson, opts.modality);
      if (!urls.length) throw new Error('fal completed without media output');
      return { urls, requestId: submitted.request_id || 'fal' };
    }
    if (!['IN_QUEUE', 'IN_PROGRESS'].includes(String(statusJson.status))) {
      throw new Error(`fal returned unexpected status: ${statusJson.status}`);
    }
  }
  throw new Error(`fal ${opts.modality} generation timed out`);
}
