import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { mock, test } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import { createServer } from '../server/index.ts';
import { prepareAiapbotVideoUpscale } from '../server/providers/aiapbot-video-upscale.ts';
import { SafeDownloadError, safeDownloadToFile } from '../server/providers/safe-download.ts';
import { videoOutputFromSuccess } from '../server/providers/aiapbot-video-output.ts';
import { ffmpegMedia } from '../server/media/ffmpeg.ts';

const execFileAsync = promisify(execFile);
const MiB = 1024 * 1024;
const MP4_HEADER = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41', 'latin1');

async function makeTempHome() {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-stream-test-'));
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');
  const homeDir = path.join(root, 'home');
  const opentvHome = path.join(root, 'opentv-home');
  return { root, projectsDir, configPath, homeDir, opentvHome };
}

async function writeSyntheticFile(filePath: string, totalBytes: number, header: Buffer): Promise<void> {
  const chunk = Buffer.alloc(MiB, 0x41);
  await new Promise<void>((resolve, reject) => {
    const stream = createWriteStream(filePath, { mode: 0o600 });
    stream.on('error', reject);
    stream.on('finish', resolve);
    let written = 0;
    const writeNext = () => {
      while (written < totalBytes) {
        let buf: Buffer;
        if (written === 0 && header.length > 0) {
          buf = header.subarray(0, Math.min(header.length, totalBytes));
        } else {
          const left = totalBytes - written;
          buf = left >= chunk.length ? chunk : chunk.subarray(0, left);
        }
        written += buf.length;
        if (!stream.write(buf)) {
          stream.once('drain', writeNext);
          return;
        }
      }
      stream.end();
    };
    writeNext();
  });
}

