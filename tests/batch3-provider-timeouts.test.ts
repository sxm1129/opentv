import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateFalMedia, listFalModels } from '../server/providers/fal.ts';
import {
  fetchOpenDesignJson,
  generateOpenDesignAudio,
  generateOpenDesignVideo,
  VideoSubmissionUnknownError,
} from '../server/providers/opendesign.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';

function trackedErrorResponse(status: number): { response: Response; wasCancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`transient ${status}`));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { status, headers: { 'content-type': 'text/plain' } }),
    wasCancelled: () => cancelled,
  };
}

function recordAbortSignals(t: { mock: typeof import('node:test').mock }) {
  const realAny = AbortSignal.any.bind(AbortSignal);
  const timeouts: Array<{ ms: number; controller: AbortController; signal: AbortSignal }> = [];
  const combined: Array<{ inputs: AbortSignal[]; signal: AbortSignal }> = [];

  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    const signal = controller.signal;
    timeouts.push({ ms, controller, signal });
    return signal;
  });
  t.mock.method(AbortSignal, 'any', (signals: Iterable<AbortSignal>) => {
    const inputs = [...signals];
    const signal = realAny(inputs);
    combined.push({ inputs, signal });
    return signal;
  });

  return { timeouts, combined };
}

test('listFalModels combines caller signal with 12s timeout for both abort directions', async (t) => {
  const recorded = recordAbortSignals(t);
  const fetchSignals: AbortSignal[] = [];

  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    const sig = init?.signal;
    assert.ok(sig instanceof AbortSignal, 'expected AbortSignal on catalog fetch');
    fetchSignals.push(sig);
    return new Promise<Response>((_resolve, reject) => {
      if (sig.aborted) return reject(sig.reason);
      sig.addEventListener('abort', () => reject(sig.reason), { once: true });
    });
  });

  // 1) Timeout fires while caller signal remains open.
  const callerA = new AbortController();
  const timeoutReason = new DOMException('simulated catalog timeout', 'TimeoutError');
  const pendingA = listFalModels({
    apiKey: 'fal-test-key',
    baseUrl: 'https://fal.example.invalid',
    forceRefresh: true,
    preview: true,
    signal: callerA.signal,
  });
  assert.equal(recorded.timeouts.length, 1);
  assert.equal(recorded.timeouts[0].ms, 12_000);
  assert.notEqual(fetchSignals[0], callerA.signal);
  recorded.timeouts[0].controller.abort(timeoutReason);
  const resultA = await pendingA;
  assert.deepEqual(resultA, []);
  assert.equal(callerA.signal.aborted, false);
  assert.equal(fetchSignals[0].aborted, true);
  assert.equal(fetchSignals[0].reason, timeoutReason);

  // 2) Caller aborts while timeout signal remains open.
  const callerB = new AbortController();
  const callerReason = new Error('caller cancelled catalog');
  const pendingB = listFalModels({
    apiKey: 'fal-test-key',
    baseUrl: 'https://fal.example.invalid',
    forceRefresh: true,
    preview: true,
    signal: callerB.signal,
  });
  assert.equal(recorded.timeouts.length, 2);
  assert.equal(recorded.timeouts[1].ms, 12_000);
  callerB.abort(callerReason);
  const resultB = await pendingB;
  assert.deepEqual(resultB, []);
  assert.equal(recorded.timeouts[1].signal.aborted, false);
  assert.equal(fetchSignals[1].aborted, true);
  assert.equal(fetchSignals[1].reason, callerReason);
});

