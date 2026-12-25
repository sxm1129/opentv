import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  assertPublicUrlSyntax,
  envProxyForUrl,
  isIpBlocked,
  resolveAndValidatePublicUrl,
  shouldBypassProxy,
} from '../server/net/public-ip.ts';
import {
  SAFE_DOWNLOAD_LIMITS,
  SafeDownloadError,
  createPinnedDispatcher,
  createProxyDispatcher,
  resolveUndiciNamespace,
  decodeBoundedBase64,
  readStreamWithLimit,
  safeDownload,
  safeDownloadMediaOutput,
} from '../server/providers/safe-download.ts';
import { configureCompatibleProxy } from '../server/providers/compatible-proxy.ts';
import { downloadMediaOutput, fetchAtlasCloudModels } from '../server/providers/atlascloud.ts';
import { amrFetch } from '../server/providers/link.ts';

test('public-ip blocks reserved IPv4, transition IPv6, internal suffixes, and credentials', async () => {
  for (const ip of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '100.100.100.200', '127.0.0.1',
    '169.254.169.254', '172.16.0.1', '192.0.0.1', '192.0.2.1', '192.88.99.1',
    '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:100.100.100.200',
    '64:ff9b::7f00:1', 'fe80::1', 'fe90::1', 'fec0::1', 'fc00::1', 'fd12::1',
    '2001::1', '2001:db8::1', '2002:7f00:1::1', 'ff02::1', '100::1',
  ]) {
    assert.equal(isIpBlocked(ip), true, `expected blocked IP: ${ip}`);
  }
  for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isIpBlocked(ip), false, `expected public IP: ${ip}`);
  }
  for (const raw of [
    'https://localhost.../file.png',
    'https://sub.local./file.png',
    'https://meta.internal/file.png',
    'https://user:pass@example.com/file.png',
    'http://93.184.216.34/file.png',
    'https://93.184.216.34:22/file.png',
    'https://2130706433/file.png',
    'https://0x7f000001/file.png',
  ]) {
    assert.throws(() => assertPublicUrlSyntax(raw, { policy: 'public-https' }), `expected rejected URL: ${raw}`);
  }
  assert.doesNotThrow(() => assertPublicUrlSyntax('https://fc2.com/video.mp4', { policy: 'public-https' }));
  assert.doesNotThrow(() => assertPublicUrlSyntax('https://notlocalhost.example/video.mp4', { policy: 'public-https' }));

  // Reject mixed DNS answers containing any private IP.
  await assert.rejects(() => resolveAndValidatePublicUrl('https://mixed.example/file.png', {
    policy: 'public-https',
    resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '100.100.100.200', family: 4 }],
  }));
});