function sendMultipartStreaming(
  agent: http.Agent,
  port: number,
  urlPath: string,
  filename: string,
  mimeType: string,
  totalBytes: number,
  header: Buffer,
  contentLength?: number,
): Promise<{ status: number; body: string }> {
  const boundary = '----OpenTvStreamBoundary12345';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const chunk = Buffer.alloc(MiB, 0x42);

  return new Promise((resolve, reject) => {
    const req = http.request({
      agent,
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        ...(contentLength !== undefined ? { 'Content-Length': String(contentLength) } : { 'Transfer-Encoding': 'chunked' }),
      },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c) => parts.push(Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', (err) => {
      // Server may finish sending 413 while draining or closing an oversized upload.
      if ((err as NodeJS.ErrnoException).code === 'EPIPE') return;
      reject(err);
    });
    req.write(head);
    let sent = 0;
    const pump = () => {
      if (req.destroyed) return;
      while (sent < totalBytes) {
        let buf: Buffer;
        if (sent === 0 && header.length > 0) {
          buf = header.subarray(0, Math.min(header.length, totalBytes));
        } else {
          const left = totalBytes - sent;
          buf = left >= chunk.length ? chunk : chunk.subarray(0, left);
        }
        sent += buf.length;
        if (!req.write(buf)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end(tail);
    };
    pump();
  });
}

function getKeepAlive(agent: http.Agent, port: number, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      agent,
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'GET',
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c) => parts.push(Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('streaming upload enforces 50 MiB non-video, 200 MiB video, magic sniff, JSON cap, and keep-alive reuse', async (t) => {
  const dirs = await makeTempHome();
  t.mock.property(process, 'env', {
    HOME: dirs.homeDir,
    USERPROFILE: dirs.homeDir,
    CLAUDE_CONFIG_DIR: path.join(dirs.homeDir, '.claude'),
    OPENTV_HOME: dirs.opentvHome,
    OPENTV_CONFIG_PATH: dirs.configPath,
    OPENTV_PROJECTS_DIR: dirs.projectsDir,
    OPENTV_TELEMETRY: '0',
  });
  const handle = await createServer({
    projectsDir: dirs.projectsDir,
    configPath: dirs.configPath,
    enableWatcher: false,
    writeRuntimeState: false,
  });
  const { port } = await handle.listen(0, '127.0.0.1');
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(async () => {
    agent.destroy();
    await handle.close();
    await rm(dirs.root, { recursive: true, force: true });
  });

  const project = await handle.store.createProject({ name: 'Stream Upload Test' });
  const uploadPath = `/api/projects/${project.project.id}/assets?wait=1`;

  // Empty file -> 400
  const emptyRes = await sendMultipartStreaming(agent, port, uploadPath, 'empty.mp4', 'video/mp4', 0, Buffer.alloc(0));
  assert.equal(emptyRes.status, 400);

  // 51 MiB PNG -> 413 + keep-alive reuse
  const png51 = await sendMultipartStreaming(agent, port, uploadPath, 'big.png', 'image/png', 51 * MiB, Buffer.from('\x89PNG\r\n\x1a\n'));
  assert.equal(png51.status, 413);
  const healthAfterPng = await getKeepAlive(agent, port, '/api/health?media=0');
  assert.equal(healthAfterPng.status, 200);

  // Spoofed 51 MiB non-video claiming video/mp4 -> 413
  const spoofed = await sendMultipartStreaming(agent, port, uploadPath, 'fake.mp4', 'video/mp4', 51 * MiB, Buffer.from('PK\x03\x04NOT_A_VIDEO_HEADER'));
  assert.equal(spoofed.status, 413);
  assert.equal((await getKeepAlive(agent, port, '/api/health?media=0')).status, 200);

  // 201 MiB video (chunked, no Content-Length) -> 413 + keep-alive reuse
  const vid201 = await sendMultipartStreaming(agent, port, uploadPath, 'huge.mp4', 'video/mp4', 201 * MiB, MP4_HEADER);
  assert.equal(vid201.status, 413);
  assert.equal((await getKeepAlive(agent, port, '/api/health?media=0')).status, 200);

  // Oversized JSON upload (> 25 MiB) -> 413
  const jsonOversize = await fetch(`http://127.0.0.1:${port}${uploadPath}`, {
    method: 'POST',
    headers: {
      Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filename: 'big.txt', dataBase64: 'A'.repeat(26 * MiB) }),
  });
  assert.equal(jsonOversize.status, 413);

  // Chinese UTF-8 filename preserved via busboy defParamCharset: 'utf8'
  const zhRes = await sendMultipartStreaming(agent, port, uploadPath, '角色图.png', 'image/png', 16, Buffer.from('\x89PNG\r\n\x1a\n'));
  assert.equal(zhRes.status, 201, zhRes.body);
  assert.equal((JSON.parse(zhRes.body) as { asset: { name: string } }).asset.name, '角色图.png');

  // Valid 200 MiB video (chunked, no Content-Length) -> 201 with bounded heap
  const memBefore = process.memoryUsage();
  const vid200 = await sendMultipartStreaming(agent, port, uploadPath, 'ok-200m.mp4', 'video/mp4', 200 * MiB, MP4_HEADER);
  const memAfter = process.memoryUsage();
  assert.equal(vid200.status, 201, vid200.body);
  const parsed = JSON.parse(vid200.body) as { asset: { sizeBytes: number; relativePath: string } };
  assert.equal(parsed.asset.sizeBytes, 200 * MiB);
  const heapDeltaMiB = (memAfter.heapUsed - memBefore.heapUsed) / MiB;
  const externalDeltaMiB = (memAfter.external - memBefore.external) / MiB;
  const arrayBufDeltaMiB = (memAfter.arrayBuffers - memBefore.arrayBuffers) / MiB;
  const rssMiB = memAfter.rss / MiB;
  t.diagnostic(`200 MiB upload metrics: heapDelta=${heapDeltaMiB.toFixed(2)} MiB, externalDelta=${externalDeltaMiB.toFixed(2)} MiB, arrayBufDelta=${arrayBufDeltaMiB.toFixed(2)} MiB, rss=${rssMiB.toFixed(2)} MiB`);
  assert.ok(heapDeltaMiB < 30, `Expected heap delta < 30 MiB for 200 MiB upload, got ${heapDeltaMiB.toFixed(2)} MiB`);
});

test('prepareAiapbotVideoUpscale streams 200 MiB local file via openAsBlob with bounded heap', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-openasblob-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'input-200m.mp4');
  await writeSyntheticFile(filePath, 200 * MiB, MP4_HEADER);

  const enhanceModel = {
    id: 'lf/volcengine-enhance-video-standard',
    modality: 'video' as const,
    displayName: 'Volcengine Video Enhance Standard',
    supportedModes: ['upscale'],
    inputModalities: ['video'],
    resolutions: ['720P', '1080P', '2K', '4K', '6K', '8K'],
    pollBudgetMs: 600_000,
    aliases: [],
  };
  let uploadedBytes = 0;
  let ossHasAuth = false;
  let finalField = '';
  const memBefore = process.memoryUsage();
  const prepared = await prepareAiapbotVideoUpscale(
    enhanceModel,
    {
      apiKey: 'sk-test-stream',
      model: enhanceModel.id,
      mode: 'upscale',
      prompt: '',
      video: filePath,
      resolution: '1080P',
      idempotencyKey: 'stream-upscale-1',
    },
    {
      baseUrl: AIAPBOT_BASE_URL,
      hasCustomRequest: true,
      clock: { now: () => Date.now() },
      signal: AbortSignal.timeout(60_000),
      request: async (url, init) => {
        const href = String(url);
        if (href.includes('/video/assets/presigned')) {
          return Response.json({
            method: 'POST',
            upload_url: 'https://oss.example.com',
            fields: { key: 'k.mp4', policy: 'p' },
            download_url: 'https://oss.example.com/k.mp4',
            max_bytes: 200 * MiB,
          });
        }
        if (href === 'https://oss.example.com' || href === 'https://oss.example.com/') {
          ossHasAuth = new Headers(init?.headers).has('authorization');
          const form = init?.body as FormData;
          const keys = [...form.keys()];
          finalField = keys.at(-1) ?? '';
          const fileEntry = form.get('file') as Blob;
          const reader = fileEntry.stream().getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              uploadedBytes += value.byteLength;
            }
          } finally {
            reader.releaseLock();
          }
          return new Response('', { status: 201 });
        }
        if (href.endsWith('/video/generations')) {
          return Response.json({ request_id: 'job-200m', status: 'queued' });
        }
        throw new Error(`Unexpected URL: ${href}`);
      },
    },
  );
  const taskId = await prepared.submit();
  const memAfter = process.memoryUsage();
  const heapDeltaMiB = (memAfter.heapUsed - memBefore.heapUsed) / MiB;
  t.diagnostic(`200 MiB openAsBlob metrics: uploaded=${uploadedBytes}, heapDelta=${heapDeltaMiB.toFixed(2)} MiB, rss=${(memAfter.rss / MiB).toFixed(2)} MiB`);
  assert.equal(taskId, 'job-200m');
  assert.equal(uploadedBytes, 200 * MiB);
  assert.equal(ossHasAuth, false);
  assert.equal(finalField, 'file');
  assert.ok(heapDeltaMiB < 30, `Expected heap delta < 30 MiB for openAsBlob upload, got ${heapDeltaMiB.toFixed(2)} MiB`);
});

