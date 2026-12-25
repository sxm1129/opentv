import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import dns from 'node:dns/promises';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import {
  generateAiapbotImage,
  listAiapbotModels,
  type AiapbotFetch,
} from '../server/providers/aiapbot.ts';
import {
  aiapbotAspectRatiosFromSizes,
  clearAiapbotImageSizeCache,
  declaredAiapbotImageSizes,
  mapAiapbotH3ImagePixelSize,
  mapAiapbotImageSize,
  mapAiapbotUndeclaredImagePixelSize,
} from '../server/providers/aiapbot-image-size.ts';
import {
  reconcileAiapbotBoundImageAspect,
  reconcileAiapbotCanvasImageAspects,
} from '../server/providers/aiapbot-canvas-aspect.ts';
import { AiapbotImageAspectError } from '../server/providers/errors.ts';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

const KEY = 'test-aiapbot-key';
const completedImage = { status: 'succeeded', data: [{ b64_json: VALID_PNG_BUFFER.toString('base64') }] };

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): AiapbotFetch & { calls: Array<{ url: string; method: string; body?: unknown }> } {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const request: AiapbotFetch = async (input, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ url: String(input), method: init?.method ?? 'GET', body });
    return handler(String(input), init);
  };
  return Object.assign(request, { calls });
}

test('declared image sizes come from the model detail enum only', () => {
  assert.deepEqual(declaredAiapbotImageSizes({
    data: { integration_profile: { parameters: { size: { enum: ['1:1', '9:16', '16:9'] } } } },
  }), ['1:1', '9:16', '16:9']);
  assert.deepEqual(declaredAiapbotImageSizes({ data: { id: 'lf/x' } }), []);
});

test('image size mapping uses declared enums and omits unknown ratios', () => {
  assert.equal(mapAiapbotImageSize({ aspectRatio: '9:16', sizes: ['1:1', '9:16', '2K-9:16'] }), '9:16');
  assert.equal(mapAiapbotImageSize({ aspectRatio: '9:16', resolution: '2k', sizes: ['9:16', '2K-9:16'] }), '2K-9:16');
  assert.equal(mapAiapbotImageSize({ aspectRatio: '9:16', sizes: ['1024x1024', '1024x1792'] }), '1024x1792');
  assert.equal(mapAiapbotImageSize({ aspectRatio: '1:1', sizes: ['2K', '2K-9:16'] }), '2K');
  assert.equal(mapAiapbotImageSize({ aspectRatio: '9:16', sizes: ['1024x1024', '1536x1536'] }), undefined);
  assert.equal(mapAiapbotImageSize({ aspectRatio: 'auto', sizes: ['9:16'] }), undefined);
  assert.deepEqual(aiapbotAspectRatiosFromSizes(['1024x1024', '1024x1792']), ['auto', '9:16', '1:1']);
});

