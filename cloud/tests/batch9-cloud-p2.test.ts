import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import test from 'node:test';
import tls from 'node:tls';
import type { AssetItem } from '../../shared/types.ts';
import { createSmtpSender } from '../auth/smtp.ts';
import {
  decimalCnyToMicroCeil,
  InvalidQuoteInputError,
  quoteOperation,
  type TariffTable,
} from '../billing/quote.ts';
import { CloudConfigError, loadCloudConfig } from '../config.ts';
import type { PgPool } from '../db.ts';
import { PgS3AssetStorage } from '../storage/asset-storage.ts';
import type { S3Client } from '../storage/s3-client.ts';

function makeAssetItem(rel: string): AssetItem {
  return {
    id: 'asset-b9',
    projectId: 'p1',
    projectName: 'P1',
    relativePath: rel,
    url: '',
    name: 'file.bin',
    kind: 'other',
    mimeType: 'application/octet-stream',
    sizeBytes: 4,
    source: 'uploaded',
    createdAt: new Date().toISOString(),
  };
}

function makeBaseEnv() {
  return {
    DATABASE_URL: 'postgresql://opentv:pw@127.0.0.1:5432/opentv_cloud',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
  };
}

test('billing quote throws typed InvalidQuoteInputError for malformed decimals and multipliers', () => {
  for (const badDecimal of ['', '   ', '-1', 'abc', '1.2.3', 'NaN', '1e5', '.5', '1.']) {
    assert.throws(
      () => decimalCnyToMicroCeil(badDecimal),
      (err: unknown) => err instanceof InvalidQuoteInputError && err.status === 400 && err.code === 'INVALID_QUOTE_INPUT',
      `Expected InvalidQuoteInputError for decimal=${JSON.stringify(badDecimal)}`,
    );
  }

  assert.throws(
    () => quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '-0.5' }),
    (err: unknown) => err instanceof InvalidQuoteInputError && err.status === 400 && err.code === 'INVALID_QUOTE_INPUT',
  );

  const badTable: TariffTable = {
    version: 'test-bad-mult',
    currency: 'CNY',
    models: {
      'lf/bad-image': {
        modality: 'image',
        unit: 'image',
        baseCnyPerUnit: '0.5',
        resolutionMultipliers: { '2K': 'not-a-number' },
      },
      'lf/bad-video': {
        modality: 'video',
        unit: 'second',
        baseCnyPerUnit: '0.5',
        resolutionMultipliers: { '1080P': '-2' },
      },
    },
  };

  assert.throws(
    () => quoteOperation({ modelId: 'lf/bad-image', modality: 'image', resolution: '2K' }, badTable),
    (err: unknown) => err instanceof InvalidQuoteInputError && err.status === 400 && err.code === 'INVALID_QUOTE_INPUT',
  );
  assert.throws(
    () => quoteOperation({ modelId: 'lf/bad-video', modality: 'video', resolution: '1080P', durationSec: 3 }, badTable),
    (err: unknown) => err instanceof InvalidQuoteInputError && err.status === 400 && err.code === 'INVALID_QUOTE_INPUT',
  );
});