test('shouldBypassProxy and envProxyForUrl handle NO_PROXY rules accurately', () => {
  const env: NodeJS.ProcessEnv = {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://proxy.corp:8080',
    HTTPS_PROXY: 'http://proxy.corp:8443',
    NO_PROXY: 'localhost, .internal.example, api.direct.test:443, [::1]:8080',
  };
  assert.equal(envProxyForUrl(new URL('https://cdn.example/a.png'), env), 'http://proxy.corp:8443');
  assert.equal(envProxyForUrl(new URL('http://cdn.example/a.png'), env), 'http://proxy.corp:8080');
  assert.equal(envProxyForUrl(new URL('https://sub.internal.example/a.png'), env), undefined);
  assert.equal(envProxyForUrl(new URL('https://api.direct.test/a.png'), env), undefined);
  assert.equal(envProxyForUrl(new URL('https://api.direct.test:8443/a.png'), env), 'http://proxy.corp:8443');
  assert.equal(shouldBypassProxy(new URL('http://[::1]:8080/x'), env.NO_PROXY), true);
  assert.equal(shouldBypassProxy(new URL('http://[::1]:9090/x'), env.NO_PROXY), false);
  assert.equal(envProxyForUrl(new URL('https://cdn.example/a.png'), { HTTPS_PROXY: 'http://proxy:8443' }), undefined);
  // HTTP_PROXY-only fallback for https, plus *.domain, *:port, and leading-zero port alignment with Undici.
  assert.equal(envProxyForUrl(new URL('https://cdn.example/a.png'), { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.corp:8080' }), 'http://proxy.corp:8080');
  assert.equal(shouldBypassProxy(new URL('https://sub.internal.example/x'), '*.internal.example'), true);
  assert.equal(shouldBypassProxy(new URL('https://internal.example/x'), '*.internal.example'), false);
  assert.equal(shouldBypassProxy(new URL('https://anything.example/x'), '*:443'), true);
  assert.equal(shouldBypassProxy(new URL('http://anything.example/x'), '*:443'), false);
  assert.equal(shouldBypassProxy(new URL('https://meta.internal.example/x'), 'meta.internal.example:0443'), true);
});

test('safeDownload cancels 3xx bodies, strips secret headers off-origin, and blocks private redirects', async () => {
  let cancelled3xx = 0;
  let hop = 0;
  const seenHeaders: Array<{ url: string; auth: string | null; key: string | null }> = [];
  const res = await safeDownload('https://api.gateway.example/file', {
    policy: 'public-https',
    authOrigin: 'https://api.gateway.example',
    authHeaders: { Authorization: 'Bearer secret', 'X-Api-Key': 'k' },
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (input, init) => {
      hop += 1;
      const h = new Headers(init?.headers);
      seenHeaders.push({ url: String(input), auth: h.get('authorization'), key: h.get('x-api-key') });
      if (hop === 1) {
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
          cancel() { cancelled3xx += 1; },
        }), { status: 302, headers: { location: 'https://api.gateway.example:8443/final.png' } });
      }
      return new Response(Buffer.from('ok'), { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(res.buffer.toString(), 'ok');
  assert.equal(res.mimeType, 'image/png');
  assert.equal(cancelled3xx, 1);
  assert.equal(seenHeaders[0].auth, 'Bearer secret');
  assert.equal(seenHeaders[1].auth, null);
  assert.equal(seenHeaders[1].key, null);

  await assert.rejects(() => safeDownload('https://cdn.example/start', {
    policy: 'public-https',
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response(null, { status: 302, headers: { location: 'https://100.100.100.200/meta' } }),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  await assert.rejects(() => safeDownload('https://cdn.example/loop', {
    policy: 'public-https',
    maxRedirects: 2,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response(null, { status: 302, headers: { location: 'https://cdn.example/loop' } }),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'TOO_MANY_REDIRECTS');
});

test('safeDownload dual-mode uses proxy without local DNS and enforces direct DNS pinning', async () => {
  let dnsCalls = 0;
  let sawDispatcher = false;
  const sentinelDispatcher = { kind: 'proxy' };
  const result = await safeDownload('https://corp-target.example/a.png', {
    policy: 'public-https',
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8443' },
    proxyDispatcher: sentinelDispatcher,
    resolve: async () => { dnsCalls += 1; return [{ address: '93.184.216.34', family: 4 }]; },
    request: async (_url, init) => {
      sawDispatcher = init?.dispatcher === sentinelDispatcher;
      return new Response(Buffer.from('proxied'), { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(result.buffer.toString(), 'proxied');
  assert.equal(dnsCalls, 0);
  assert.equal(sawDispatcher, true);

  // Direct/NO_PROXY mode runs DNS resolution and rejects private IPs.
  await assert.rejects(() => safeDownload('https://rebind.example/a.png', {
    policy: 'public-https',
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8443', NO_PROXY: 'rebind.example' },
    resolve: async () => { dnsCalls += 1; return [{ address: '127.0.0.1', family: 4 }]; },
    request: async () => new Response('should not run'),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');
  assert.equal(dnsCalls, 1);
});

test('safeDownload allows loopback strictly for matching same-origin and strips auth on cross-origin redirect', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end('mp4data');
      return;
    }
    if (req.url === '/to-other') {
      res.writeHead(302, { location: `http://127.0.0.1:${(server.address() as AddressInfo).port + 1}/secret` });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const ok = await safeDownload(`${origin}/ok`, {
    policy: 'same-origin-or-public',
    allowedOrigin: origin,
    authOrigin: origin,
    authHeaders: { Authorization: 'Bearer local' },
    maxBytes: SAFE_DOWNLOAD_LIMITS.video,
  });
  assert.equal(ok.buffer.toString(), 'mp4data');
  assert.equal(ok.mimeType, 'video/mp4');

  await assert.rejects(() => safeDownload(`${origin}/to-other`, {
    policy: 'same-origin-or-public',
    allowedOrigin: origin,
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  await assert.rejects(() => safeDownload(`http://127.0.0.1:${(server.address() as AddressInfo).port + 1}/secret`, {
    policy: 'same-origin-or-public',
    allowedOrigin: origin,
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');
});

test('safeDownload enforces Content-Length, streamed byte cap, error cap, idle timeout, and base64 cap', async () => {
  await assert.rejects(() => safeDownload('https://cdn.example/huge.png', {
    policy: 'public-https',
    maxBytes: 4,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response(Buffer.from('123456'), { status: 200, headers: { 'content-length': '6' } }),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.status === 413);

  let streamCancelled = false;
  const overflowStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.enqueue(new Uint8Array([4, 5, 6]));
    },
    cancel() { streamCancelled = true; },
  });
  await assert.rejects(() => readStreamWithLimit(overflowStream, 4, 5_000), (err: unknown) =>
    err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE');
  assert.equal(streamCancelled, true);

  // Error bodies are truncated cleanly to errorMaxBytes.
  await assert.rejects(() => safeDownload('https://cdn.example/err', {
    policy: 'public-https',
    errorMaxBytes: 5,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response('abcdefghij', { status: 500 }),
  }), (err: unknown) =>
    err instanceof SafeDownloadError && err.code === 'HTTP_ERROR' && err.status === 500 && err.safeDetail === 'abcde');

  const stalled = new ReadableStream<Uint8Array>({ start() {} });
  await assert.rejects(() => readStreamWithLimit(stalled, 1024, 30), (err: unknown) =>
    err instanceof SafeDownloadError && err.code === 'DOWNLOAD_TIMEOUT');

  assert.equal(decodeBoundedBase64(Buffer.from('hi').toString('base64'), 2).toString(), 'hi');
  assert.throws(() => decodeBoundedBase64(Buffer.from('hello').toString('base64'), 3), (err: unknown) =>
    err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE');
});

test('real undici dispatchers work with native fetch and prevent NO_PROXY fallback', async (t) => {
  const seenHosts: string[] = [];
  const target = http.createServer((req, res) => {
    seenHosts.push(req.headers.host ?? '');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('pinned-ok');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => target.close(() => resolve())));
  const targetPort = (target.address() as AddressInfo).port;

  // Real Dispatcher1Wrapper(new Agent({ connect: { lookup } })) against native fetch().
  const pinned = await createPinnedDispatcher('127.0.0.1', 4);
  try {
    const res = await fetch(`http://pinned.invalid:${targetPort}/ok`, { dispatcher: pinned } as RequestInit & { dispatcher: unknown });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'pinned-ok');
    assert.equal(seenHosts[0], `pinned.invalid:${targetPort}`);
  } finally {
    await pinned.close();
  }

  // Real ProxyAgent always hits the proxy even when NO_PROXY matches the target host.
  const proxiedUrls: string[] = [];
  const proxy = http.createServer((req, res) => {
    proxiedUrls.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('proxy-ok');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const proxyUri = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  const packagedUndici = { default: await import('undici') };
  assert.equal(typeof packagedUndici.default.ProxyAgent, 'function');
  assert.equal(resolveUndiciNamespace(packagedUndici).ProxyAgent, packagedUndici.default.ProxyAgent);
  assert.throws(() => resolveUndiciNamespace({ default: {} as typeof packagedUndici.default }), /Media download transport is unavailable/);

  const proxyDisp = await createProxyDispatcher(proxyUri);
  try {
    const res = await fetch('http://proxy-target.invalid/img.png', { dispatcher: proxyDisp } as RequestInit & { dispatcher: unknown });
    assert.equal(await res.text(), 'proxy-ok');
  } finally {
    await proxyDisp.close();
  }
  const endToEnd = await safeDownload('http://proxy-target.invalid/e2e.png', {
    policy: 'public-http-or-https',
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUri },
  });
  assert.equal(endToEnd.buffer.toString(), 'proxy-ok');
  assert.deepEqual(proxiedUrls, ['http://proxy-target.invalid/img.png', 'http://proxy-target.invalid/e2e.png']);
});

test('safeDownload blocks external-to-local redirect pivots, malformed Location, and pre-body timeouts', async () => {
  const localOrigin = 'http://127.0.0.1:41730';
  // External -> local pivot must be blocked.
  await assert.rejects(() => safeDownload('https://attacker.example/out.mp4', {
    policy: 'same-origin-or-public',
    allowedOrigin: localOrigin,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response(null, { status: 302, headers: { location: `${localOrigin}/api/settings` } }),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  // Local -> external -> local pivot must also be blocked.
  let step = 0;
  await assert.rejects(() => safeDownload(`${localOrigin}/start`, {
    policy: 'same-origin-or-public',
    allowedOrigin: localOrigin,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => {
      step += 1;
      return new Response(null, {
        status: 302,
        headers: { location: step === 1 ? 'https://external.example/mid' : `${localOrigin}/api/settings` },
      });
    },
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  // Malformed Location maps to SafeDownloadError('UNSAFE_URL'), not raw TypeError.
  await assert.rejects(() => safeDownload('https://cdn.example/bad-loc', {
    policy: 'public-https',
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  // Pre-body idleMs bounds both DNS lookup and response-header wait.
  await assert.rejects(() => safeDownload('https://slow-dns.example/file', {
    policy: 'public-https',
    idleMs: 30,
    resolve: () => new Promise(() => {}),
    request: async () => new Response('never'),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'DOWNLOAD_TIMEOUT' && err.status === 504);

  await assert.rejects(() => safeDownload('https://slow-headers.example/file', {
    policy: 'public-https',
    idleMs: 30,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: (_u, init) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason))),
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'DOWNLOAD_TIMEOUT' && err.status === 504);
});

test('downloadMediaOutput enforces SSRF/base64 limits and amrFetch always strips Authorization cross-origin', async (t) => {
  await assert.rejects(
    () => downloadMediaOutput('http://100.100.100.200/latest/meta-data/'),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL',
  );
  await assert.rejects(
    () => downloadMediaOutput(`data:image/png;base64,${Buffer.alloc(16).toString('base64')}`, { maxBytes: 4 }),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE',
  );

  // Non-prod origin (no traceparent) must still handle redirects manually and drop Authorization off-origin.
  const seenAuth: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'manual');
    seenAuth.push(new Headers(init?.headers).get('authorization'));
    if (String(input).includes('start')) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example/final.mp4' } });
    }
    return new Response('video', { status: 200 });
  });
  const res = await amrFetch('https://nonprod.example.invalid/start', {
    headers: { Authorization: 'Bearer secret-token' },
  });
  assert.equal(await res.text(), 'video');
  assert.deepEqual(seenAuth, ['Bearer secret-token', null]);
});

test('safeDownload falls back to proxyOptions snapshot and proxies remote same-origin endpoints', async (t) => {
  const proxiedUrls: string[] = [];
  const proxy = http.createServer((req, res) => {
    proxiedUrls.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('via-proxy');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const proxyUri = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  const localTarget = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('via-local');
  });
  await new Promise<void>((resolve) => localTarget.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => localTarget.close(() => resolve())));
  const localOrigin = `http://127.0.0.1:${(localTarget.address() as AddressInfo).port}`;

  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUri, HTTPS_PROXY: proxyUri });
  t.after(() => configureCompatibleProxy({}));

  // Omitted opts.env inherits the proxyOptions snapshot.
  const viaSnapshot = await safeDownload('http://snapshot-proxy.invalid/a.png', {
    policy: 'public-http-or-https',
  });
  assert.equal(viaSnapshot.buffer.toString(), 'via-proxy');

  // Explicit opts.env (even empty) overrides the proxyOptions snapshot.
  await assert.rejects(() => safeDownload('http://snapshot-bypass.invalid/b.png', {
    policy: 'public-http-or-https',
    env: {},
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL');

  // Remote same-origin endpoint still traverses the proxy; loopback same-origin bypasses it.
  const remoteSameOrigin = await safeDownload('http://partner.invalid/img.png', {
    policy: 'same-origin-or-public',
    allowedOrigin: 'http://partner.invalid',
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUri },
  });
  assert.equal(remoteSameOrigin.buffer.toString(), 'via-proxy');

  const localSameOrigin = await safeDownload(`${localOrigin}/img.png`, {
    policy: 'same-origin-or-public',
    allowedOrigin: localOrigin,
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUri },
  });
  assert.equal(localSameOrigin.buffer.toString(), 'via-local');
  assert.deepEqual(proxiedUrls, ['http://snapshot-proxy.invalid/a.png', 'http://partner.invalid/img.png']);
});

test('fetchAtlasCloudModels forwards custom HTTPS baseUrl to readAtlasSchema and safeDownloadMediaOutput uses modality caps', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const customBase = 'https://custom-atlas.example';
  let sawSchemaFetch = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${customBase}/api/v1/models`) {
      return Response.json({
        data: [{
          model: 'acme/custom-tts',
          type: 'audio',
          categories: ['TEXT-TO-SPEECH'],
          schema: `${customBase}/schemas/custom-tts.json`,
        }],
      });
    }
    if (url === `${customBase}/schemas/custom-tts.json`) {
      sawSchemaFetch = true;
      return Response.json({ properties: { voice: { type: 'string', enum: ['aria', 'nova'] } } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  const models = await fetchAtlasCloudModels({ baseUrl: customBase, forceRefresh: true });
  const tts = models.find((m) => m.id === 'acme/custom-tts');
  assert.equal(sawSchemaFetch, true);
  assert.deepEqual(tts?.capabilities?.voices, ['aria', 'nova']);

  // Default modality byte limits apply to data: and raw base64 payloads without explicit maxBytes.
  const overImage = 'A'.repeat(Math.ceil(((SAFE_DOWNLOAD_LIMITS.image + 1) * 4) / 3));
  await assert.rejects(
    () => safeDownloadMediaOutput(`data:image/png;base64,${overImage}`),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.message.includes(String(SAFE_DOWNLOAD_LIMITS.image)),
  );
  await assert.rejects(
    () => safeDownloadMediaOutput(overImage),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.message.includes(String(SAFE_DOWNLOAD_LIMITS.image)),
  );
  const overAudio = 'A'.repeat(Math.ceil(((SAFE_DOWNLOAD_LIMITS.audio + 1) * 4) / 3));
  await assert.rejects(
    () => safeDownloadMediaOutput(`data:audio/mpeg;base64,${overAudio}`),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.message.includes(String(SAFE_DOWNLOAD_LIMITS.audio)),
  );
});
