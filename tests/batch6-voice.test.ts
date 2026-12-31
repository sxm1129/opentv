import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { ApiError as ApiErrorType } from '../web/src/api/job-poll.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

function isApiError(err: unknown, ApiErrorCtor: unknown): err is ApiErrorType {
  return typeof ApiErrorCtor === 'function' && err instanceof ApiErrorCtor;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function setGlobal(t: TestContext, key: string, value: unknown) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, key, prev);
    else Reflect.deleteProperty(globalThis, key);
  });
}

test('VoiceCompanion.tsx contains zero raw fetch() calls and keeps P1-42/43/44 guards', async () => {
  const raw = await readFile(new URL('../web/src/components/voice/VoiceCompanion.tsx', import.meta.url), 'utf8');
  const src = stripComments(raw);
  const lineCount = raw.trimEnd().split('\n').length;
  assert.ok(lineCount <= 3395, `VoiceCompanion.tsx grew past 3395L (${lineCount}L)`);
  assert.doesNotMatch(src, /(?<![.\w$])fetch\s*\(/, 'VoiceCompanion.tsx must route HTTP through voiceCompanion.ts helpers');
  assert.doesNotMatch(src, /\/api\/voice-companion\//, 'VoiceCompanion.tsx must not hardcode /api/voice-companion/ URLs');
  assert.match(src, /\bincAbortRef\b/);
  assert.match(src, /\brecoverAbortRef\b/);
  assert.match(src, /\bhadStreamError\b/);
  assert.match(src, /service-not-allowed/);
  assert.match(src, /audio-capture/);
  assert.match(src, /audioProcessorRef\.current\.disconnect\(/);
  assert.match(src, /audioSourceRef\.current\.disconnect\(/);
  assert.match(src, /settlePendingConfirm\(false\)/);
});

test('voiceCompanion.ts new helpers route through apiFetch and throw ApiError on !res.ok', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  const voiceCompanion = await vite.ssrLoadModule('/src/api/voiceCompanion.ts');
  const { ApiError } = await vite.ssrLoadModule('/src/api/job-poll.ts');

  setGlobal(t, 'document', { documentElement: { dataset: { opentvCloud: '1' } } });
  setGlobal(t, 'window', { location: { pathname: '/', search: '', assign: () => {} } });
  t.after(() => transport.resetCloudAuthRedirectForTest());
  transport.setCloudCsrfToken('csrf-b6-voice');

  const seen: Array<{ url: string; method: string; csrf: string | null }> = [];
  let nextStatus = 500;
  let nextBody = JSON.stringify({ error: 'boom' });
  setGlobal(t, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({ url: String(url), method: init?.method ?? 'GET', csrf: h.get('x-csrf-token') });
    return new Response(nextBody, { status: nextStatus, headers: { 'Content-Type': 'application/json' } });
  });

  const baseTurn = {
    transcript: 'open canvas',
    isFinalPause: true,
    context: {},
    history: [],
  };
  const baseStream = {
    transcript: 'click run',
    jpegBase64: 'data:image/jpeg;base64,AA==',
    elements: [],
    mode: 'drive',
    modelSpec: 'test:vision',
    history: [],
    round: 1,
    previousSteps: [],
    locale: 'en',
  };
  const checks: Array<[string, () => Promise<unknown>, string]> = [
    ['systemAction', () => voiceCompanion.voiceCompanionSystemAction({ type: 'os.openApp', appName: 'Safari' }), '/api/voice-companion/system-action'],
    ['recover', () => voiceCompanion.voiceCompanionRecover({ goal: 'run', errorMessage: 'err', context: {} }), '/api/voice-companion/recover'],
    ['dexterClick', () => voiceCompanion.voiceCompanionDexterClick({ jpegBase64: 'x', task: 'click', cursorX: 0, cursorY: 0 }), '/api/voice-companion/dexter-click'],
    ['turn', () => voiceCompanion.voiceCompanionTurn(baseTurn), '/api/voice-companion/turn'],
    ['eou', () => voiceCompanion.voiceCompanionEou({ text: 'hello', history: [] }), '/api/voice-companion/eou'],
    ['freefallStream', () => voiceCompanion.streamVoiceCompanionFreefall(baseStream), '/api/voice-companion/freefall-stream'],
  ];

  for (const [name, run, expectedUrl] of checks) {
    nextStatus = 502;
    nextBody = JSON.stringify({ error: `${name} failed`, summary: `${name} summary` });
    await assert.rejects(
      run,
      (err: unknown) => {
        assert.ok(isApiError(err, ApiError), `${name} must reject with ApiError`);
        assert.equal(err.status, 502);
        assert.equal(err.message, `${name} failed`);
        return true;
      },
      `${name} should throw ApiError`,
    );
    const last = seen.at(-1)!;
    assert.equal(last.url, expectedUrl);
    assert.equal(last.method, 'POST');
    assert.equal(last.csrf, 'csrf-b6-voice');
  }

  // streamVoiceCompanionFreefall returns raw unconsumed Response on 200.
  nextStatus = 200;
  nextBody = '{"type":"done","done":true}\n';
  const res = await voiceCompanion.streamVoiceCompanionFreefall(baseStream);
  assert.ok(res instanceof Response);
  assert.equal(res.status, 200);
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), nextBody);

  // Non-JSON error body falls back to HTTP <status> message.
  nextStatus = 503;
  nextBody = 'unavailable';
  await assert.rejects(
    () => voiceCompanion.streamVoiceCompanionFreefall(baseStream),
    (err: unknown) => {
      assert.ok(isApiError(err, ApiError));
      assert.equal(err.status, 503);
      assert.equal(err.message, 'HTTP 503');
      return true;
    },
  );
});