test('PgS3AssetStorage.putAssetFile rejects traversal and invalid object key inputs before I/O', async () => {
  let poolCalls = 0;
  let s3Calls = 0;
  const fakePool = {
    query: async () => {
      poolCalls += 1;
      throw new Error('pool must not be called for invalid key');
    },
    connect: async () => {
      poolCalls += 1;
      throw new Error('pool must not be called for invalid key');
    },
  } as unknown as PgPool;
  const fakeS3 = {
    putObjectFile: async () => {
      s3Calls += 1;
      throw new Error('s3 must not be called for invalid key');
    },
  } as unknown as S3Client;

  const storage = new PgS3AssetStorage({
    pool: fakePool,
    s3: fakeS3,
    workspaceId: 'ws_b9',
    redirectReadsEnabled: () => false,
  });

  const invalidRels = [
    '',
    'assets/',
    '..',
    'assets/..',
    '../secret.bin',
    'assets/../secret.bin',
    'assets/images/../evil.bin',
    '.',
    'assets/.',
    './a.bin',
    'assets/images/./a.bin',
    '/leading.bin',
    'assets//double.bin',
    'assets/trailing/',
    'assets\\win\\path.bin',
    'assets/null\0byte.bin',
    'assets/ctrl\r\n.bin',
    'assets/tab\t.bin',
    'assets/del\x7f.bin',
  ];

  for (const rel of invalidRels) {
    await assert.rejects(
      () => storage.putAssetFile({
        projectId: 'p1',
        rel,
        sourcePath: '/nonexistent/should-not-be-read.bin',
        item: makeAssetItem(rel),
      }),
      /Invalid asset relative path/,
      `Expected rejection for rel=${JSON.stringify(rel)}`,
    );
  }

  for (const badProjectId of ['', '.', '..', 'p/evil', 'p\\evil', 'p\0', 'p\n']) {
    await assert.rejects(
      () => storage.putAssetFile({
        projectId: badProjectId,
        rel: 'assets/files/ok.bin',
        sourcePath: '/nonexistent/should-not-be-read.bin',
        item: makeAssetItem('assets/files/ok.bin'),
      }),
      /Invalid project id/,
      `Expected rejection for projectId=${JSON.stringify(badProjectId)}`,
    );
  }

  for (const badWorkspaceId of ['', '.', '..', 'ws/evil', 'ws\\evil', 'ws\0', 'ws\r']) {
    const badStorage = new PgS3AssetStorage({
      pool: fakePool,
      s3: fakeS3,
      workspaceId: badWorkspaceId,
      redirectReadsEnabled: () => false,
    });
    await assert.rejects(
      () => badStorage.putAssetFile({
        projectId: 'p1',
        rel: 'assets/files/ok.bin',
        sourcePath: '/nonexistent/should-not-be-read.bin',
        item: makeAssetItem('assets/files/ok.bin'),
      }),
      /Invalid workspace id/,
      `Expected rejection for workspaceId=${JSON.stringify(badWorkspaceId)}`,
    );
  }

  // Filenames containing literal double dots (not a '..' segment) pass validation and reach file hashing.
  await assert.rejects(
    () => storage.putAssetFile({
      projectId: 'p1',
      rel: 'assets/files/frame..01.bin',
      sourcePath: '/nonexistent/must-reach-stat.bin',
      item: makeAssetItem('assets/files/frame..01.bin'),
    }),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
  );

  assert.equal(poolCalls, 0);
  assert.equal(s3Calls, 0);
});

