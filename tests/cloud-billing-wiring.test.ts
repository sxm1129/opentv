import assert from 'node:assert/strict';
import test from 'node:test';
import type { CloudProviderHooks } from '../server/cloud-contracts.ts';
import { withCloudBilling } from '../server/providers/cloud-billing.ts';
import { ProviderRequestError, VideoPendingError } from '../server/providers/errors.ts';
import { SafeDownloadError } from '../server/providers/safe-download.ts';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import { generateAiapbotText } from '../server/providers/aiapbot.ts';
import { generateAiapbotSpeech } from '../server/providers/aiapbot-audio.ts';
import { computeTextActualMicroFromUsage, resolveCloudBillingResolution } from '../cloud/gateway-helpers.ts';

test('withCloudBilling reserves, settles with usage metadata, releases on 4xx/preflight, and marks pending/unknown on ambiguous errors', async () => {
  const events: string[] = [];
  const hooks: CloudProviderHooks = {
    billingHook: {
      reserve: async (input) => {
        events.push(`reserve:${input.modality}:${input.modelId}`);
        return { opId: input.opId, upstreamIdempotencyKey: 'idem-key-123', estimateMicro: '500000' };
      },
      settle: async (input) => {
        events.push(`settle:${input.opId}:${input.taskId ?? ''}`);
      },
      release: async (input) => {
        events.push(`release:${input.opId}:${input.reason}`);
      },
      markPendingOrUnknown: async (input) => {
        events.push(`mark:${input.state}:${input.taskId ?? ''}`);
      },
    },
  };

  // 1. Success path forwards upstreamIdempotencyKey and settles
  const ok = await withCloudBilling(
    hooks,
    { modality: 'image', modelId: 'lf/minimax-h3-image-pro', providerId: 'aiapbot' },
    async ({ upstreamIdempotencyKey, markDispatched }) => {
      assert.equal(upstreamIdempotencyKey, 'idem-key-123');
      markDispatched();
      return { taskId: 't-ok' };
    },
    (r) => ({ taskId: r.taskId }),
  );
  assert.deepEqual(ok, { taskId: 't-ok' });

  // 2. Preflight failure before dispatch releases
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'text', modelId: 'lf/deepseek-v4-flash', providerId: 'aiapbot' }, async () => {
      throw new Error('local validation failed');
    }),
  );

  // 3. Definitive HTTP 400 after dispatch releases
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'text', modelId: 'lf/deepseek-v4-flash', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      markDispatched();
      throw new ProviderRequestError({ status: 400, message: 'bad params', providerId: 'aiapbot', providerKind: 'aiapbot' });
    }),
  );

  // 4. VideoPendingError marks pending
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'video', modelId: 'lf/minimax-h3', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      markDispatched();
      throw new VideoPendingError('vid-99', true);
    }),
  );

  // 5. HTTP 502 / timeout after dispatch marks unknown (never auto-releases or retries)
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'audio', modelId: 'lf/cosyvoice-v3.5-flash', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      markDispatched();
      throw new ProviderRequestError({ status: 502, message: 'bad gateway', providerId: 'aiapbot', providerKind: 'aiapbot' });
    }),
  );

  // 6. Post-acceptance 403/404 with taskId MUST mark pending (never auto-refund!)
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'video', modelId: 'lf/minimax-h3', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      markDispatched();
      throw new ProviderRequestError({ status: 403, message: 'CDN expired', providerId: 'aiapbot', providerKind: 'aiapbot', taskId: 'vid-cdn-403' });
    }),
  );

  // 7. SafeDownloadError (413) after dispatch MUST mark unknown (never auto-refund!)
  await assert.rejects(() =>
    withCloudBilling(hooks, { modality: 'image', modelId: 'lf/minimax-h3-image-pro', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      markDispatched();
      throw new SafeDownloadError(413, 'MEDIA_TOO_LARGE', 'too large');
    }),
  );

  // 8. Replaying an existing charge operation (created: false) MUST refuse re-dispatching fn()
  let replayCalled = false;
  await assert.rejects(
    () => withCloudBilling(
      { billingHook: { reserve: async (i) => ({ opId: i.opId, estimateMicro: '1', created: false, state: 'released' }) } },
      { modality: 'text', modelId: 'lf/deepseek-v4-flash', providerId: 'aiapbot', opId: 'replayed-op' },
      async () => { replayCalled = true; return 'bad'; },
    ),
    /already exists in state released/i,
  );
  assert.equal(replayCalled, false);

  assert.equal(events.some((e) => e.startsWith('settle:') && e.endsWith(':t-ok')), true);
  assert.equal(events.some((e) => e.endsWith(':preflight_failed')), true);
  assert.equal(events.some((e) => e.endsWith(':http_400')), true);
  assert.equal(events.includes('mark:pending:vid-99'), true);
  assert.equal(events.includes('mark:pending:vid-cdn-403'), true);
  assert.equal(events.filter((e) => e === 'mark:unknown:').length, 2);
});

test('Aiapbot text and speech forward Idempotency-Key header and default cloud billing resolutions match decisions', async () => {
  const seenHeaders: Array<string | null> = [];
  await generateAiapbotText(
    {
      baseUrl: AIAPBOT_BASE_URL,
      apiKey: 'sk-test',
      model: 'lf/deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hi' }],
      idempotencyKey: 'otv:txt-1',
    },
    {
      request: async (_url, init) => {
        seenHeaders.push(new Headers(init?.headers).get('idempotency-key'));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
    },
  );
  await generateAiapbotSpeech(
    {
      baseUrl: AIAPBOT_BASE_URL,
      apiKey: 'sk-test',
      model: 'lf/cosyvoice-v3.5-flash',
      prompt: 'hello',
      idempotencyKey: 'otv:aud-1',
    },
    {
      request: async (_url, init) => {
        seenHeaders.push(new Headers(init?.headers).get('idempotency-key'));
        return new Response(Buffer.from('ID3fake-mp3-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      },
    },
  );
  assert.deepEqual(seenHeaders, ['otv:txt-1', 'otv:aud-1']);
  assert.equal(resolveCloudBillingResolution('lf/minimax-h3-image-pro', undefined), '2K');
  assert.equal(resolveCloudBillingResolution('lf/minimax-h3-image-pro', '1K'), '2K');
  assert.equal(resolveCloudBillingResolution('lf/minimax-h3-image-pro', '4K'), '4K');
  assert.equal(resolveCloudBillingResolution('lf/volcengine-enhance-video-standard', undefined), '1080P');
  // 100 * 0.004/1000 + 50 * 0.012/1000 = 0.0004 + 0.0006 = 0.001 CNY = 1000 micro
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: 100, completionTokens: 50 } }), 1000n);
});
