import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { optimizeShareMediaBytes } from '../server/interactive/share-bundle.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { createScopedIngestProxy, RemakeError, upstreamBudget } from '../server/remake/url-ingest.ts';

const execFileAsync = promisify(execFile);

function authHeaderFor(proxyUrl: string): string {
  const parsed = new URL(proxyUrl);
  const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
  return `Basic ${Buffer.from(creds).toString('base64')}`;
}

async function rawProxyExchange(
  port: number,
  requestHead: string,
  extraBytes?: Buffer,
): Promise<{ head: string; body: Buffer; full: Buffer }> {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('error', err => {
      // Aborted tunnels may reset after transmitting partial data.
      if (chunks.length > 0) {
        const full = Buffer.concat(chunks);
        const sep = full.indexOf('\r\n\r\n');
        resolve({
          head: sep >= 0 ? full.subarray(0, sep).toString('latin1') : full.toString('latin1'),
          body: sep >= 0 ? full.subarray(sep + 4) : Buffer.alloc(0),
          full,
        });
        return;
      }
      reject(err);
    });
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('end', () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf('\r\n\r\n');
      resolve({
        head: sep >= 0 ? full.subarray(0, sep).toString('latin1') : full.toString('latin1'),
        body: sep >= 0 ? full.subarray(sep + 4) : Buffer.alloc(0),
        full,
      });
    });
    socket.on('connect', () => {
      socket.write(requestHead);
      if (extraBytes?.length) socket.write(extraBytes);
    });
  });
}

