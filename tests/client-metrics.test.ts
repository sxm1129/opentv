import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { it } from 'node:test';
import { createOpenDesignTaskFailureError, OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { LinkError } from '../server/providers/link.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';

it('preserves mutually exclusive policy categories through redacted Link and media errors', () => {
  const input = { code: 'content_policy_violation', message: 'InputImageSensitiveContentDetected.PrivacyInformation' };
  const output = { code: 'OutputVideoSensitiveContentDetected.Other' };
  for (const [error, category] of [
    [new OpenDesignMediaError('image', 403, JSON.stringify({ error: input })), 'input_policy_rejected'],
    [new LinkError(403, { error: { code: 'input_policy', message: 'private' } }), 'input_policy_rejected'],
    [createOpenDesignTaskFailureError('video', 'failed', output), 'output_policy_rejected'],
    [new OpenDesignMediaError('video', 400, 'output_policy'), 'output_policy_rejected'],
    [{ code: 'InputTextSensitiveContentDetected' }, 'input_policy_rejected'],
    [{ code: 'output_policy', status: 403 }, 'output_policy_rejected'],
    [new Error('input_policy output_policy'), 'content_policy'],
    [new OpenDesignMediaError('image', 403, 'content_policy_violation'), 'content_policy'],
    [new Error('ContentFilter'), 'content_policy'],
    [new OpenDesignMediaError('image', 403, 'provider_input_policy'), 'input_policy_rejected'],
    [new OpenDesignMediaError('video', 403, 'OutputVideoSensitiveContentDetected.Test'), 'output_policy_rejected'],
    [{ status: 403 }, 'tier_limit_exceeded'],
  ] as const) assert.equal(classifyTrackingError(error), category);
});

it('scopes fresh AMR trace headers to account requests and keeps BYOK and redirects clean', async t => {
  const { createLinkCatalog } = await import('../server/providers/link.ts');
  const { fetchOpenDesignJson } = await import('../server/providers/opendesign.ts');
  const { generateCompatibleText } = await import('../server/providers/compatible.ts');
  const { downloadVideoContent } = await import('../server/providers/media-recovery.ts');
  const calls: Headers[] = [];
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    calls.push(new Headers(init.headers));
    if (String(input).endsWith('/content')) {
      assert.equal(init.redirect, 'manual');
      return Response.redirect('https://storage.invalid/download');
    }
    return Response.json({ data: [], choices: [{ message: { content: 'ok' } }] });
  });
  const link = 'https://amr-link.open-design.ai';
  const api = 'https://amr-api.open-design.ai';
  await createLinkCatalog()(link, 'mock');
  await fetchOpenDesignJson(api + '/api/v1/me', 'mock');
  for (const headers of calls) {
    assert.equal(headers.get('X-AMR-Client-Source'), 'opentv');
    assert.match(headers.get('traceparent')!, /^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-00$/);
  }
  assert.notEqual(calls[0].get('traceparent'), calls[1].get('traceparent'));
  await downloadVideoContent(api + '/content', { Authorization: 'Bearer mock' });
  assert.equal(calls[2].get('X-AMR-Client-Source'), 'opentv');
  assert.equal(calls[3].has('authorization'), false);
  await generateCompatibleText({ baseUrl: link + '/v1', model: 'mock', messages: [] });
  for (const base of [link + '.invalid', link + ':8443', 'https://other.invalid', 'http://127.0.0.1:8080']) {
    await createLinkCatalog()(base, 'mock');
  }
  for (const headers of calls.slice(3)) {
    assert.equal(headers.has('x-amr-client-source'), false);
    assert.equal(headers.has('traceparent'), false);
  }
});

it('inherits only the consented W3C sampling flag and never inbound IDs', async () => {
  const { amrHeaders, withTraceSampling } = await import('../server/providers/amr-request.ts');
  const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const send = () => amrHeaders('https://amr-link.open-design.ai/v1').traceparent;
  let allowed = true;
  await withTraceSampling(parent, () => allowed, async () => {
    await Promise.resolve();
    const trace = send();
    assert.match(trace, /-01$/);
    assert.doesNotMatch(trace, /4bf92f35|00f067aa/);
    allowed = false;
    assert.match(send(), /-00$/);
  });
  assert.match(withTraceSampling('bad', () => true, send), /-00$/);
  assert.match(send(), /-00$/);
});

