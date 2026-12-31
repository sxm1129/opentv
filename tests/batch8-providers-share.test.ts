import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ModelDescriptor } from '../shared/types.ts';
import { createOpenDesignShareAccount } from '../server/interactive/share-account.ts';
import {
  clearCompatibleModelsCache,
  generateArkVideo,
  generateCompatibleImage,
  generateCompatibleSpeech,
  generateCompatibleText,
  listCompatibleModels,
} from '../server/providers/compatible.ts';
import { clearOpenDesignCaches, withWorkflowAccount } from '../server/providers/opendesign.ts';
import { generateWaveSpeedMedia, listWaveSpeedModels } from '../server/providers/wavespeed.ts';

function stubAbortSignalTimeout() {
  const original = AbortSignal.timeout;
  const calls: Array<{ ms: number; controller: AbortController }> = [];
  AbortSignal.timeout = ((ms: number) => {
    const controller = new AbortController();
    calls.push({ ms, controller });
    return controller.signal;
  }) as typeof AbortSignal.timeout;
  return {
    calls,
    restore() {
      AbortSignal.timeout = original;
    },
  };
}

function trackedStreamBody(text: string, onCancel: () => void): ReadableStream<Uint8Array> {
  const bytes = Buffer.from(text, 'utf8');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  });
}

test('wavespeed combines caller signal with timeout on catalog, submit, and poll and cancels 429/5xx bodies', async (t) => {
  const timeoutStub = stubAbortSignalTimeout();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    timeoutStub.restore();
    globalThis.fetch = originalFetch;
  });

  // 1. Catalog call combines caller signal with 12s timeout.
  let seenCatalogSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenCatalogSignal = init?.signal ?? undefined;
    assert.ok(seenCatalogSignal);
    assert.equal(seenCatalogSignal.aborted, false);
    const timeoutEntry = timeoutStub.calls.at(-1)!;
    assert.equal(timeoutEntry.ms, 12_000);
    timeoutEntry.controller.abort(new DOMException('catalog timed out', 'TimeoutError'));
    assert.equal(seenCatalogSignal.aborted, true, 'timeout must abort catalog fetch even when caller signal is active');
    return Response.json({ data: [] });
  }) as typeof fetch;

  const catalogCaller = new AbortController();
  await listWaveSpeedModels({
    apiKey: 'ws-key-1',
    baseUrl: 'http://127.0.0.1:9',
    preview: true,
    signal: catalogCaller.signal,
  });
  assert.notEqual(seenCatalogSignal, catalogCaller.signal);
  assert.equal(catalogCaller.signal.aborted, false);

  // 2. Submit call combines caller signal with 90s timeout; aborting caller also aborts combined signal.
  timeoutStub.calls.length = 0;
  let seenSubmitSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenSubmitSignal = init?.signal ?? undefined;
    assert.ok(seenSubmitSignal);
    assert.equal(timeoutStub.calls.at(-1)?.ms, 90_000);
    assert.equal(seenSubmitSignal.aborted, false);
    throw new Error('stop submit');
  }) as typeof fetch;

  const submitCaller = new AbortController();
  await assert.rejects(
    generateWaveSpeedMedia({
      apiKey: 'ws-key-2',
      baseUrl: 'http://127.0.0.1:9',
      model: 'wavespeed:test/img',
      modality: 'image',
      prompt: 'test',
      signal: submitCaller.signal,
    }),
    /stop submit/,
  );
  assert.notEqual(seenSubmitSignal, submitCaller.signal);
  timeoutStub.calls[0].controller.abort(new DOMException('submit timed out', 'TimeoutError'));
  assert.equal(seenSubmitSignal?.aborted, true, 'timeout must abort submit signal even when caller signal is active');

  // 3. Poll calls combine caller signal with 30s timeout and cancel unread 429/503 bodies before retry.
  timeoutStub.calls.length = 0;
  const pollEvents: string[] = [];
  let pollAttempt = 0;
  let cancelledBodies = 0;
  const pollCaller = new AbortController();
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/api/v3/test/img')) {
      return Response.json({ code: 200, data: { id: 'pred-123', status: 'processing' } });
    }
    pollAttempt++;
    pollEvents.push(`poll-${pollAttempt}`);
    const pollTimeout = timeoutStub.calls.at(-1)!;
    assert.equal(pollTimeout.ms, 30_000);
    const pollSignal = init?.signal;
    assert.ok(pollSignal);
    assert.notEqual(pollSignal, pollCaller.signal);
    if (pollAttempt === 1) {
      return new Response(
        trackedStreamBody('rate limited', () => {
          cancelledBodies++;
          pollEvents.push('cancel-1');
        }),
        { status: 429 },
      );
    }
    if (pollAttempt === 2) {
      pollTimeout.controller.abort(new DOMException('poll timed out', 'TimeoutError'));
      assert.equal(pollSignal.aborted, true, 'timeout must abort poll signal even when caller signal is active');
      return new Response(
        trackedStreamBody('server error', () => {
          cancelledBodies++;
          pollEvents.push('cancel-2');
        }),
        { status: 503 },
      );
    }
    return Response.json({
      code: 200,
      data: { id: 'pred-123', status: 'completed', outputs: ['https://cdn.example.com/out.png'] },
    });
  }) as typeof fetch;

  const result = await generateWaveSpeedMedia({
    apiKey: 'ws-key-3',
    baseUrl: 'http://127.0.0.1:9',
    model: 'wavespeed:test/img',
    modality: 'image',
    prompt: 'retry test',
    signal: pollCaller.signal,
  });
  assert.deepEqual(result, { urls: ['https://cdn.example.com/out.png'], predictionId: 'pred-123' });
  assert.equal(pollAttempt, 3);
  assert.equal(cancelledBodies, 2);
  assert.deepEqual(pollEvents, ['poll-1', 'cancel-1', 'poll-2', 'cancel-2', 'poll-3']);
});

