import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { classifyDiagnosticError } from '../server/diagnostics.ts';
import { closeEventStreamOnAbort } from '../server/events.ts';
import { guardApiRequests } from '../server/request-guard.ts';
import { voiceCompanionRoutes } from '../server/voice-companion.ts';
import { voiceEnvironment } from '../server/voice-services.ts';

const MIB = 1024 * 1024;
const MAX_TRANSCRIBE_BYTES = 25 * MIB;

const HOSTED_BLOCKED = [
  '/mcp',
  '/mcp/config',
  '/agents',
  '/agents/custom',
  '/agent-models',
  '/agent-models/status',
  '/local-h3',
  '/local-h3/status',
  '/voice-companion',
  '/voice-companion/transcribe',
  '/diagnostics',
  '/diagnostics/export',
  '/account',
  '/account/status',
  '/billing',
  '/billing/balance',
  '/billing/recharge',
  '/projects/link',
  '/projects/link/extra',
];

function createGuardApp(hosted: boolean) {
  const app = new Hono();
  const guard = guardApiRequests(hosted, ['https://studio.example']);
  app.use('/api/*', guard);
  app.all('/api/*', (c) => c.json({ ok: true, path: c.req.path }));
  return app;
}

test('guardApiRequests blocks host-only prefixes in hosted mode across prefixes and methods', async () => {
  const app = createGuardApp(true);
  const origin = 'https://studio.example';

  for (const apiBase of ['/api', '/api/opentv']) {
    for (const suffix of HOSTED_BLOCKED) {
      for (const method of ['GET', 'HEAD', 'POST', 'DELETE']) {
        const res = await app.request(`${origin}${apiBase}${suffix}`, {
          method,
          headers: method === 'GET' || method === 'HEAD'
            ? { host: 'studio.example' }
            : { host: 'studio.example', origin, 'content-type': 'application/json' },
          body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : '{}',
        });
        assert.equal(res.status, 403, `${method} ${apiBase}${suffix}`);
        if (method !== 'HEAD') {
          assert.deepEqual(await res.json(), { error: 'Forbidden in hosted mode' }, `${method} ${apiBase}${suffix}`);
        }
        if (suffix.startsWith('/billing')) {
          assert.equal(res.headers.get('cache-control'), 'no-store', `${method} ${apiBase}${suffix}`);
        }
      }
    }

    // Trailing slash and normalized traversal attempts still match blocked prefixes.
    for (const variant of ['/projects/link/', '/agents/', '/projects/../agents', '//diagnostics/export', '/agents%2Fcustom', '/agents%3Ffoo']) {
      const res = await app.request(`${origin}${apiBase}${variant}`, {
        method: 'GET',
        headers: { host: 'studio.example' },
      });
      assert.equal(res.status, 403, `GET ${apiBase}${variant}`);
    }

    // Boundary safety: /projects/linked is not /projects/link, and read-only /skills stays allowed.
    for (const allowedPath of ['/projects/linked', '/projects', '/skills/catalog']) {
      const res = await app.request(`${origin}${apiBase}${allowedPath}`, {
        method: 'GET',
        headers: { host: 'studio.example' },
      });
      assert.equal(res.status, 200, `GET ${apiBase}${allowedPath}`);
    }
  }

  // Foreign-origin billing writes keep cross_origin_forbidden before hosted prefix blocking.
  const foreignBilling = await app.request(`${origin}/api/billing/recharge`, {
    method: 'POST',
    headers: { host: 'studio.example', origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(foreignBilling.status, 403);
  assert.equal(foreignBilling.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await foreignBilling.json(), { error: 'cross_origin_forbidden' });

  // Hosted block takes precedence over 415 content-type rejection for blocked routes.
  const badTypeVoice = await app.request(`${origin}/api/voice-companion/transcribe`, {
    method: 'POST',
    headers: { host: 'studio.example', origin, 'content-type': 'text/plain' },
    body: 'x',
  });
  assert.equal(badTypeVoice.status, 403);
  assert.deepEqual(await badTypeVoice.json(), { error: 'Forbidden in hosted mode' });

  // Standalone mode still allows local loopback requests to those prefixes.
  const localApp = createGuardApp(false);
  const peer = { incoming: { httpVersionMajor: 1, socket: { localPort: 4321, remoteAddress: '127.0.0.1' } } };
  for (const suffix of ['/agents', '/diagnostics/export', '/projects/link']) {
    const res = await localApp.request(`http://127.0.0.1:4321/api${suffix}`, {
      method: 'GET',
      headers: { host: '127.0.0.1:4321' },
    }, peer);
    assert.equal(res.status, 200, `local GET /api${suffix}`);
  }
});

test('classifyDiagnosticError requires explicit HTTP/status/error-code prefixes', () => {
  for (const incidental of [
    'Request failed after 500 ms',
    'Resize target 480 px unsupported height',
    'Width 404 px exceeds 400 px',
    'Retried in 429 ms',
    'Error at line 503 col 12',
    'https://example.com/500 failed to load',
  ]) {
    const classified = classifyDiagnosticError(incidental);
    assert.equal(classified.httpStatus, undefined, incidental);
    assert.notEqual(classified.category, 'upstream_error', incidental);
    assert.notEqual(classified.category, 'rate_limited', incidental);
    assert.notEqual(classified.category, 'not_found', incidental);
  }

  assert.deepEqual(classifyDiagnosticError('Timed out after 500 ms'), {
    category: 'timeout',
    httpStatus: undefined,
  });

  const explicit: Array<[string, { category: string; httpStatus: number }]> = [
    ['HTTP 429 Too Many Requests', { category: 'rate_limited', httpStatus: 429 }],
    ['HTTP 409 request_state_unknown for private-job', { category: 'conflict_or_unknown_state', httpStatus: 409 }],
    ['Upstream failed (status: 503)', { category: 'upstream_error', httpStatus: 503 }],
    ['status=401 missing token', { category: 'auth_required', httpStatus: 401 }],
    ['status 403 denied', { category: 'permission_denied', httpStatus: 403 }],
    ['status code: 502 bad gateway', { category: 'upstream_error', httpStatus: 502 }],
    ['statusCode=404 resource gone', { category: 'not_found', httpStatus: 404 }],
    ['error code: 400 bad payload', { category: 'validation_error', httpStatus: 400 }],
    ['error code=500 crash', { category: 'upstream_error', httpStatus: 500 }],
    ['error code 422 rejected', { category: 'validation_error', httpStatus: 422 }],
  ];
  for (const [message, expected] of explicit) {
    assert.deepEqual(classifyDiagnosticError(message), expected, message);
  }
});

function trackedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const active = new Map<EventListener | EventListenerObject, AddEventListenerOptions | undefined>();
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ) => {
    if (!listener) return;
    if (type === 'abort') active.set(listener, typeof options === 'object' ? options : undefined);
    origAdd(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ) => {
    if (!listener) return;
    if (type === 'abort') active.delete(listener);
    origRemove(type, listener, options);
  };
  return { controller, signal, active };
}

test('closeEventStreamOnAbort removes opposite listeners and returns idempotent detach()', () => {
  const makeController = () => {
    let closes = 0;
    const controller = {
      close() {
        closes += 1;
      },
    } as unknown as ReadableStreamDefaultController<Uint8Array>;
    return { controller, getCloses: () => closes };
  };

  // Client abort removes shutdown listener and runs cleanup once.
  {
    const client = trackedSignal();
    const shutdown = trackedSignal();
    const stream = makeController();
    let cleanups = 0;
    const detach = closeEventStreamOnAbort(client.signal, shutdown.signal, stream.controller, () => { cleanups += 1; });
    assert.equal(client.active.size, 1);
    assert.equal(shutdown.active.size, 1);
    assert.equal([...client.active.values()][0]?.once, true);
    assert.equal([...shutdown.active.values()][0]?.once, true);

    client.controller.abort();
    assert.equal(cleanups, 1);
    assert.equal(stream.getCloses(), 1);
    assert.equal(shutdown.active.size, 0);
    detach();
    shutdown.controller.abort();
    assert.equal(cleanups, 1);
    assert.equal(stream.getCloses(), 1);
  }

  // Shutdown abort removes client listener and runs cleanup once.
  {
    const client = trackedSignal();
    const shutdown = trackedSignal();
    const stream = makeController();
    let cleanups = 0;
    closeEventStreamOnAbort(client.signal, shutdown.signal, stream.controller, () => { cleanups += 1; });
    shutdown.controller.abort();
    assert.equal(cleanups, 1);
    assert.equal(stream.getCloses(), 1);
    assert.equal(client.active.size, 0);
  }

  // Manual detach() removes both listeners without closing or cleaning up, and is idempotent.
  {
    const client = trackedSignal();
    const shutdown = trackedSignal();
    const stream = makeController();
    let cleanups = 0;
    const detach = closeEventStreamOnAbort(client.signal, shutdown.signal, stream.controller, () => { cleanups += 1; });
    detach();
    detach();
    assert.equal(client.active.size, 0);
    assert.equal(shutdown.active.size, 0);
    client.controller.abort();
    shutdown.controller.abort();
    assert.equal(cleanups, 0);
    assert.equal(stream.getCloses(), 0);
  }

  // Already-aborted signal attaches no listeners, closes once, and returns idempotent detach().
  {
    const client = trackedSignal();
    const shutdown = trackedSignal();
    client.controller.abort();
    const stream = makeController();
    let cleanups = 0;
    const detach = closeEventStreamOnAbort(client.signal, shutdown.signal, stream.controller, () => { cleanups += 1; });
    assert.equal(cleanups, 1);
    assert.equal(stream.getCloses(), 1);
    assert.equal(client.active.size, 0);
    assert.equal(shutdown.active.size, 0);
    detach();
    detach();
    assert.equal(cleanups, 1);
  }
});

test('/transcribe enforces 25 MiB cap on raw and multipart uploads and cancels unread bodies', async (t) => {
  const routes = voiceCompanionRoutes();
  const env = {
    OPENTV_VOICE_SENSEVOICE_URL: 'http://127.0.0.1:18081/asr',
    OPENTV_VOICE_WHISPER_URL: 'http://127.0.0.1:18080/v1/audio/transcriptions',
  };

  // 1. Declared oversized Content-Length cancels request body and returns 413 immediately.
  {
    let reqCancelled = false;
    let pulledChunks = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        pulledChunks += 1;
        return undefined;
      },
      cancel() {
        reqCancelled = true;
      },
    });
    const req = new Request('http://127.0.0.1/transcribe', {
      method: 'POST',
      headers: {
        'content-type': 'audio/wav',
        'content-length': String(MAX_TRANSCRIBE_BYTES + 1),
      },
      body,
      duplex: 'half',
    } as RequestInit);
    const res = await voiceEnvironment.run(env, () => routes.fetch(req));
    assert.equal(res.status, 413);
    assert.equal(reqCancelled, true);
    assert.equal(pulledChunks, 0);
  }

  // 2. Streaming raw body exceeding 25 MiB with forged small Content-Length aborts with 413 early.
  {
    const chunk = new Uint8Array(MIB);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 40) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request('http://127.0.0.1/transcribe', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav', 'content-length': '128' },
      body,
      duplex: 'half',
    } as RequestInit);
    const res = await voiceEnvironment.run(env, () => routes.fetch(req));
    assert.equal(res.status, 413);
    assert.equal(cancelled, true);
    assert.ok(pulled <= 27, `expected early abort, pulled ${pulled} MiB`);
  }

  // 3. Multipart upload with file > 25 MiB returns 413 (even when envelope is under 25 MiB + 64 KiB).
  {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(MAX_TRANSCRIBE_BYTES + 1)], { type: 'audio/wav' }), 'big.wav');
    const req = new Request('http://127.0.0.1/transcribe', { method: 'POST', body: form });
    const res = await voiceEnvironment.run(env, () => routes.fetch(req));
    assert.equal(res.status, 413);
  }

  // 4. Multipart streaming body exceeding envelope cap returns 413 early.
  {
    const chunk = new Uint8Array(MIB);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 40) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request('http://127.0.0.1/transcribe', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=----b9' },
      body,
      duplex: 'half',
    } as RequestInit);
    const res = await voiceEnvironment.run(env, () => routes.fetch(req));
    assert.equal(res.status, 413);
    assert.equal(cancelled, true);
    assert.ok(pulled <= 27, `expected early abort for multipart, pulled ${pulled} MiB`);
  }

  // 5. Unread upstream bodies are cancelled on SenseVoice !ok and Whisper !ok responses.
  {
    let sensevoiceCancelled = false;
    let whisperCancelled = false;
    const spyStream = (onCancel: () => void) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        onCancel();
      },
    });
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.port === '18081') {
        return new Response(spyStream(() => { sensevoiceCancelled = true; }), { status: 500 });
      }
      if (url.port === '18080') {
        return new Response(spyStream(() => { whisperCancelled = true; }), { status: 502 });
      }
      throw new Error(`Unexpected fetch URL: ${url.href}`);
    });
    const res = await voiceEnvironment.run(env, () =>
      routes.request('/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: new Uint8Array(128),
      }),
    );
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'whisper HTTP 502', text: '' });
    assert.equal(sensevoiceCancelled, true);
    assert.equal(whisperCancelled, true);
  }
});