test('image generation sends a declared 9:16 size and keeps recovery keys stable', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models/${encodeURIComponent('lf/fixture-image')}`) {
      return Response.json({ data: { integration_profile: { parameters: { size: { enum: ['1:1', '9:16'] } } } } });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) return Response.json(completedImage);
    throw new Error(`unexpected ${url}`);
  });
  const result = await generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', aspectRatio: '9:16',
  }, { request, manifest: [{
    id: 'lf/fixture-image', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] });
  assert.equal(result.outputs.length, 1);
  const submit = request.calls.find((call) => call.url.endsWith('/images/generations'));
  assert.equal((submit?.body as { size?: string } | undefined)?.size, '9:16');
});

test('image generation rejects an unsupported declared aspect before submit', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url.includes('/models/')) return Response.json({ data: { integration_profile: { parameters: { size: { enum: ['1024x1024'] } } } } });
    if (url.endsWith('/images/generations')) return Response.json(completedImage);
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(() => generateAiapbotImage({
    model: 'lf/fixture-image', apiKey: KEY, prompt: 'draw', aspectRatio: '9:16',
  }, { request, manifest: [{
    id: 'lf/fixture-image', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] }), (error: unknown) => error instanceof AiapbotImageAspectError
    && error.code === 'aiapbot_aspect_unsupported'
    && error.modelId === 'lf/fixture-image'
    && error.aspectRatio === '9:16');
  assert.equal(request.calls.some((call) => call.url.endsWith('/images/generations')), false);
});

test('H3 image models map node ratios to WIDTHxHEIGHT when the catalog declares no sizes', async () => {
  assert.equal(mapAiapbotH3ImagePixelSize({
    modelId: 'lf/minimax-h3-image-pro', aspectRatio: '9:16',
  }), '3072x5472');
  assert.equal(mapAiapbotH3ImagePixelSize({
    modelId: 'lf/minimax-h3-image-pro', aspectRatio: '9:16', resolution: '2K',
  }), '1536x2720');
  assert.equal(mapAiapbotH3ImagePixelSize({
    modelId: 'lf/fixture-image', aspectRatio: '9:16',
  }), undefined);

  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url.includes('/models/')) return Response.json({ data: { id: 'lf/minimax-h3-image-pro', capabilities: {} } });
    if (url.endsWith('/images/generations')) return Response.json(completedImage);
    throw new Error(`unexpected ${url}`);
  });
  await generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'draw', aspectRatio: '9:16',
  }, { request, manifest: [{
    id: 'lf/minimax-h3-image-pro', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] });
  const submit = request.calls.find((call) => call.url.endsWith('/images/generations'));
  assert.equal((submit?.body as { size?: string } | undefined)?.size, '3072x5472');
});

test('Seedream, GPT Image, and Gemini map node ratios to live WIDTHxHEIGHT sizes', async () => {
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/doubao-seedream-5.0-pro', aspectRatio: '9:16',
  }), '1440x2560');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/doubao-seedream-5.0-flash', aspectRatio: '1:1',
  }), '2048x2048');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gpt-image-2.6-flare', aspectRatio: '16:9',
  }), '1536x864');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gemini-nano-banana-3', aspectRatio: '9:16',
  }), '756x1344');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gpt-image-2', aspectRatio: '9:16',
  }), undefined);
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/doubao-seedream-5.5', aspectRatio: '9:16',
  }), '1440x2560');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gpt-image-2.5-flare', aspectRatio: '9:16',
  }), '1008x1792');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gemini-3.1-flash-image', aspectRatio: '16:9',
  }), '1376x768');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'lf/gemini-3.1-flash-image-preview', aspectRatio: '9:16',
  }), undefined);
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'LF/minimax-h3-image-pro', aspectRatio: '9:16',
  }), '3072x5472');
  assert.equal(mapAiapbotUndeclaredImagePixelSize({
    modelId: 'LF/doubao-seedream-5.0-pro', aspectRatio: '16:9',
  }), '2560x1440');

  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url.includes('/models/')) return Response.json({ data: { id: 'lf/doubao-seedream-5.0-pro', capabilities: {} } });
    if (url.endsWith('/images/generations')) return Response.json(completedImage);
    throw new Error(`unexpected ${url}`);
  });
  await generateAiapbotImage({
    model: 'lf/doubao-seedream-5.0-pro', apiKey: KEY, prompt: 'draw', aspectRatio: '9:16',
  }, { request, manifest: [{
    id: 'lf/doubao-seedream-5.0-pro', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] });
  const submit = request.calls.find((call) => call.url.endsWith('/images/generations'));
  assert.equal((submit?.body as { size?: string } | undefined)?.size, '1440x2560');
});

test('unmapped image models reject a non-auto aspect when the catalog declares none', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url.includes('/models/')) return Response.json({ data: { id: 'lf/gpt-image-2', capabilities: {} } });
    if (url.endsWith('/images/generations')) return Response.json(completedImage);
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(() => generateAiapbotImage({
    model: 'lf/gpt-image-2', apiKey: KEY, prompt: 'draw', aspectRatio: '9:16',
  }, { request, manifest: [{
    id: 'lf/gpt-image-2', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] }), (error: unknown) => error instanceof AiapbotImageAspectError
    && error.code === 'aiapbot_aspect_unsupported'
    && error.modelId === 'lf/gpt-image-2'
    && error.aspectRatio === '9:16');
  assert.equal(request.calls.some((call) => call.url.endsWith('/images/generations')), false);
});

test('auto-only Aiapbot image models persist auto for omitted and default 16:9 aspects', () => {
  assert.equal(reconcileAiapbotBoundImageAspect('lf/gpt-image-2', undefined), 'auto');
  assert.equal(reconcileAiapbotBoundImageAspect('lf/gpt-image-2', '16:9'), 'auto');
  assert.equal(reconcileAiapbotBoundImageAspect('lf/gpt-image-2', '9:16'), undefined);
  assert.equal(reconcileAiapbotBoundImageAspect('lf/minimax-h3-image-pro', '16:9'), undefined);
  assert.equal(reconcileAiapbotBoundImageAspect('lf/doubao-seedream-5.0-pro', '16:9'), undefined);
  assert.equal(reconcileAiapbotBoundImageAspect('lf/gemini-3.1-flash-image', undefined), undefined);
  assert.equal(reconcileAiapbotBoundImageAspect('LF/minimax-h3-image-pro', '16:9'), undefined);
  assert.equal(reconcileAiapbotBoundImageAspect('LF/gpt-image-2', '16:9'), 'auto');
  const nodes = reconcileAiapbotCanvasImageAspects([
    { type: 'image', data: { model: 'lf/gpt-image-2', providerId: 'aiapbot', aspectRatio: '16:9' } },
    { type: 'image', data: { model: 'lf/gpt-image-2', providerId: 'aiapbot', aspectRatio: '9:16' } },
    { type: 'image', data: { model: 'lf/minimax-h3-image-pro', providerId: 'aiapbot', aspectRatio: '16:9' } },
  ]);
  assert.equal(nodes[0]?.data.aspectRatio, 'auto');
  assert.equal(nodes[1]?.data.aspectRatio, '9:16');
  assert.equal(nodes[2]?.data.aspectRatio, '16:9');
});

test('catalog image models expose declared aspect ratios', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: 'lf/fixture-image', output_modality: 'image', input_modality: 'text' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/models/${encodeURIComponent('lf/fixture-image')}`) {
      return Response.json({ data: { integration_profile: { parameters: { size: { enum: ['1:1', '9:16'] } } } } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request });
  const image = listed.models.find((model) => model.id === 'lf/fixture-image');
  assert.deepEqual(image?.capabilities?.aspectRatios, ['auto', '9:16', '1:1']);
});