it('uses the same moderation signals for UI, media and tracking', async () => {
  const { isContentSafetyError } = await import('../web/src/utils/errorDisplay.ts');
  for (const [signal, category] of [
    ['output_policy', 'output_policy_rejected'],
    ['InputImageSensitiveContentDetected.PrivacyInformation', 'input_policy_rejected'],
    ['input  policy', 'input_policy_rejected'],
    ['nsfw', 'content_policy'],
    ['safety_system', 'content_policy'],
    ['violates the safety policy', 'content_policy'],
    ['moderation', 'content_policy'],
    ['content-filter', 'content_policy'],
    ['sensitive content', 'content_policy'],
  ]) {
    assert.equal(isContentSafetyError(signal), true, signal);
    assert.equal(classifyTrackingError(signal), category, signal);
    const media = new OpenDesignMediaError('video', 403, signal);
    assert.equal(media.billing, undefined);
    assert.equal(classifyTrackingError(media), category);
  }
  assert.equal(isContentSafetyError('tier_limit_exceeded'), false);
});

it('preserves the full-body verdict when a mixed rejection is truncated for display', () => {
  const mixed = 'input_policy ' + 'x'.repeat(300) + ' output_policy';
  const error = new OpenDesignMediaError('image', 400, mixed);
  assert.equal(error.policyCategory, 'content_policy');
  assert.doesNotMatch(error.message, /output_policy/);
  assert.equal(classifyTrackingError(error), 'content_policy');
  assert.equal(classifyTrackingError({ policyCategory: 'private input_policy', code: 'output_policy' }), 'output_policy_rejected');
  for (const [status, category] of [[401, 'auth_expired'], [402, 'insufficient_balance'], [429, 'rate_limit']] as const) {
    assert.equal(classifyTrackingError(new LinkError(status, { error: { code: 'input_policy' } })), category);
  }
});

it('extracts Link policy signals before redacting nested, string and flat errors', () => {
  for (const [body, category] of [
    [{ error: { type: 'input_policy', message: 'private' } }, 'input_policy_rejected'],
    [{ error: 'input_policy', message: 'private' }, 'input_policy_rejected'],
    [{ code: 'output_policy', message: 'private' }, 'output_policy_rejected'],
    [{ error: 'invalid_request', message: 'private OutputVideoSensitiveContentDetected.Other' }, 'output_policy_rejected'],
    [{ error: { type: 'input_policy' }, code: 'output_policy' }, 'content_policy'],
  ] as const) {
    for (const status of [400, 403]) {
      const error = new LinkError(status, body);
      assert.equal(classifyTrackingError(error), category);
      assert.doesNotMatch(error.message + JSON.stringify(error), /private|SensitiveContentDetected/);
    }
  }
  assert.equal(classifyTrackingError(new LinkError(403, { error: { details: 'input_policy' } })), 'tier_limit_exceeded');
});

it('rejects non-HTTP gateway redirects before a second fetch', async t => {
  const { amrFetch } = await import('../server/providers/link.ts');
  const gateway = 'https://amr-api.open-design.ai/content';
  for (const destination of ['data:text/plain,example', 'file:///example', 'ftp://example.invalid/']) {
    const send = t.mock.method(globalThis, 'fetch', async (url: string) =>
      url === gateway ? Response.redirect(destination) : new Response('unexpected'));
    await assert.rejects(amrFetch(gateway, {}), /Unexpected gateway redirect protocol/);
    assert.equal(send.mock.callCount(), 1);
    send.mock.restore();
  }
});

it('identifies a rejected result without blaming the input in the safety notice', async () => {
  const { formatUserError } = await import('../web/src/utils/errorDisplay.ts');
  for (const code of ['output_policy', 'OutputVideoSensitiveContentDetected.Other']) {
    assert.match(formatUserError(code, 'en-US'), /generated content.*safety/i);
    assert.match(formatUserError(code, 'zh-CN'), /生成结果.*审核/);
    assert.match(formatUserError(code, 'ja-JP'), /生成されたコンテンツ/);
    assert.match(formatUserError(code, 'ko-KR'), /생성된 콘텐츠/);
  }
});