test('amphionLiveClient handles post-ready socket.onerror and resumes suspended AudioContext', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { startAmphionLiveSession } = await vite.ssrLoadModule('/src/components/voice/amphionLiveClient.ts');

  const workers: MockWorker[] = [];
  let resumeCalls = 0;
  let closeCalls = 0;
  let trackStops = 0;
  let processorDisconnects = 0;
  let sourceDisconnects = 0;

  class MockWorker {
    onerror: ((ev: Event) => void) | null = null;
    onmessage: ((ev: { data: { type?: string; data?: string } }) => void) | null = null;
    terminated = false;
    constructor(_url: string) {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'open' } });
      });
    }
    postMessage(msg: unknown) {
      if (typeof msg !== 'string') return;
      const parsed = JSON.parse(msg) as { type?: string };
      if (parsed.type === 'session.start') {
        queueMicrotask(() => {
          this.onmessage?.({ data: { data: JSON.stringify({ type: 'session.ready' }) } });
        });
      }
    }
    terminate() {
      this.terminated = true;
    }
  }

  function WorkerStub(url: string) {
    const inst = new MockWorker(url);
    workers.push(inst);
    return inst;
  }

  class MockAudioContext {
    state: AudioContextState = 'suspended';
    sampleRate = 48_000;
    destination = {};
    async resume() {
      resumeCalls += 1;
      this.state = 'running';
    }
    async close() {
      closeCalls += 1;
      this.state = 'closed';
    }
    createMediaStreamSource() {
      return {
        connect: () => {},
        disconnect: () => { sourceDisconnects += 1; },
      };
    }
    createScriptProcessor() {
      return {
        onaudioprocess: null,
        connect: () => {},
        disconnect: () => { processorDisconnects += 1; },
      };
    }
  }

  setGlobal(t, 'Worker', WorkerStub);
  setGlobal(t, 'AudioContext', MockAudioContext);
  setGlobal(t, 'window', { setTimeout, clearTimeout });
  setGlobal(t, 'navigator', {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [{ stop: () => { trackStops += 1; } }],
      }),
    },
  });

  const fallbacks: string[] = [];
  let readyFired = false;
  const controller = new AbortController();
  await startAmphionLiveSession({
    wsUrl: 'ws://127.0.0.1:8769/ws/amphionlive',
    signal: controller.signal,
    locale: 'en',
    sceneInstructions: 'test',
    onReady: () => { readyFired = true; },
    onLevels: () => {},
    onReplyText: () => {},
    onDelegate: () => {},
    onYield: () => {},
    onFallback: (reason: string) => fallbacks.push(reason),
  });

  assert.equal(readyFired, true);
  assert.equal(resumeCalls, 1, 'suspended AudioContext must call resume()');
  const workerInstance = workers[0];
  assert.ok(workerInstance, 'Worker must be created');

  // Fire post-ready worker error, followed by close: cleanup runs once and fallback fires once with worker_error.
  workerInstance.onerror?.(new Event('error'));
  workerInstance.onmessage?.({ data: { type: 'close' } });

  assert.deepEqual(fallbacks, ['worker_error']);
  assert.equal(workerInstance.terminated, true);
  assert.equal(closeCalls, 1);
  assert.equal(trackStops, 1);
  assert.equal(processorDisconnects, 1);
  assert.equal(sourceDisconnects, 1);
});