test('H3 image models expose pixel-mapped aspect ratios when the catalog declares none', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: 'lf/minimax-h3-image-pro', output_modality: 'image', input_modality: 'text' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/models/${encodeURIComponent('lf/minimax-h3-image-pro')}`) {
      return Response.json({ data: { id: 'lf/minimax-h3-image-pro', capabilities: {} } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request });
  const image = listed.models.find((model) => model.id === 'lf/minimax-h3-image-pro');
  assert.deepEqual(image?.capabilities?.aspectRatios, ['auto', '9:16', '16:9', '1:1', '3:4', '4:3']);
});

test('Seedream image models expose live pixel-mapped aspect ratios when the catalog declares none', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: 'lf/doubao-seedream-5.0-pro', output_modality: 'image', input_modality: 'text' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/models/${encodeURIComponent('lf/doubao-seedream-5.0-pro')}`) {
      return Response.json({ data: { id: 'lf/doubao-seedream-5.0-pro', capabilities: {} } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request });
  const image = listed.models.find((model) => model.id === 'lf/doubao-seedream-5.0-pro');
  assert.deepEqual(image?.capabilities?.aspectRatios, ['auto', '9:16', '16:9', '1:1']);
});

test('Seedream 5.5 exposes only live-verified aspect ratios when the catalog declares none', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: 'lf/doubao-seedream-5.5', output_modality: 'image', input_modality: 'text' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/models/${encodeURIComponent('lf/doubao-seedream-5.5')}`) {
      return Response.json({ data: { id: 'lf/doubao-seedream-5.5', capabilities: {} } });
    }
    throw new Error(`unexpected ${url}`);
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request });
  const image = listed.models.find((model) => model.id === 'lf/doubao-seedream-5.5');
  assert.deepEqual(image?.capabilities?.aspectRatios, ['auto', '9:16', '16:9']);
});

test('unmapped Aiapbot image models expose only auto when the catalog declares no sizes', async () => {
  clearAiapbotImageSizeCache();
  const request = mockFetch(async (url) => {
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/gpt-image-2', output_modality: 'image', input_modality: 'text' },
        { id: 'lf/gemini-3.1-flash-image-preview', output_modality: 'image', input_modality: 'text' },
      ] });
    }
    if (url.includes('/models/')) return Response.json({ data: { capabilities: {} } });
    throw new Error(`unexpected ${url}`);
  });
  const listed = await listAiapbotModels({ apiKey: KEY, request });
  assert.deepEqual(listed.models.find((model) => model.id === 'lf/gpt-image-2')?.capabilities?.aspectRatios, ['auto']);
  assert.deepEqual(listed.models.find((model) => model.id === 'lf/gemini-3.1-flash-image-preview')?.capabilities?.aspectRatios, ['auto']);
});

test('image results fall back to the URL when b64_json is metadata rather than image bytes', async () => {
  const request = mockFetch(async (url) => {
    if (url.endsWith('/images/generations')) {
      return Response.json({ data: [{
        b64_json: '{"background":"opaque","format":"png"}',
        url: 'https://cdn.example/png',
      }] });
    }
    if (url === 'https://cdn.example/png') return new Response(new Uint8Array(VALID_PNG_BUFFER));
    throw new Error(`unexpected ${url}`);
  });
  const result = await generateAiapbotImage({
    model: 'lf/doubao-seedream-5.5', apiKey: KEY, prompt: 'draw',
  }, { request, manifest: [{
    id: 'lf/doubao-seedream-5.5', modality: 'image', displayName: 'fixture', supportedModes: ['text-to-image'],
    pollBudgetMs: 1_000, aliases: [],
  }] });
  assert.equal(result.outputs[0]?.mimeType, 'image/png');
  assert.deepEqual(result.outputs[0]?.buffer, VALID_PNG_BUFFER);
});

test('live catalog image models keep polling past the old 120s budget', async () => {
  let polls = 0;
  let now = 0;
  const request = mockFetch(async (url) => {
    if (url.includes('/models/')) return Response.json({ data: { id: 'lf/gpt-image-2.5-flare', capabilities: {} } });
    if (url.endsWith('/images/generations')) return Response.json({ id: 'img-slow', status: 'processing' });
    if (url.endsWith('/images/jobs/img-slow')) {
      polls += 1;
      if (now < 125_000) return Response.json({ id: 'img-slow', status: 'processing' });
      return Response.json({ status: 'succeeded', data: [{ b64_json: VALID_PNG_BUFFER.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  });
  const result = await generateAiapbotImage({
    model: 'lf/gpt-image-2.5-flare', apiKey: KEY, prompt: 'draw',
  }, { request, clock: { now: () => now, wait: async (ms) => { now += ms; } } });
  assert.equal(result.outputs.length, 1);
  assert.ok(polls > 0);
  assert.ok(now >= 125_000);
});
