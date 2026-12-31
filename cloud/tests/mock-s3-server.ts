import { createHash } from 'node:crypto';
import http from 'node:http';
import type test from 'node:test';

export interface MockS3Object {
  body: Buffer;
  contentType: string;
  etag: string;
}

export type MockS3Mode = 'path-style' | 'virtual-hosted' | 'cdn-origin';

export interface MockS3ServerOptions {
  mode?: MockS3Mode;
  objects?: Map<string, MockS3Object>;
}

export interface MockS3Server {
  endpoint: string;
  objects: Map<string, MockS3Object>;
  getCount: Map<string, number>;
  putCount: Map<string, number>;
  requests: Array<{ method: string; host: string; pathname: string; search: string }>;
  setFailNextPut(status: number | null): void;
  setFailNextDeleteObjects(status: number | null): void;
  setFailDeleteKeys(keys: Iterable<string>): void;
  setGetDelayMs(ms: number): void;
  setCorsEnabled(enabled: boolean): void;
  close(): Promise<void>;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default:
        if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
        return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    }
  });
}

export async function createMockS3Server(
  t: test.TestContext,
  bucket = 'opentv-test',
  options: MockS3ServerOptions = {},
): Promise<MockS3Server> {
  const mode: MockS3Mode = options.mode ?? 'path-style';
  const objects = options.objects ?? new Map<string, MockS3Object>();
  const getCount = new Map<string, number>();
  const putCount = new Map<string, number>();
  const requests: Array<{ method: string; host: string; pathname: string; search: string }> = [];
  let failNextPut: number | null = null;
  let failNextDeleteObjects: number | null = null;
  let failDeleteKeys = new Set<string>();
  let getDelayMs = 0;
  let corsEnabled = true;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const hostOnly = hostHeader.replace(/:\d+$/, '');
    requests.push({ method: req.method ?? 'GET', host: hostHeader, pathname: reqUrl.pathname, search: reqUrl.search });
    const auth = req.headers.authorization;
    const presigned = reqUrl.searchParams.has('X-Amz-Signature');
    if (!auth?.startsWith('AWS4-HMAC-SHA256 ') && !presigned) {
      res.writeHead(403).end('Missing SigV4 auth');
      return;
    }

    const bucketLower = bucket.toLowerCase();
    const prefixPath = `/${bucket}`;
    const hasBucketPathPrefix = reqUrl.pathname === prefixPath || reqUrl.pathname.startsWith(`${prefixPath}/`);
    let rawKey: string;
    if (mode === 'path-style') {
      if (!hasBucketPathPrefix) {
        res.writeHead(404).end('Unknown bucket');
        return;
      }
      rawKey = reqUrl.pathname.slice(prefixPath.length).replace(/^\/+/, '');
    } else if (mode === 'virtual-hosted') {
      if (!hostOnly.startsWith(`${bucketLower}.`) || hostOnly.startsWith(`${bucketLower}.${bucketLower}.`)) {
        res.writeHead(404).end('Invalid virtual-hosted bucket host');
        return;
      }
      if (hasBucketPathPrefix) {
        res.writeHead(404).end('Unexpected bucket prefix in virtual-hosted path');
        return;
      }
      rawKey = reqUrl.pathname.replace(/^\/+/, '');
    } else {
      if (hostOnly.startsWith(`${bucketLower}.`) || hasBucketPathPrefix) {
        res.writeHead(404).end('Unexpected bucket prefix on CDN origin');
        return;
      }
      rawKey = reqUrl.pathname.replace(/^\/+/, '');
    }
    const key = rawKey.split('/').map(decodeURIComponent).join('/');

    if (corsEnabled && req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, ETag');
    }

    if (req.method === 'GET' && !key && reqUrl.searchParams.get('list-type') === '2') {
      const prefix = reqUrl.searchParams.get('prefix') ?? '';
      const matched = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const body = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        `<IsTruncated>false</IsTruncated>`,
        ...matched.map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`),
        '</ListBucketResult>',
      ].join('');
      res.writeHead(200, { 'Content-Type': 'application/xml' }).end(body);
      return;
    }

    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (failNextPut !== null) {
        const status = failNextPut;
        failNextPut = null;
        res.writeHead(status).end('Injected PUT failure');
        return;
      }
      const body = Buffer.concat(chunks);
      const etag = `"etag-${Date.now()}-${body.length}"`;
      objects.set(key, {
        body,
        contentType: req.headers['content-type'] ?? 'application/octet-stream',
        etag,
      });
      putCount.set(key, (putCount.get(key) ?? 0) + 1);
      res.writeHead(200, { ETag: etag }).end();
      return;
    }

    if (req.method === 'HEAD') {
      const obj = objects.get(key);
      if (!obj) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.body.length),
        ETag: obj.etag,
        'Accept-Ranges': 'bytes',
      }).end();
      return;
    }

    if (req.method === 'GET') {
      const obj = objects.get(key);
      if (!obj) {
        res.writeHead(404).end();
        return;
      }
      getCount.set(key, (getCount.get(key) ?? 0) + 1);
      if (getDelayMs > 0) await new Promise((r) => setTimeout(r, getDelayMs));
      const range = req.headers.range;
      if (typeof range === 'string') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(obj.body.length - 1, Number(match[2])) : obj.body.length - 1;
          const slice = obj.body.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': obj.contentType,
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${obj.body.length}`,
            'Accept-Ranges': 'bytes',
            ETag: obj.etag,
          }).end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.body.length),
        'Accept-Ranges': 'bytes',
        ETag: obj.etag,
      }).end(obj.body);
      return;
    }

    if (req.method === 'POST' && !key && reqUrl.searchParams.has('delete')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const payload = Buffer.concat(chunks);
      const expectedMd5 = createHash('md5').update(payload).digest('base64');
      if (req.headers['content-md5'] !== expectedMd5) {
        res.writeHead(400, { 'Content-Type': 'application/xml' }).end('<Error><Code>BadDigest</Code></Error>');
        return;
      }
      if (failNextDeleteObjects !== null) {
        const status = failNextDeleteObjects;
        failNextDeleteObjects = null;
        res.writeHead(status, { 'Content-Type': 'application/xml' }).end('<Error><Code>ServiceUnavailable</Code></Error>');
        return;
      }
      const xml = payload.toString('utf8');
      const quiet = /<Quiet>true<\/Quiet>/.test(xml);
      const deletedXml: string[] = [];
      const errorXml: string[] = [];
      for (const match of xml.matchAll(/<Object>\s*<Key>([^<]*)<\/Key>\s*<\/Object>/g)) {
        const objKey = decodeXmlEntities(match[1]);
        if (failDeleteKeys.has(objKey)) {
          errorXml.push(`<Error><Key>${escapeXml(objKey)}</Key><Code>InternalError</Code><Message>Injected delete failure</Message></Error>`);
        } else {
          objects.delete(objKey);
          if (!quiet) deletedXml.push(`<Deleted><Key>${escapeXml(objKey)}</Key></Deleted>`);
        }
      }
      const body = `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${deletedXml.join('')}${errorXml.join('')}</DeleteResult>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' }).end(body);
      return;
    }

    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
      return;
    }

    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock S3 server');
  const endpoint = `http://127.0.0.1:${addr.port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(() => { void close(); });

  return {
    endpoint,
    objects,
    getCount,
    putCount,
    requests,
    setFailNextPut: (status) => { failNextPut = status; },
    setFailNextDeleteObjects: (status) => { failNextDeleteObjects = status; },
    setFailDeleteKeys: (keys) => { failDeleteKeys = new Set(keys); },
    setGetDelayMs: (ms) => { getDelayMs = ms; },
    setCorsEnabled: (enabled) => { corsEnabled = enabled; },
    close,
  };
}