test('useVoiceInput connectStreamingAsr enforces ws origin allowlist and guards socket close()', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { connectStreamingAsr } = await vite.ssrLoadModule('/src/components/voice/useVoiceInput.ts');

  const openedUrls: string[] = [];
  let closeCalls = 0;
  let mockInitialState = 0; // CONNECTING
  let shouldThrowOnClose = false;

  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    url: string;
    readyState: number;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      this.readyState = mockInitialState;
      openedUrls.push(url);
      if (url.includes('127.0.0.1') || url.includes('localhost') || url.includes('[::1]') || url.startsWith('wss:')) {
        if (!url.includes('stay-connecting')) {
          queueMicrotask(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
          });
        }
      }
    }
    close() {
      closeCalls += 1;
      if (shouldThrowOnClose) throw new Error('close threw');
      this.readyState = MockWebSocket.CLOSED;
    }
  }

  setGlobal(t, 'WebSocket', MockWebSocket);
  setGlobal(t, 'window', {
    location: { protocol: 'http:', host: '127.0.0.1:5173' },
    setTimeout,
    clearTimeout,
  });

  // Reject non-loopback ws://, credentialed URLs, non-ws protocols, and malformed URLs without opening WebSocket.
  for (const badUrl of [
    'ws://evil.example/asr',
    'ws://user:pass@127.0.0.1:9000/asr',
    'http://127.0.0.1:9000/asr',
    'not a url',
  ]) {
    await assert.rejects(
      () => connectStreamingAsr(new AbortController().signal, badUrl),
      /Streaming ASR URL/,
      `must reject ${badUrl}`,
    );
  }
  assert.deepEqual(openedUrls, [], 'rejected URLs must never construct WebSocket');

  // Accept loopback ws:// and wss://.
  for (const okUrl of [
    'ws://127.0.0.1:9000/asr',
    'ws://localhost:8082/asr',
    'ws://[::1]:8082/asr',
    'wss://speech.example/asr',
  ]) {
    const sock = await connectStreamingAsr(new AbortController().signal, okUrl);
    assert.equal(sock.url, okUrl);
  }

  // Already-CLOSED socket does not call close() on abort.
  mockInitialState = MockWebSocket.CLOSED;
  const closedAbort = new AbortController();
  const closedPromise = connectStreamingAsr(closedAbort.signal, 'ws://127.0.0.1:9000/stay-connecting');
  closedAbort.abort(new Error('cancelled'));
  await assert.rejects(closedPromise, /cancelled/);
  assert.equal(closeCalls, 0);

  // Close error on CONNECTING socket is contained and rejects cleanly.
  mockInitialState = MockWebSocket.CONNECTING;
  shouldThrowOnClose = true;
  const errAbort = new AbortController();
  const errPromise = connectStreamingAsr(errAbort.signal, 'ws://127.0.0.1:9000/stay-connecting');
  errAbort.abort(new Error('abort-with-close-throw'));
  await assert.rejects(errPromise, /abort-with-close-throw/);
  assert.equal(closeCalls, 1);
});