test('generateFalMedia combines caller signal with submit/poll/result timeouts and cancels 429/503 poll bodies', async (t) => {
  const recorded = recordAbortSignals(t);
  const caller = new AbortController();
  const poll429 = trackedErrorResponse(429);
  const poll503 = trackedErrorResponse(503);
  const fetchCalls: Array<{ url: string; signal: AbortSignal }> = [];
  let pollAttempt = 0;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.ok(init?.signal instanceof AbortSignal, `expected AbortSignal for ${url}`);
    fetchCalls.push({ url, signal: init.signal });
    if (url.endsWith('/s')) {
      pollAttempt += 1;
      if (pollAttempt === 1) return poll429.response;
      if (pollAttempt === 2) return poll503.response;
      return Response.json({ status: 'COMPLETED' });
    }
    if (url.endsWith('/r')) {
      return Response.json({ images: [{ url: 'https://cdn.example.invalid/out.png' }] });
    }
    return Response.json({
      request_id: 'fal-req-timeout-test',
      status_url: 'https://fal.example.invalid/s',
      response_url: 'https://fal.example.invalid/r',
    });
  });

  const out = await generateFalMedia({
    apiKey: 'fal-test-key',
    model: 'fal:flux',
    modality: 'image',
    prompt: 'studio shot',
    baseUrl: 'https://fal.example.invalid',
    signal: caller.signal,
  });

  assert.deepEqual(out, {
    urls: ['https://cdn.example.invalid/out.png'],
    requestId: 'fal-req-timeout-test',
  });
  assert.equal(poll429.wasCancelled(), true, '429 poll body must be cancelled before retry');
  assert.equal(poll503.wasCancelled(), true, '503 poll body must be cancelled before retry');
  assert.deepEqual(
    recorded.timeouts.map((entry) => entry.ms),
    [90_000, 30_000, 30_000, 30_000, 30_000],
  );
  assert.equal(fetchCalls.length, 5);
  for (let i = 0; i < fetchCalls.length; i += 1) {
    assert.notEqual(fetchCalls[i].signal, caller.signal);
    assert.deepEqual(recorded.combined[i].inputs, [caller.signal, recorded.timeouts[i].signal]);
  }
});

test('generateFalMedia submit aborts on caller abort and on 90s timeout independently', async (t) => {
  const recorded = recordAbortSignals(t);
  let lastSignal: AbortSignal | undefined;

  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    lastSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      if (lastSignal?.aborted) return reject(lastSignal.reason);
      lastSignal?.addEventListener('abort', () => reject(lastSignal?.reason), { once: true });
    });
  });

  const callerA = new AbortController();
  const timeoutReason = new DOMException('submit timed out', 'TimeoutError');
  const pendingA = generateFalMedia({
    apiKey: 'fal-test-key',
    model: 'fal:flux',
    modality: 'image',
    prompt: 'timeout test',
    baseUrl: 'https://fal.example.invalid',
    signal: callerA.signal,
  });
  assert.equal(recorded.timeouts[0].ms, 90_000);
  recorded.timeouts[0].controller.abort(timeoutReason);
  await assert.rejects(() => pendingA, (err: unknown) => err === timeoutReason);
  assert.equal(callerA.signal.aborted, false);
  assert.equal(lastSignal?.aborted, true);

  const callerB = new AbortController();
  const callerReason = new Error('user aborted submit');
  const pendingB = generateFalMedia({
    apiKey: 'fal-test-key',
    model: 'fal:flux',
    modality: 'image',
    prompt: 'caller cancel test',
    baseUrl: 'https://fal.example.invalid',
    signal: callerB.signal,
  });
  assert.equal(recorded.timeouts[1].ms, 90_000);
  callerB.abort(callerReason);
  await assert.rejects(() => pendingB, (err: unknown) => err === callerReason);
  assert.equal(recorded.timeouts[1].signal.aborted, false);
  assert.equal(lastSignal?.aborted, true);
});

test('opendesign requests combine caller signal with exact timeouts without shortening recharge 15s budget', async (t) => {
  await createQuotaFixture(t, { videoQuota: 1 });
  const recorded = recordAbortSignals(t);

  // 1) fetchOpenDesignJson without caller signal keeps 8s default; with caller signal bounds at 15s.
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/timeout-probe')) {
      const sig = init?.signal;
      assert.ok(sig instanceof AbortSignal);
      return new Promise<Response>((_resolve, reject) => {
        if (sig.aborted) return reject(sig.reason);
        sig.addEventListener('abort', () => reject(sig.reason), { once: true });
      });
    }
    throw new Error(`unexpected probe url: ${url}`);
  });

  const noSignalPromise = fetchOpenDesignJson('https://amr.example.invalid/timeout-probe', 'tok');
  assert.equal(recorded.timeouts.at(-1)?.ms, 8_000);
  recorded.timeouts.at(-1)?.controller.abort(new DOMException('default 8s', 'TimeoutError'));
  assert.deepEqual(await noSignalPromise, { ok: false, status: 0, networkError: true });

  const caller = new AbortController();
  const withSignalPromise = fetchOpenDesignJson('https://amr.example.invalid/timeout-probe', 'tok', {
    signal: caller.signal,
  });
  const jsonTimeout = recorded.timeouts.at(-1)!;
  const jsonCombined = recorded.combined.at(-1)!;
  assert.equal(jsonTimeout.ms, 15_000, 'must preserve recharge 15s caller deadline');
  assert.deepEqual(jsonCombined.inputs, [caller.signal, jsonTimeout.signal]);
  jsonTimeout.controller.abort(new DOMException('bound 15s', 'TimeoutError'));
  assert.deepEqual(await withSignalPromise, { ok: false, status: 0, networkError: true });
  assert.equal(caller.signal.aborted, false);
});

