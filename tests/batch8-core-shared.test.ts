import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { resolveIsolatedDesktopHome } from '../server/config-path.ts';
import { guardApiRequests } from '../server/request-guard.ts';
import { resolvePricingPrismEnv } from '../shared/prism-pricing.ts';

test('guardApiRequests accepts empty-body POST for image-orders recover while keeping guards', async () => {
  const app = new Hono();
  app.use('/api/*', guardApiRequests(false));
  app.post('/api/projects/:id/image-orders/:orderId/recover', (c) =>
    c.json({ ok: true, id: c.req.param('id'), orderId: c.req.param('orderId') }),
  );

  const origin = 'http://127.0.0.1:4321';
  const url = `${origin}/api/projects/p1/image-orders/ord-1/recover`;
  const peer = { incoming: { httpVersionMajor: 1, socket: { localPort: 4321, remoteAddress: '127.0.0.1' } } };

  const emptyPost = await app.request(
    url,
    {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', origin },
    },
    peer,
  );
  assert.equal(emptyPost.status, 200);
  assert.deepEqual(await emptyPost.json(), { ok: true, id: 'p1', orderId: 'ord-1' });

  const jsonPost = await app.request(
    url,
    {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', origin, 'content-type': 'application/json' },
      body: '{}',
    },
    peer,
  );
  assert.equal(jsonPost.status, 200);

  const untypedBody = await app.request(
    url,
    {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', origin, 'content-length': '2' },
      body: new Uint8Array([123, 125]),
    },
    peer,
  );
  assert.equal(untypedBody.status, 415);

  const chunkedUntypedBody = await app.request(
    url,
    {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', origin, 'transfer-encoding': 'chunked' },
      body: new Uint8Array([123, 125]),
    },
    peer,
  );
  assert.equal(chunkedUntypedBody.status, 415);

  const foreignOrigin = await app.request(
    url,
    {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', origin: 'https://other.example' },
    },
    peer,
  );
  assert.equal(foreignOrigin.status, 403);
});

test('resolveIsolatedDesktopHome falls back to os.homedir() for empty or whitespace HOME/USERPROFILE', () => {
  const expected = path.join(os.homedir(), '.opentv', 'desktop-candidate', 'prod');
  const relative = path.join('.opentv', 'desktop-candidate', 'prod');

  for (const env of [
    { HOME: '   ', USERPROFILE: '' },
    { HOME: '', USERPROFILE: '   ' },
    { HOME: '\t\n', USERPROFILE: '\t ' },
  ]) {
    const resolved = resolveIsolatedDesktopHome({ testChannel: true }, undefined, env);
    assert.equal(resolved, expected);
    assert.equal(path.isAbsolute(resolved ?? ''), true);
    assert.notEqual(resolved, relative);
  }

  const customBase = path.join(os.tmpdir(), 'opentv-custom-home');
  const platformKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const customEnv = { [platformKey]: `  ${customBase}  ` };
  assert.equal(
    resolveIsolatedDesktopHome({ testChannel: true }, undefined, customEnv),
    path.join(customBase, '.opentv', 'desktop-candidate', 'prod'),
  );
});

test('resolvePricingPrismEnv handles missing globalThis.process without ReferenceError', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  assert.ok(descriptor, 'expected globalThis.process descriptor');
  assert.equal(descriptor.configurable, true, 'expected globalThis.process to be configurable');

  let defaultResult: string;
  let offResult: string;
  let devResult: string;
  try {
    Object.defineProperty(globalThis, 'process', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    defaultResult = resolvePricingPrismEnv();
    offResult = resolvePricingPrismEnv('off');
    devResult = resolvePricingPrismEnv('dev');
  } finally {
    Object.defineProperty(globalThis, 'process', descriptor);
  }

  assert.equal(defaultResult, 'prod');
  assert.equal(offResult, 'off');
  assert.equal(devResult, 'dev');
});