async function makeSpyFfmpeg(dir: string) {
  const logFile = path.join(dir, 'ffmpeg-invocations.log');
  const script = path.join(dir, 'spy-ffmpeg.sh');
  await writeFile(
    script,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${logFile}"\nexit 1\n`,
    'utf8',
  );
  await chmod(script, 0o755);
  return {
    script,
    async readArgs(): Promise<string[] | null> {
      try {
        const text = await readFile(logFile, 'utf8');
        return text.trimEnd().split('\n');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async reset() {
      await rm(logFile, { force: true });
    },
  };
}

test('optimizeShareMediaBytes skips FFmpeg for disguised playlists and mismatched magic bytes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b1b-share-'));
  try {
    const spy = await makeSpyFfmpeg(dir);
    const secretFile = path.join(dir, 'secret.txt');
    await writeFile(secretFile, 'TOP_SECRET', 'utf8');

    const cases = [
      {
        name: 'png-extm3u',
        mime: 'image/png',
        bytes: Buffer.from(`#EXTM3U\n#EXTINF:1,\n${secretFile}\n`.padEnd(320_000, ' ')),
      },
      {
        name: 'png-ffconcat',
        mime: 'image/png',
        bytes: Buffer.from(`ffconcat version 1.0\nfile '${secretFile}'\n`.padEnd(320_000, ' ')),
      },
      {
        name: 'jpeg-ffconcat',
        mime: 'image/jpeg',
        bytes: Buffer.from(`ffconcat version 1.0\nfile '${secretFile}'\n`.padEnd(320_000, ' ')),
      },
      {
        name: 'video-extm3u',
        mime: 'video/mp4',
        bytes: Buffer.from(`#EXTM3U\n${secretFile}\n`.padEnd(1_600_000, ' ')),
      },
      {
        name: 'png-with-jpeg-magic',
        mime: 'image/png',
        bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(320_000)]),
      },
      {
        name: 'jpeg-with-png-magic',
        mime: 'image/jpeg',
        bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(320_000)]),
      },
      {
        name: 'video-with-png-magic',
        mime: 'video/mp4',
        bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1_600_000)]),
      },
    ];

    for (const item of cases) {
      await spy.reset();
      const result = await optimizeShareMediaBytes(spy.script, { mime: item.mime, bytes: item.bytes });
      assert.equal(result.optimizedVideo, false, item.name);
      assert.equal(result.mime, item.mime, item.name);
      assert.equal(result.bytes, item.bytes, item.name);
      assert.equal(await spy.readArgs(), null, `FFmpeg must not run for ${item.name}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('optimizeShareMediaBytes passes strict -nostdin -protocol_whitelist file -format_whitelist flags and container extension', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b1b-argv-'));
  try {
    const spy = await makeSpyFfmpeg(dir);
    const checks = [
      {
        mime: 'image/png',
        bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(310_000)]),
        expectedWhitelist: 'png_pipe',
        expectedDemuxer: 'png_pipe',
        expectedExt: '.png',
      },
      {
        mime: 'image/jpeg',
        bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(310_000)]),
        expectedWhitelist: 'jpeg_pipe',
        expectedDemuxer: 'jpeg_pipe',
        expectedExt: '.jpg',
      },
      {
        mime: 'video/mp4',
        bytes: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(1_550_000)]),
        expectedWhitelist: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi',
        expectedDemuxer: null,
        expectedExt: '.mp4',
      },
      {
        mime: 'video/webm',
        bytes: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(1_550_000)]),
        expectedWhitelist: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi',
        expectedDemuxer: null,
        expectedExt: '.webm',
      },
      {
        mime: 'video/avi',
        bytes: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI '), Buffer.alloc(1_550_000)]),
        expectedWhitelist: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi',
        expectedDemuxer: null,
        expectedExt: '.avi',
      },
    ];

    for (const check of checks) {
      await spy.reset();
      await optimizeShareMediaBytes(spy.script, { mime: check.mime, bytes: check.bytes });
      const args = await spy.readArgs();
      assert.ok(args, `expected FFmpeg call for ${check.mime}`);
      const inputIdx = args.indexOf('-i');
      const nostdinIdx = args.indexOf('-nostdin');
      const protoIdx = args.indexOf('-protocol_whitelist');
      const fmtIdx = args.indexOf('-format_whitelist');
      assert.ok(inputIdx > 0, check.mime);
      assert.ok(nostdinIdx >= 0 && nostdinIdx < inputIdx, check.mime);
      assert.ok(protoIdx >= 0 && protoIdx + 1 < inputIdx && args[protoIdx + 1] === 'file', check.mime);
      assert.ok(fmtIdx >= 0 && fmtIdx + 1 < inputIdx && args[fmtIdx + 1] === check.expectedWhitelist, check.mime);
      assert.ok(args[inputIdx + 1].endsWith(check.expectedExt), `expected ${check.expectedExt}, got ${args[inputIdx + 1]}`);
      if (check.expectedDemuxer) {
        const demuxIdx = args.indexOf('-f');
        assert.ok(demuxIdx >= 0 && demuxIdx + 1 < inputIdx && args[demuxIdx + 1] === check.expectedDemuxer, check.mime);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('optimizeShareMediaBytes still transcodes valid PNG and MP4 with real FFmpeg when available', async (t) => {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    t.skip('ffmpeg not installed');
    return;
  }
  const { stdout: encoders } = await execFileAsync(ffmpeg, ['-hide_banner', '-encoders']);
  const hasLibwebp = /\blibwebp\b/.test(encoders);
  const hasLibx264 = /\blibx264\b/.test(encoders);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b1b-real-'));
  try {
    const pngPath = path.join(dir, 'sample.png');
    await execFileAsync(ffmpeg, [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'nullsrc=s=640x640:d=1,noise=alls=80:allf=t+u',
      '-frames:v', '1', pngPath,
    ]);
    // Verify the strict png_pipe whitelist accepts genuine PNG bytes on this FFmpeg build.
    await execFileAsync(ffmpeg, [
      '-nostdin', '-v', 'error',
      '-protocol_whitelist', 'file', '-format_whitelist', 'png_pipe', '-f', 'png_pipe',
      '-i', pngPath, '-frames:v', '1', '-f', 'null', '-',
    ]);
    const pngBytes = await readFile(pngPath);
    assert.ok(pngBytes.length >= 300_000, `expected PNG >= 300KB, got ${pngBytes.length}`);
    const optimizedPng = await optimizeShareMediaBytes(ffmpeg, { mime: 'image/png', bytes: pngBytes });
    if (hasLibwebp) {
      assert.equal(optimizedPng.mime, 'image/webp');
      assert.equal(optimizedPng.optimizedVideo, false);
      assert.ok(optimizedPng.bytes.length < pngBytes.length);
    } else {
      assert.equal(optimizedPng.mime, 'image/png');
      assert.equal(optimizedPng.optimizedVideo, false);
      assert.equal(optimizedPng.bytes, pngBytes);
    }

    if (hasLibx264) {
      const mp4Path = path.join(dir, 'sample.mp4');
      await execFileAsync(ffmpeg, [
        '-nostdin', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'nullsrc=s=640x480:r=24:d=1,noise=alls=90:allf=t+u',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv420p', mp4Path,
      ]);
      const mp4Bytes = await readFile(mp4Path);
      assert.ok(mp4Bytes.length >= 1_500_000, `expected MP4 >= 1.5MB, got ${mp4Bytes.length}`);
      const optimizedMp4 = await optimizeShareMediaBytes(ffmpeg, { mime: 'video/mp4', bytes: mp4Bytes });
      assert.equal(optimizedMp4.mime, 'video/mp4');
      assert.equal(optimizedMp4.optimizedVideo, true);
      assert.ok(optimizedMp4.bytes.length < mp4Bytes.length);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createScopedIngestProxy enforces Basic auth, strict ports 80/443, header stripping, and upload budgets', async (t) => {
  const seenHttp: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const upstreamHttp = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seenHttp.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' });
      res.end('ok-http');
    });
  });
  await new Promise<void>(resolve => upstreamHttp.listen(0, '127.0.0.1', resolve));
  const upstreamHttpAddr = upstreamHttp.address();
  assert.ok(upstreamHttpAddr && typeof upstreamHttpAddr === 'object');

  const seenTunnel: Buffer[] = [];
  const upstreamTcp = net.createServer(socket => {
    socket.on('data', chunk => {
      seenTunnel.push(chunk);
      socket.write(chunk);
    });
  });
  await new Promise<void>(resolve => upstreamTcp.listen(0, '127.0.0.1', resolve));
  const upstreamTcpAddr = upstreamTcp.address();
  assert.ok(upstreamTcpAddr && typeof upstreamTcpAddr === 'object');

  let httpRequestCalls = 0;
  let netConnectCalls = 0;
  const origHttpRequest = http.request.bind(http);
  t.mock.method(http, 'request', ((options: http.RequestOptions | string | URL, callback?: (res: http.IncomingMessage) => void) => {
    if (options && typeof options === 'object' && 'host' in options && options.host === '203.0.113.10') {
      httpRequestCalls++;
      assert.equal(options.port, 80);
      return origHttpRequest({ ...options, host: '127.0.0.1', port: upstreamHttpAddr.port }, callback);
    }
    return origHttpRequest(options as http.RequestOptions, callback);
  }) as typeof http.request);

  const origNetConnect = net.connect.bind(net);
  t.mock.method(net, 'connect', ((...args: unknown[]) => {
    if (args[0] === 443 && args[1] === '203.0.113.20') {
      netConnectCalls++;
      return origNetConnect(upstreamTcpAddr.port, '127.0.0.1', args[2] as () => void);
    }
    return origNetConnect(...(args as Parameters<typeof net.connect>));
  }) as typeof net.connect);

  const controller = new AbortController();
  const meter = upstreamBudget(controller, () => undefined, 50);
  const proxy = await createScopedIngestProxy({
    signal: controller.signal,
    meter,
    resolveTarget: async raw => {
      const url = new URL(raw);
      return { url, address: url.protocol === 'https:' ? '203.0.113.20' : '203.0.113.10' };
    },
  });
  const validAuth = authHeaderFor(proxy.proxyUrl);
  const wrongAuth = `Basic ${Buffer.from('opentv:wrong-token').toString('base64')}`;

  try {
    // Tokens are random per proxy instance.
    const second = await createScopedIngestProxy({ signal: new AbortController().signal, meter });
    try {
      assert.notEqual(second.proxyUrl, proxy.proxyUrl);
    } finally {
      second.close();
    }

    // 1. Missing / wrong auth rejected with 407 on HTTP and CONNECT.
    const unauthHttp = await rawProxyExchange(
      proxy.port,
      'GET http://example.test/video.mp4 HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n',
    );
    assert.match(unauthHttp.head, /^HTTP\/1\.1 407 /);
    assert.match(unauthHttp.head, /proxy-authenticate: Basic realm="opentv"/i);

    const wrongHttp = await rawProxyExchange(
      proxy.port,
      `GET http://example.test/video.mp4 HTTP/1.1\r\nHost: example.test\r\nProxy-Authorization: ${wrongAuth}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(wrongHttp.head, /^HTTP\/1\.1 407 /);

    const unauthConnect = await rawProxyExchange(
      proxy.port,
      'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n',
    );
    assert.match(unauthConnect.head, /^HTTP\/1\.1 407 /);
    assert.match(unauthConnect.head, /proxy-authenticate: Basic realm="opentv"/i);

    const wrongConnect = await rawProxyExchange(
      proxy.port,
      `CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nProxy-Authorization: ${wrongAuth}\r\n\r\n`,
    );
    assert.match(wrongConnect.head, /^HTTP\/1\.1 407 /);

    // 2. Non-80 HTTP and non-443 CONNECT ports rejected even with valid auth.
    const badHttpPort = await rawProxyExchange(
      proxy.port,
      `GET http://example.test:8080/video.mp4 HTTP/1.1\r\nHost: example.test:8080\r\nProxy-Authorization: ${validAuth}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(badHttpPort.head, /^HTTP\/1\.1 403 /);

    for (const target of ['example.test:22', 'example.test:80', 'example.test:8443', 'example.test:443/path']) {
      const badConnect = await rawProxyExchange(
        proxy.port,
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${validAuth}\r\n\r\n`,
      );
      assert.equal(badConnect.full.length, 0, `expected closed socket for ${target}`);
    }
    assert.equal(httpRequestCalls, 0);
    assert.equal(netConnectCalls, 0);

    // 3. Valid HTTP request forwards on port 80 and strips proxy-authorization.
    const okHttp = await rawProxyExchange(
      proxy.port,
      `POST http://example.test/upload HTTP/1.1\r\nHost: example.test\r\nProxy-Authorization: ${validAuth}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`,
    );
    assert.match(okHttp.head, /^HTTP\/1\.1 200 /);
    assert.equal(okHttp.body.toString('utf8'), 'ok-http');
    assert.equal(seenHttp.length, 1);
    assert.equal(seenHttp[0].headers['proxy-authorization'], undefined);
    assert.equal(seenHttp[0].body, 'hello');

    // 4. Valid CONNECT tunnel meters early head bytes and echoes back within budget.
    const echoReply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(proxy.port, '127.0.0.1');
      let buf = '';
      socket.on('error', reject);
      socket.on('data', chunk => {
        buf += chunk.toString('latin1');
        if (buf.includes('ping')) {
          socket.end();
          resolve(buf);
        }
      });
      socket.on('connect', () => {
        socket.write(`CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nProxy-Authorization: ${validAuth}\r\n\r\nping`);
      });
    });
    assert.match(echoReply, /^HTTP\/1\.1 200 Connection Established\r\n\r\nping$/);
    assert.equal(Buffer.concat(seenTunnel).toString('utf8'), 'ping');

    // 5. HTTP upload exceeding remaining budget aborts with 413 MEDIA_TOO_LARGE.
    const bigUpload = 'X'.repeat(60);
    await rawProxyExchange(
      proxy.port,
      `POST http://example.test/big HTTP/1.1\r\nHost: example.test\r\nProxy-Authorization: ${validAuth}\r\nContent-Length: ${bigUpload.length}\r\nConnection: close\r\n\r\n${bigUpload}`,
    );
    assert.equal(controller.signal.aborted, true);
    assert.ok(controller.signal.reason instanceof RemakeError);
    assert.equal(controller.signal.reason.status, 413);
    assert.equal(controller.signal.reason.code, 'MEDIA_TOO_LARGE');

    // 6. CONNECT early head exceeding budget aborts before forwarding bytes upstream.
    const connectController = new AbortController();
    const connectMeter = upstreamBudget(connectController, () => undefined, 8);
    const connectProxy = await createScopedIngestProxy({
      signal: connectController.signal,
      meter: connectMeter,
      resolveTarget: async raw => ({ url: new URL(raw), address: '203.0.113.20' }),
    });
    try {
      const beforeBytes = Buffer.concat(seenTunnel).length;
      const oversisedHead = Buffer.alloc(16, 0x41);
      await rawProxyExchange(
        connectProxy.port,
        `CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nProxy-Authorization: ${authHeaderFor(connectProxy.proxyUrl)}\r\n\r\n`,
        oversisedHead,
      );
      assert.equal(connectController.signal.aborted, true);
      assert.ok(connectController.signal.reason instanceof RemakeError);
      assert.equal(connectController.signal.reason.status, 413);
      assert.equal(Buffer.concat(seenTunnel).length, beforeBytes, 'oversized head must not be forwarded');
    } finally {
      connectProxy.close();
    }
  } finally {
    proxy.close();
    await new Promise<void>(resolve => upstreamHttp.close(() => resolve()));
    await new Promise<void>(resolve => upstreamTcp.close(() => resolve()));
  }
});