test('opendesign video uploads, video submit, and audio submit combine caller signal with timeout', async (t) => {
  await createQuotaFixture(t, { videoQuota: 1, missingAssets: true });
  const recorded = recordAbortSignals(t);
  const caller = new AbortController();

  // Video with reference image exercises upload init (30s), upload PUT (60s), upload commit (30s),
  // submit POST (90s), and task poll GET (30s).
  const videoOut = await generateOpenDesignVideo({
    model: 'opendesign:magi-2',
    mode: 'image-to-video',
    prompt: 'timeout coverage shot',
    image: VALID_PNG_BUFFER,
    duration: 5,
    resolution: '720p',
    aspectRatio: '16:9',
    signal: caller.signal,
  });
  assert.ok(videoOut.buffers.length >= 1);

  const timeoutMsBySignal = new Map<AbortSignal, number>();
  for (const entry of recorded.timeouts) timeoutMsBySignal.set(entry.signal, entry.ms);
  const videoTimeouts = recorded.timeouts.map((entry) => entry.ms);
  assert.ok(videoTimeouts.includes(15_000), `expected catalog 15s timeout in ${JSON.stringify(videoTimeouts)}`);
  const combinedWithTimeout = recorded.combined.filter((entry) => timeoutMsBySignal.has(entry.inputs[1]));
  const combinedMs = combinedWithTimeout.map((entry) => timeoutMsBySignal.get(entry.inputs[1]));
  assert.deepEqual(combinedMs.slice(0, 4), [30_000, 60_000, 30_000, 90_000]);
  assert.ok(combinedMs.length >= 5 && combinedMs.slice(4).every((ms) => ms === 30_000), `unexpected poll timeouts: ${JSON.stringify(combinedMs)}`);
  for (const entry of combinedWithTimeout) {
    assert.equal(entry.inputs[0], caller.signal);
  }

  // Verify video submit POST aborts on its 90s timeout even while caller signal stays open.
  const startLen = recorded.timeouts.length;
  const submitCaller = new AbortController();
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/v1/media/videos/tasks')) {
      const sig = init?.signal;
      assert.ok(sig instanceof AbortSignal, 'expected combined signal on video submit');
      const submitTimeout = recorded.timeouts.at(-1)!;
      assert.equal(submitTimeout.ms, 90_000);
      assert.notEqual(sig, submitCaller.signal);
      submitTimeout.controller.abort(new DOMException('video submit timeout', 'TimeoutError'));
      throw sig.reason;
    }
    return realFetch(input, init);
  });

  await assert.rejects(
    () => generateOpenDesignVideo({
      model: 'opendesign:magi-2',
      mode: 'text-to-video',
      prompt: 'timeout on submit',
      duration: 5,
      resolution: '720p',
      aspectRatio: '16:9',
      signal: submitCaller.signal,
    }),
    (err: unknown) => err instanceof VideoSubmissionUnknownError,
  );
  assert.equal(submitCaller.signal.aborted, false);
  assert.equal(recorded.timeouts.slice(startLen).at(-1)?.ms, 90_000);

  // Audio submit POST also combines caller signal with 90s timeout.
  const audioTimeoutsStart = recorded.timeouts.length;
  const audioCombinedStart = recorded.combined.length;
  const audioCaller = new AbortController();
  await assert.rejects(() => generateOpenDesignAudio({
    model: 'opendesign:elevenlabs-sound-v3',
    prompt: 'whoosh',
    categories: ['sfx'],
    signal: audioCaller.signal,
  }));
  const audioTimeouts = recorded.timeouts.slice(audioTimeoutsStart);
  assert.ok(audioTimeouts.length >= 1);
  assert.equal(audioTimeouts[0].ms, 90_000);
  assert.deepEqual(recorded.combined[audioCombinedStart].inputs, [audioCaller.signal, audioTimeouts[0].signal]);
});
