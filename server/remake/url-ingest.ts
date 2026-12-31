import { requiresPlatformResolver } from '../../shared/remake-link.ts';
import { resolver } from './resolver.ts';
import { runCommand } from '../child-processes.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net, { isIP, type Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { resolveMediaBinaries } from '../media/ffmpeg.ts';
import { resolveAndValidatePublicUrl, type DnsResolver } from '../net/public-ip.ts';

const DOWNLOAD_IDLE_MS = 120_000;
const DOWNLOAD_TOTAL_MS = 10 * 60_000;
const MAX_UPSTREAM_BYTES = 600 * 1024 * 1024;

// All HTTP responses and CONNECT tunnels in a single download share one counter.
// Count encrypted tunnel bytes too, including retries and separate DASH streams.
export function upstreamBudget(controller: AbortController, progress: () => void, limit = MAX_UPSTREAM_BYTES) {
  let remaining = limit;
  let exceeded = false;
  return () => new Transform({
    transform(chunk, _encoding, done) {
      if (exceeded || chunk.length > remaining) {
        const err = new RemakeError(413, 'MEDIA_TOO_LARGE', 'Video transfer limit exceeded.');
        exceeded = true;
        remaining = 0;
        controller.abort(err);
        // Preserve compatibility with direct stream callers that omit an 'error' listener.
        if (this.listenerCount('error') > 0) done(err);
        else {
          done();
          this.destroy();
        }
        return;
      }
      remaining -= chunk.length;
      progress();
      done(null, chunk);
    },
  });
}

export function resolverEnvironment(env: NodeJS.ProcessEnv, dir: string) {
  const child: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir };
  for (const key of ['SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (env[key]) child[key] = env[key];
  }
  // Executables are passed as absolute paths. Never search the application's PATH.
  child.PATH = process.platform === 'win32' ? path.join(env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin';
  return child;
}

export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);

export class RemakeError extends Error {
  status: 400 | 404 | 409 | 413 | 415 | 422 | 429 | 502 | 504;
  code: string;
  constructor(status: RemakeError['status'], code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function parseContentLength(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (Number.isNaN(parsed) || parsed < 0) return undefined;
  return parsed;
}

export function checkSize(bytes: number) {
  if (bytes > MAX_UPLOAD_BYTES) throw new RemakeError(413, 'MEDIA_TOO_LARGE', 'The media limit is 500 MB.');
}

function unsafeUrl() {
  return new RemakeError(400, 'UNSAFE_URL', 'Provide a public HTTP or HTTPS video URL.');
}

export async function resolvePublicUrl(raw: string, resolve = lookup) {
  const resolved = await resolveAndValidatePublicUrl(raw, {
    policy: 'public-http-or-https',
    makeError: unsafeUrl,
    resolve: resolve as DnsResolver,
  });
  return { url: resolved.url, address: resolved.address! };
}

export async function videoLinkCapabilities() {
  return { ytDlpAvailable: !!(await resolver.find()), ytDlpAutoSetup: resolver.autoSetup };
}

// Pin each connection to a checked address. Keep the URL hostname for Host, TLS and SNI.
function requestMedia(url: URL, address: string, signal: AbortSignal) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    client.get(url, {
      agent: false, signal, family: isIP(address),
      lookup: (_host, _opts, callback) => callback(null, address, isIP(address)),
    }, resolve).on('error', reject);
  });
}

const PROXY_AUTH_REALM = 'Basic realm="opentv"';