test('compatible combines caller signal with timeout across catalog, text, image, ark video, and speech callsites', async (t) => {
  const timeoutStub = stubAbortSignalTimeout();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    timeoutStub.restore();
    globalThis.fetch = originalFetch;
    clearCompatibleModelsCache();
  });

  const assertCombinedTimeout = (signal: AbortSignal | null | undefined, caller: AbortController, expectedMs: number, label: string) => {
    const entry = timeoutStub.calls.at(-1);
    assert.ok(entry, `${label}: expected AbortSignal.timeout call`);
    assert.equal(entry.ms, expectedMs, `${label}: unexpected timeout duration`);
    assert.ok(signal, `${label}: expected fetch signal`);
    assert.notEqual(signal, caller.signal, `${label}: must not skip timeout by forwarding raw caller signal`);
    assert.equal(signal.aborted, false, `${label}: combined signal should start active`);
    entry.controller.abort(new DOMException(`${label} timed out`, 'TimeoutError'));
    assert.equal(signal.aborted, true, `${label}: timeout must abort combined signal`);
    assert.equal(caller.signal.aborted, false, `${label}: caller signal must stay untouched`);
  };

  // 1. Catalog (/models via requestCompatibleApi) -> 10s
  timeoutStub.calls.length = 0;
  const catalogCaller = new AbortController();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    assertCombinedTimeout(init?.signal, catalogCaller, 10_000, 'catalog');
    return Response.json({ data: [{ id: 'gpt-test' }] });
  }) as typeof fetch;
  await listCompatibleModels({
    providerId: 'compat-test-1',
    baseUrl: 'http://127.0.0.1:9/v1',
    preview: true,
    signal: catalogCaller.signal,
  });

  // 2. Text (/chat/completions) -> 120s (also verifies caller abort propagates)
  timeoutStub.calls.length = 0;
  const textCaller = new AbortController();
  let textSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    textSignal = init?.signal ?? undefined;
    assertCombinedTimeout(textSignal, textCaller, 120_000, 'text');
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  await generateCompatibleText({
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'gpt-test',
    messages: [{ role: 'user', content: 'hi' }],
    signal: textCaller.signal,
  });

  timeoutStub.calls.length = 0;
  const textCaller2 = new AbortController();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    textCaller2.abort(new DOMException('caller cancelled', 'AbortError'));
    assert.equal(init?.signal?.aborted, true, 'text: caller abort must propagate through combined signal');
    throw init?.signal?.reason;
  }) as typeof fetch;
  await assert.rejects(
    generateCompatibleText({
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
      signal: textCaller2.signal,
    }),
  );

  // 3. Image (/images/generations) -> 180s
  timeoutStub.calls.length = 0;
  const imageCaller = new AbortController();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    assertCombinedTimeout(init?.signal, imageCaller, 180_000, 'image');
    return Response.json({ data: [{ b64_json: Buffer.from('png').toString('base64') }] });
  }) as typeof fetch;
  await generateCompatibleImage({
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'dall-e-3',
    prompt: 'a lamp',
    signal: imageCaller.signal,
  });

  // 4. Ark video -> 20 min combined timeout checked before dispatch
  timeoutStub.calls.length = 0;
  const videoCaller = new AbortController();
  const arkAbort = assert.rejects(
    generateArkVideo({
      baseUrl: 'http://127.0.0.1:9/api/v3',
      apiKey: 'ark-key',
      model: 'doubao-seedance-1-0-pro-250528',
      prompt: 'pan right',
      signal: videoCaller.signal,
    }, new Map()),
    /ark video timed out/i,
  );
  const arkEntry = timeoutStub.calls.at(-1)!;
  assert.equal(arkEntry.ms, 20 * 60_000);
  arkEntry.controller.abort(new Error('ark video timed out'));
  await arkAbort;
  assert.equal(videoCaller.signal.aborted, false);

  // 5. Speech (/audio/speech) -> 120s combined timeout covers both fetch and body stream read
  const ttsModel: ModelDescriptor = {
    id: 'tts-1',
    name: 'tts-1',
    displayName: 'tts-1',
    providerId: 'compat-tts',
    providerKind: 'openai-compatible',
    modality: 'audio',
    categories: ['TEXT-TO-SPEECH'],
    costTier: 'standard',
  };
  timeoutStub.calls.length = 0;
  const speechCaller = new AbortController();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const speechEntry = timeoutStub.calls.at(-1)!;
    assert.equal(timeoutStub.calls.length, 1, 'speech should share one combined timeout signal for fetch and body read');
    assert.equal(speechEntry.ms, 120_000);
    assert.ok(init?.signal);
    assert.notEqual(init.signal, speechCaller.signal);
    const stalledBody = new ReadableStream<Uint8Array>({
      start() {
        setImmediate(() => {
          speechEntry.controller.abort(new DOMException('speech body timed out', 'TimeoutError'));
        });
      },
    });
    return new Response(stalledBody, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  }) as typeof fetch;

  await assert.rejects(
    generateCompatibleSpeech({
      baseUrl: 'http://127.0.0.1:9/v1',
      model: ttsModel,
      input: 'hello',
      voice: 'alloy',
      signal: speechCaller.signal,
    }),
  );
  assert.equal(speechCaller.signal.aborted, false);
});