test('createSmtpSender rejects cleanly on STARTTLS handshake errors without unhandled socket error', async (t) => {
  const server = net.createServer((sock) => {
    let buffer = '';
    let startTlsSent = false;
    sock.write('220 mock.smtp ESMTP ready\r\n');
    sock.on('data', (chunk) => {
      if (startTlsSent) {
        // Respond to TLS ClientHello with non-TLS bytes to trigger a real OpenSSL handshake error.
        sock.write('NOT_A_VALID_TLS_SERVER_HELLO\r\n');
        return;
      }
      buffer += chunk.toString('utf8');
      if (buffer.includes('STARTTLS\r\n')) {
        startTlsSent = true;
        sock.write('220 Ready to start TLS\r\n');
        buffer = '';
      } else if (buffer.includes('EHLO ')) {
        sock.write('250-STARTTLS\r\n250 OK\r\n');
        buffer = '';
      }
    });
    // fail-open: ignore peer reset during simulated failed handshake.
    sock.on('error', () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const origConnect = net.connect;
  t.mock.method(net, 'connect', (...args: unknown[]) => {
    const first = args[0] as { host?: string; port?: number };
    if (first?.host === 'mail.example.test') {
      return origConnect(addr.port, '127.0.0.1');
    }
    return Reflect.apply(origConnect, net, args);
  });

  const sender = createSmtpSender({
    host: 'mail.example.test',
    port: addr.port,
    secure: false,
    user: 'user',
    pass: 'pass',
    from: 'noreply@example.test',
  }, 2_000);

  await assert.rejects(
    () => sender({ to: 'dest@example.test', subject: 'Test', text: 'hello' }),
    /SSL|TLS|packet length too long|wrong version/i,
  );
});

test('createSmtpSender handles error emitted on raw socket right after STARTTLS upgrade', async (t) => {
  const server = net.createServer((sock) => {
    let buffer = '';
    sock.write('220 mock.smtp ESMTP ready\r\n');
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('STARTTLS\r\n')) {
        sock.write('220 Ready to start TLS\r\n');
        buffer = '';
      } else if (buffer.includes('EHLO ')) {
        sock.write('250-STARTTLS\r\n250 OK\r\n');
        buffer = '';
      }
    });
    // fail-open: ignore peer reset during simulated socket error.
    sock.on('error', () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const origNetConnect = net.connect;
  const origTlsConnect = tls.connect;
  let capturedRawSocket: net.Socket | undefined;
  let destroyedUpgraded = false;
  let destroyedRaw = false;

  t.mock.method(net, 'connect', (...args: unknown[]) => {
    const first = args[0] as { host?: string };
    if (first?.host === 'mail-raw-err.example.test') {
      const sock = origNetConnect(addr.port, '127.0.0.1');
      capturedRawSocket = sock;
      sock.once('close', () => { destroyedRaw = true; });
      return sock;
    }
    return Reflect.apply(origNetConnect, net, args);
  });

  t.mock.method(tls, 'connect', (...args: unknown[]) => {
    const first = args[0] as { socket?: net.Socket; servername?: string };
    if (first?.servername === 'mail-raw-err.example.test' && first.socket) {
      const upgraded = Reflect.apply(origTlsConnect, tls, args) as tls.TLSSocket;
      const origDestroy = upgraded.destroy.bind(upgraded);
      upgraded.destroy = ((err?: Error) => {
        destroyedUpgraded = true;
        return origDestroy(err);
      }) as typeof upgraded.destroy;
      setImmediate(() => {
        capturedRawSocket?.emit('error', new Error('simulated-raw-socket-error'));
      });
      return upgraded;
    }
    return Reflect.apply(origTlsConnect, tls, args);
  });

  const sender = createSmtpSender({
    host: 'mail-raw-err.example.test',
    port: addr.port,
    secure: false,
    user: 'user',
    pass: 'pass',
    from: 'noreply@example.test',
  }, 2_000);

  await assert.rejects(
    () => sender({ to: 'dest@example.test', subject: 'Test', text: 'hello' }),
    /simulated-raw-socket-error/,
  );
  assert.equal(destroyedUpgraded, true);
  assert.ok(destroyedRaw || capturedRawSocket?.destroyed);
});

test('loadCloudConfig enforces https for non-loopback publicOrigin and strong secrets in production', () => {
  const baseEnv = makeBaseEnv();

  // Non-loopback http:// is rejected even when NODE_ENV is unset or production.
  for (const badOrigin of [
    'http://cloud.example.com',
    'http://127.evil.com:8080',
    'http://localhost.evil.com',
  ]) {
    assert.throws(
      () => loadCloudConfig({ ...baseEnv, OPENTV_PUBLIC_ORIGIN: badOrigin }),
      { name: CloudConfigError.name, message: /https:\/\// },
      `Expected CloudConfigError for origin=${badOrigin}`,
    );
    assert.throws(
      () => loadCloudConfig({
        ...baseEnv,
        NODE_ENV: 'production',
        OPENTV_PUBLIC_ORIGIN: badOrigin,
        OPENTV_OTP_PEPPER: 'p'.repeat(32),
        OPENTV_ADMIN_TOKEN: 'a'.repeat(32),
      }),
      { name: CloudConfigError.name, message: /https:\/\// },
    );
  }

  // Loopback http:// stays allowed both with and without NODE_ENV=production.
  for (const loopbackOrigin of [
    'http://127.0.0.1:41730',
    'http://127.0.0.2:41730',
    'http://localhost:41730',
    'http://[::1]:41730',
    'http://[::ffff:127.0.0.1]:41730',
  ]) {
    assert.ok(loadCloudConfig({ ...baseEnv, OPENTV_PUBLIC_ORIGIN: loopbackOrigin }).publicOrigin);
    assert.ok(loadCloudConfig({
      ...baseEnv,
      NODE_ENV: 'production',
      OPENTV_PUBLIC_ORIGIN: loopbackOrigin,
      OPENTV_OTP_PEPPER: 'p'.repeat(32),
      OPENTV_ADMIN_TOKEN: 'a'.repeat(32),
    }).publicOrigin);
  }

  // Production rejects short otpPepper / adminToken (< 32 chars).
  assert.throws(
    () => loadCloudConfig({
      ...baseEnv,
      NODE_ENV: 'production',
      OPENTV_OTP_PEPPER: 'p'.repeat(31),
      OPENTV_ADMIN_TOKEN: 'a'.repeat(32),
    }),
    { name: CloudConfigError.name, message: /OPENTV_OTP_PEPPER/ },
  );
  assert.throws(
    () => loadCloudConfig({
      ...baseEnv,
      NODE_ENV: 'production',
      OPENTV_OTP_PEPPER: 'p'.repeat(32),
      OPENTV_ADMIN_TOKEN: 'a'.repeat(31),
    }),
    { name: CloudConfigError.name, message: /OPENTV_ADMIN_TOKEN/ },
  );

  // Production accepts 32+ char secrets with https:// publicOrigin.
  const prodCfg = loadCloudConfig({
    ...baseEnv,
    NODE_ENV: 'production',
    OPENTV_OTP_PEPPER: 'p'.repeat(32),
    OPENTV_ADMIN_TOKEN: 'a'.repeat(32),
  });
  assert.equal(prodCfg.publicOrigin, 'https://cloud.example.com');

  // Unset/non-production NODE_ENV keeps existing short-secret test fixtures compatible.
  assert.equal(loadCloudConfig(baseEnv).otpPepper, 'pep');
  assert.equal(loadCloudConfig({ ...baseEnv, NODE_ENV: 'test' }).adminToken, 'adm');
});