test('safeDownloadToFile streams 500 MiB to disk, cleans partials on limit/timeout, and blocks metadata SSRF', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-dl-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const publicResolve = async () => [{ address: '93.184.216.34', family: 4 }];
  const makeStream = (totalBytes: number) => {
    const chunk = Buffer.alloc(MiB, 0x55);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalBytes) {
          controller.close();
          return;
        }
        const left = totalBytes - sent;
        const slice = left >= chunk.length ? chunk : chunk.subarray(0, left);
        sent += slice.length;
        controller.enqueue(slice);
      },
    });
  };

  // Subprocess-isolated 500 MiB download check for true RSS & heap headroom verification.
  const script = `
    import { rm, stat } from 'node:fs/promises';
    import path from 'node:path';
    import { safeDownloadToFile } from ${JSON.stringify(path.resolve('server/providers/safe-download.ts'))};
    const dest = path.join(${JSON.stringify(dir)}, 'out-500m.mp4');
    const MiB = 1024 * 1024;
    const chunk = Buffer.alloc(MiB, 0x55);
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        if (sent >= 500 * MiB) { c.close(); return; }
        sent += chunk.length;
        c.enqueue(chunk);
      },
    });
    const before = process.memoryUsage();
    const res = await safeDownloadToFile('https://cdn.example.com/500m.mp4', dest, {
      policy: 'public-https',
      maxBytes: 500 * MiB,
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async () => new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } }),
    });
    const after = process.memoryUsage();
    const info = await stat(dest);
    await rm(dest, { force: true });
    console.log(JSON.stringify({
      sizeBytes: res.sizeBytes,
      diskBytes: info.size,
      heapDeltaMiB: (after.heapUsed - before.heapUsed) / MiB,
      rssDeltaMiB: (after.rss - before.rss) / MiB,
      rssMiB: after.rss / MiB,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script]);
  const metrics = JSON.parse(stdout.trim()) as { sizeBytes: number; diskBytes: number; heapDeltaMiB: number; rssDeltaMiB: number; rssMiB: number };
  t.diagnostic(`500 MiB download subprocess metrics: ${JSON.stringify(metrics)}`);
  assert.equal(metrics.sizeBytes, 500 * MiB);
  assert.equal(metrics.diskBytes, 500 * MiB);
  assert.ok(metrics.heapDeltaMiB < 30, `Expected heap delta < 30 MiB for 500 MiB download, got ${metrics.heapDeltaMiB}`);
  assert.ok(metrics.rssDeltaMiB < 120, `Expected RSS delta < 120 MiB for 500 MiB download, got ${metrics.rssDeltaMiB}`);

  // 501 MiB (chunked, no content-length) -> 413 & partial file removed
  const oversizePath = path.join(dir, 'over.mp4');
  await assert.rejects(
    () => safeDownloadToFile('https://cdn.example.com/over.mp4', oversizePath, {
      policy: 'public-https',
      maxBytes: 2 * MiB,
      resolve: publicResolve,
      request: async () => new Response(makeStream(3 * MiB), { status: 200, headers: { 'content-type': 'video/mp4' } }),
    }),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.status === 413,
  );
  assert.equal(existsSync(oversizePath), false);

  // Idle timeout -> 504 & partial file removed
  const timeoutPath = path.join(dir, 'timeout.mp4');
  await assert.rejects(
    () => safeDownloadToFile('https://cdn.example.com/slow.mp4', timeoutPath, {
      policy: 'public-https',
      idleMs: 30,
      resolve: publicResolve,
      request: async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    }),
    (err: unknown) => err instanceof SafeDownloadError && err.code === 'DOWNLOAD_TIMEOUT' && err.status === 504,
  );
  assert.equal(existsSync(timeoutPath), false);

  // Cloud metadata IPs blocked
  for (const ip of ['169.254.169.254', '100.100.100.200']) {
    const blockedPath = path.join(dir, `meta-${ip}.mp4`);
    await assert.rejects(
      () => safeDownloadToFile('https://meta.example.com/v.mp4', blockedPath, {
        policy: 'public-https',
        resolve: async () => [{ address: ip, family: 4 }],
        request: async () => { throw new Error('must not fetch'); },
      }),
      (err: unknown) => err instanceof SafeDownloadError && err.code === 'UNSAFE_URL',
    );
    assert.equal(existsSync(blockedPath), false);
  }

  // authHeaders stripped on redirect to third-party origin
  let cdnSawAuth = true;
  const authPath = path.join(dir, 'auth.mp4');
  await safeDownloadToFile('https://auth.example.com/start', authPath, {
    policy: 'public-https',
    authOrigin: 'https://auth.example.com',
    authHeaders: { Authorization: 'Bearer secret-key' },
    resolve: publicResolve,
    request: async (url, init) => {
      if (String(url).startsWith('https://auth.example.com')) {
        return new Response(null, { status: 302, headers: { Location: 'https://cdn.example.com/final.mp4' } });
      }
      cdnSawAuth = new Headers(init?.headers).has('authorization');
      return new Response(MP4_HEADER, { status: 200, headers: { 'content-type': 'video/mp4' } });
    },
  });
  assert.equal(cdnSawAuth, false);
  assert.ok((await stat(authPath)).size === MP4_HEADER.length);
});

test('videoOutputFromSuccess returns file-backed MediaOutput and disposes temp dir cleanly', async (t) => {
  const { ffmpeg } = await ffmpegMedia.resolveMediaBinaries();
  if (!ffmpeg) {
    t.skip('ffmpeg not installed');
    return;
  }
  const tmp = await mkdtemp(path.join(tmpdir(), 'opentv-vidout-'));
  const mp4File = path.join(tmp, 'sample.mp4');
  await execFileAsync(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4File,
  ]);
  const { readFile } = await import('node:fs/promises');
  const mp4Bytes = await readFile(mp4File);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const out = await videoOutputFromSuccess(
    async (url) => {
      if (String(url).startsWith('https://cdn.example.com/')) {
        return new Response(new Uint8Array(mp4Bytes), { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error(`unexpected ${url}`);
    },
    AIAPBOT_BASE_URL,
    'task-file-out',
    { video_url: 'https://cdn.example.com/video.mp4' },
    'sk-key',
    AbortSignal.timeout(30_000),
  );
  assert.ok(out.file, 'Expected file-backed MediaOutput');
  assert.equal(out.buffer, undefined);
  assert.equal(out.sizeBytes, mp4Bytes.byteLength);
  assert.equal(existsSync(out.file), true);
  await out.dispose();
  assert.equal(existsSync(out.file), false);
});