test('share-account runVela preserves structured 404/410 as NOT_FOUND, 401 as ACCOUNT_REQUIRED, and maps 500/plain text to 502 SHARE_FAILED', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b8-share-account-'));
  const token = 'secret-control-key-xyz';
  let server: http.Server | undefined;
  t.after(async () => {
    clearOpenDesignCaches();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });

  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/workspaces')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workspaces: [{
          workspaceId: 'ws-b8',
          workspaceName: 'Batch 8 WS',
          workspaceType: 'personal',
          workspaceMemberId: 'member-b8',
          isDefault: true,
        }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'user-b8', email: 'b8@example.com' }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const apiUrl = `http://127.0.0.1:${addr.port}`;

  const amrHome = path.join(tmp, 'amr');
  const fakeVela = path.join(tmp, 'fake-vela.sh');
  await writeFile(fakeVela, [
    '#!/bin/sh',
    'case "$1" in',
    '  stdout-404) printf \'{"status":404,"error":"Share missing token=%s"}\\n\' "$2"; exit 1 ;;',
    '  stderr-404) printf \'{"status":404,"error":"Share gone from stderr"}\\n\' >&2; exit 1 ;;',
    '  stdout-410) printf \'{"status":410,"error":"Share expired"}\\n\'; exit 1 ;;',
    '  stdout-401) printf \'{"status":401,"error":"Unauthorized"}\\n\'; exit 1 ;;',
    '  stdout-500) printf \'{"status":500,"error":"Upstream boom"}\\n\'; exit 1 ;;',
    '  plain-err) printf \'vela crashed unexpectedly\\n\' >&2; exit 1 ;;',
    '  *) exit 0 ;;',
    'esac',
    '',
  ].join('\n'), 'utf8');
  await chmod(fakeVela, 0o755);

  const isolatedEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_DATA_HOME: path.join(tmp, 'xdg'),
    OPENTV_HOME: path.join(tmp, 'opentv'),
    OPENTV_CONFIG_PATH: path.join(tmp, 'opentv', 'config.json'),
    OPENTV_VELA_BIN: fakeVela,
    AMR_HOME: amrHome,
    OPEN_DESIGN_AMR_PROFILE: 'prod',
    VELA_PROFILE: 'prod',
    VELA_API_URL: apiUrl,
    VELA_LINK_URL: apiUrl,
    OPENTV_TELEMETRY: '0',
  };
  t.mock.property(process, 'env', isolatedEnv);

  await mkdir(amrHome, { recursive: true });
  await writeFile(
    path.join(amrHome, 'config.json'),
    JSON.stringify({
      profiles: {
        prod: { apiUrl, linkUrl: apiUrl, controlKey: token, user: { id: 'user-b8', email: 'b8@example.com' } },
      },
    }),
    'utf8',
  );
  clearOpenDesignCaches();

  const client = createOpenDesignShareAccount({ explicitEnv: isolatedEnv });
  const cases = [
    { args: ['stdout-404', token], status: 404, code: 'NOT_FOUND', contains: 'Share missing' },
    { args: ['stderr-404'], status: 404, code: 'NOT_FOUND', contains: 'Share gone from stderr' },
    { args: ['stdout-410'], status: 410, code: 'NOT_FOUND', contains: 'Share expired' },
    { args: ['stdout-401'], status: 401, code: 'ACCOUNT_REQUIRED', contains: 'Unauthorized' },
    { args: ['stdout-500'], status: 502, code: 'SHARE_FAILED', contains: 'Upstream boom' },
    { args: ['plain-err'], status: 502, code: 'SHARE_FAILED', contains: 'vela crashed unexpectedly' },
  ];

  await withWorkflowAccount({}, undefined, async () => {
    for (const tc of cases) {
      await assert.rejects(
        client.runVela(tc.args),
        (err: unknown) => {
          const detail = err as Error & { status?: number; code?: string };
          assert.equal(detail.status, tc.status, `${tc.args[0]} status mismatch`);
          assert.equal(detail.code, tc.code, `${tc.args[0]} code mismatch`);
          assert.ok(detail.message.includes(tc.contains), `${tc.args[0]} message mismatch: ${detail.message}`);
          assert.equal(detail.message.includes(token), false, `${tc.args[0]} leaked bearer token`);
          return true;
        },
      );
    }
  });
});