function isAuthorizedProxy(header: string | string[] | undefined, expected: string): boolean {
  if (typeof header !== 'string') return false;
  const actualBytes = Buffer.from(header, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  if (actualBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(actualBytes, expectedBytes);
}

export interface ScopedIngestProxy {
  port: number;
  proxyUrl: string;
  close: () => void;
}

export async function createScopedIngestProxy(options: {
  signal: AbortSignal;
  meter: () => Transform;
  resolveTarget?: (raw: string) => Promise<{ url: URL; address: string }>;
}): Promise<ScopedIngestProxy> {
  const { signal, meter, resolveTarget = resolvePublicUrl } = options;
  const proxyToken = randomBytes(24).toString('base64url');
  const expectedAuth = `Basic ${Buffer.from(`opentv:${proxyToken}`).toString('base64')}`;
  const sockets = new Set<Socket>();

  const proxy = http.createServer(async (req, res) => {
    if (!isAuthorizedProxy(req.headers['proxy-authorization'], expectedAuth)) {
      res.writeHead(407, { 'Proxy-Authenticate': PROXY_AUTH_REALM, Connection: 'close' }).end();
      return;
    }
    try {
      const target = await resolveTarget(req.url || '');
      if (signal.aborted || res.destroyed || target.url.protocol !== 'http:') throw unsafeUrl();
      if (Number(target.url.port || 80) !== 80) throw unsafeUrl();
      const headers = { ...req.headers, host: target.url.host };
      delete headers['proxy-authorization'];
      const upload = meter();
      const download = meter();
      const upstream = http.request({
        host: target.address, port: 80, method: req.method, headers,
        path: target.url.pathname + target.url.search, agent: false,
      }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.on('error', () => res.destroy());
        response.pipe(download).pipe(res);
      });
      upload.on('error', () => { res.destroy(); upstream.destroy(); });
      download.on('error', () => { res.destroy(); upstream.destroy(); });
      req.on('error', () => upstream.destroy());
      upstream.on('error', () => res.destroy());
      res.on('close', () => { upload.destroy(); download.destroy(); upstream.destroy(); });
      req.pipe(upload).pipe(upstream);
    } catch {
      if (!res.headersSent) res.writeHead(403).end();
      else res.destroy();
    }
  });
  proxy.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  proxy.on('connect', async (req, socket, head) => {
    if (!isAuthorizedProxy(req.headers['proxy-authorization'], expectedAuth)) {
      socket.end(
        `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${PROXY_AUTH_REALM}\r\nConnection: close\r\n\r\n`,
        () => socket.destroy(),
      );
      return;
    }
    try {
      if (!req.url || /[/?#\\]/.test(req.url)) throw unsafeUrl();
      const { url: target, address } = await resolveTarget('https://' + req.url);
      if (target.protocol !== 'https:' || Number(target.port || 443) !== 443) throw unsafeUrl();
      if (socket.destroyed || signal.aborted) throw unsafeUrl();
      const upstream = net.connect(443, address, () => {
        if (socket.destroyed || signal.aborted) {
          upstream.destroy();
          return;
        }
        const upload = meter();
        const download = meter();
        upload.on('error', () => { socket.destroy(); upstream.destroy(); });
        download.on('error', () => { socket.destroy(); upstream.destroy(); });
        socket.on('close', () => { upload.destroy(); download.destroy(); upstream.destroy(); });
        upstream.on('close', () => { upload.destroy(); download.destroy(); socket.destroy(); });
        upload.pipe(upstream);
        if (head.length) {
          upload.write(head);
          if (signal.aborted || socket.destroyed || upstream.destroyed) {
            upstream.destroy();
            return;
          }
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.pipe(upload);
        upstream.pipe(download).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
    } catch { socket.destroy(); }
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const disconnect = () => { for (const socket of sockets) socket.destroy(); };
  signal.addEventListener('abort', disconnect, { once: true });
  const close = () => {
    signal.removeEventListener('abort', disconnect);
    proxy.close();
    disconnect();
  };
  const addr = proxy.address();
  if (signal.aborted || !addr || typeof addr === 'string') {
    close();
    signal.throwIfAborted();
    throw unsafeUrl();
  }
  return {
    port: addr.port,
    proxyUrl: `http://opentv:${proxyToken}@127.0.0.1:${addr.port}`,
    close,
  };
}

// yt-dlp follows redirects and obtains additional URLs from the page. Check every
// tunnel and HTTP request at the point of connection, including CDN hosts.
async function downloadPage(url: URL, dir: string, signal: AbortSignal, progress: () => void, meter: () => Transform, onTitle?: (value: string) => void) {
  signal.throwIfAborted();
  const binary = await resolver.ensure().catch(() => {
    throw new RemakeError(502, 'YT_DLP_REQUIRED', 'Could not prepare the video importer. Retry or upload a local file.');
  });
  signal.throwIfAborted();
  progress();
  if (!binary) throw new RemakeError(422, 'YT_DLP_REQUIRED',
    'Could not prepare the platform resolver. Retry or use a direct link or local video.');
  const proxy = await createScopedIngestProxy({ signal, meter });
  try {
    signal.throwIfAborted();
    const { ffmpeg } = await resolveMediaBinaries();
    const { stdout } = await runCommand(binary, [
      ...(ffmpeg ? ['--ffmpeg-location', ffmpeg] : []),
      ...(onTitle ? ['--print', 'after_move:%(title)j', '--no-simulate'] : []),
      '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-progress',
      '--proxy', proxy.proxyUrl, '--downloader', 'native',
      '--match-filters', '!is_live & !is_upcoming & live_status!=?is_upcoming & duration<=?14400',
      '--no-cache-dir',
      '--socket-timeout', String(DOWNLOAD_IDLE_MS / 1000), '--max-filesize', '500M', '-f',
      // The bundled FFmpeg has no software AV1 decoder. Prefer a decodable MP4 at the same size.
      '(bestvideo[height<=1080][ext=mp4][vcodec^=avc]+bestaudio[ext=m4a]/best[ext=mp4][vcodec^=avc]/' +
        'bestvideo[height<=1080][ext=mp4][vcodec!^=av01]+bestaudio[ext=m4a]/best[ext=mp4]/best)' +
        '[protocol~="^(https?|m3u8_native|http_dash_segments)$"]',
      '--merge-output-format', 'mp4', '-o', 'source.%(ext)s', '--', url.href,
    ], { cwd: dir, signal, killSignal: 'SIGKILL',
      env: resolverEnvironment(process.env, dir) });
    signal.throwIfAborted();
    if (onTitle) {
      try {
        const title: unknown = JSON.parse(stdout.trim());
        if (typeof title === 'string' && title.trim()) onTitle(title.trim().slice(0, 240));
      } catch { /* fail-open: Use the page name if this version omits the optional title. */ }
    }
    const file = (await readdir(dir)).find(name =>
      path.parse(name).name === 'source' && VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()));
    if (!file) throw new Error('Missing download');
    const result = path.join(dir, file);
    checkSize((await stat(result)).size);
    return result;
  } finally {
    proxy.close();
  }
}

export function downloadTimers(controller: AbortController) {
  const deadline = setTimeout(() => controller.abort(), DOWNLOAD_TOTAL_MS);
  const idle = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_MS);
  const progress = () => { idle.refresh(); };
  return { progress, dispose() { clearTimeout(deadline); clearTimeout(idle); } };
}

export async function downloadVideo(raw: string, dir: string, options?: {
  signal?: AbortSignal; onTitle?: (value: string) => void;
}): Promise<string> {
  const controller = new AbortController();
  const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const { progress, dispose } = downloadTimers(controller);
  const meter = upstreamBudget(controller, progress);
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const { url, address } = await resolvePublicUrl(raw);
      signal.throwIfAborted();
      const ext = path.extname(url.pathname).toLowerCase();
      if (requiresPlatformResolver(url)) {
        return await downloadPage(url, dir, signal, progress, meter, options?.onTitle);
      }
      const response = await requestMedia(url, address, signal);
      try {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          try {
            raw = new URL(response.headers.location, url).href;
          } catch {
            throw unsafeUrl();
          }
          continue;
        }
        if ([401, 403, 451].includes(status)) throw new RemakeError(422, 'VIDEO_RESTRICTED', 'Access denied.');
        if ([404, 410].includes(status)) throw new RemakeError(422, 'VIDEO_GONE', 'Video unavailable.');
        if (status < 200 || status >= 300) throw new Error('HTTP download failed');
        const mime = response.headers['content-type']?.split(';')[0].toLowerCase() || '';
        if (!VIDEO_EXTENSIONS.has(ext) && !mime.startsWith('video/')) {
          response.destroy();
          return await downloadPage(url, dir, signal, progress, meter, options?.onTitle);
        }
        const declaredLength = parseContentLength(response.headers['content-length']);
        if (declaredLength !== undefined) checkSize(declaredLength);
        const suffix = VIDEO_EXTENSIONS.has(ext) ? ext :
          mime === 'video/webm' ? '.webm' : mime === 'video/quicktime' ? '.mov' : '.mp4';
        const file = path.join(dir, 'source' + suffix);
        let bytes = 0;
        await pipeline(response, async function* (chunks) {
          for await (const chunk of chunks) {
            progress();
            checkSize(bytes += chunk.length);
            yield chunk;
          }
        }, createWriteStream(file, { flags: 'wx' }), { signal });
        return file;
      } finally { response.destroy(); }
    }
    throw unsafeUrl();
  } catch (error) {
    if (signal.reason instanceof RemakeError) throw signal.reason;
    if (error instanceof RemakeError) throw error;
    if (signal.aborted) throw new RemakeError(504, 'DOWNLOAD_TIMEOUT', 'The video download timed out.');
    const reason = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    if (/login required|log in|sign in|cookies|private video|HTTP Error 403|authentication/i.test(reason)) {
      throw new RemakeError(422, 'VIDEO_RESTRICTED', 'Video requires access.');
    }
    if (/unsupported url/i.test(reason)) throw new RemakeError(422, 'VIDEO_UNSUPPORTED', 'Unsupported link.');
    throw new RemakeError(422, 'DOWNLOAD_FAILED', 'Could not download the video. Try a direct MP4 URL or local upload.');
  } finally {
    dispose();
  }
}
