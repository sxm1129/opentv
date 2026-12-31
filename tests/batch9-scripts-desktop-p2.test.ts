import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSessionHealth } from '../desktop/src/sessionHealth.ts';
import { createPublicReadBackend } from '../scripts/ci/r2-cache.ts';

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

test('createPublicReadBackend enforces https:// except loopback http:// and validates options', () => {
  assert.throws(() => createPublicReadBackend('http://cache.example.com'), /https:\/\//);
  assert.throws(() => createPublicReadBackend('http://127.0.0.1.evil.com'), /https:\/\//);
  assert.throws(() => createPublicReadBackend('ftp://cache.example.com'), /https:\/\//);
  assert.throws(() => createPublicReadBackend('file:///etc/passwd'), /https:\/\//);
  assert.throws(() => createPublicReadBackend('https://user:pass@cache.example.com'), /credentials/);
  assert.throws(() => createPublicReadBackend('https://cache.example.com?token=1'), /query string/);
  assert.throws(() => createPublicReadBackend('https://cache.example.com#frag'), /fragment/);
  assert.throws(() => createPublicReadBackend('https://cache.example.com', { maxBytes: 0 }), /maxBytes/);
  assert.throws(() => createPublicReadBackend('https://cache.example.com', { maxBytes: -5 }), /maxBytes/);
  assert.throws(() => createPublicReadBackend('https://cache.example.com', { maxBytes: Number.NaN }), /maxBytes/);

  assert.ok(createPublicReadBackend('https://cache.example.com'));
  assert.ok(createPublicReadBackend('http://127.0.0.1:8080'));
  assert.ok(createPublicReadBackend('http://localhost:8080'));
  assert.ok(createPublicReadBackend('http://[::1]:8080'));
});

test('createPublicReadBackend rejects redirects and does not hit redirect target', async () => {
  let targetHits = 0;
  const target = createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200);
    res.end('should-not-follow');
  });
  const targetPort = await listen(target);

  const source = createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/secret` });
    res.end('redirecting');
  });
  const sourcePort = await listen(source);

  try {
    await withTempDir('opentv-r2-redir-', async (dir) => {
      const dest = join(dir, 'file.bin');
      const backend = createPublicReadBackend(`http://127.0.0.1:${sourcePort}`);
      await assert.rejects(() => backend.get('item.bin', dest));
      assert.equal(targetHits, 0);
      assert.equal(existsSync(dest), false);
    });
  } finally {
    target.close();
    source.close();
  }
});

test('createPublicReadBackend cancels unread bodies on 404, 500, and oversized Content-Length', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withTempDir('opentv-r2-cancel-', async (dir) => {
      const backend = createPublicReadBackend('https://cache.example.com', { maxBytes: 10 });
      const dest = join(dir, 'out.bin');
      const scenarios: Array<{
        status: number;
        headers: Record<string, string>;
        expectThrow: boolean;
        expectResult: boolean;
      }> = [
        { status: 404, headers: {}, expectThrow: false, expectResult: false },
        { status: 500, headers: {}, expectThrow: true, expectResult: false },
        { status: 200, headers: { 'content-length': '11' }, expectThrow: true, expectResult: false },
      ];

      for (const scenario of scenarios) {
        let canceled = false;
        let pulled = false;
        let capturedInit: RequestInit | undefined;
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {
              pulled = true;
            },
            cancel() {
              canceled = true;
            },
          },
          { highWaterMark: 0 },
        );
        globalThis.fetch = async (_input, init) => {
          capturedInit = init;
          return new Response(body, { status: scenario.status, headers: scenario.headers });
        };

        if (scenario.expectThrow) {
          await assert.rejects(() => backend.get('k', dest));
        } else {
          assert.equal(await backend.get('k', dest), scenario.expectResult);
        }
        assert.equal(capturedInit?.redirect, 'error');
        assert.equal(canceled, true, `expected body.cancel() for HTTP ${scenario.status}`);
        assert.equal(pulled, false, `expected body not read for HTTP ${scenario.status}`);
        assert.equal(existsSync(dest), false);
      }

      globalThis.fetch = async () => new Response(null, { status: 200 });
      assert.equal(await backend.get('empty', dest), true);
      assert.equal(readFileSync(dest).byteLength, 0);
      assert.deepEqual(readdirSync(dir), ['out.bin']);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createPublicReadBackend streams within maxBytes and aborts oversized chunked bodies', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/exact') {
      res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
      res.write('12345');
      res.end('67890');
      return;
    }
    res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
    res.write('123456');
    res.end('78901');
  });
  const port = await listen(server);

  try {
    await withTempDir('opentv-r2-stream-', async (dir) => {
      const backend = createPublicReadBackend(`http://127.0.0.1:${port}`, { maxBytes: 10 });
      const okDest = join(dir, 'ok.bin');
      assert.equal(await backend.get('exact', okDest), true);
      assert.equal(readFileSync(okDest, 'utf8'), '1234567890');

      const badDest = join(dir, 'bad.bin');
      await assert.rejects(() => backend.get('too-big', badDest), /exceeds 10 bytes/);
      assert.equal(existsSync(badDest), false);
      assert.deepEqual(readdirSync(dir), ['ok.bin']);
    });
  } finally {
    server.close();
  }
});

test('prism_dev_warp.py refuses redirects without forwarding bearer or warp tokens', async () => {
  await withTempDir('opentv-warp-redir-', async (cacheDir) => {
    const compile = spawnSync(
      'python3',
      [
        '-B',
        '-c',
        'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)',
        'scripts/prism_dev_warp.py',
        join(cacheDir, 'prism_dev_warp.pyc'),
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      },
    );
    assert.equal(compile.status, 0, compile.stderr);

    const script = `
import http.server, json, sys, threading
sys.path.insert(0, "scripts")
import prism_dev_warp as pw

target_requests = []

class TargetHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        target_requests.append((self.command, self.path, dict(self.headers)))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"leaked":true}')
    def do_POST(self):
        self.do_GET()
    def log_message(self, format, *args):
        pass

target = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
target_port = target.server_port

class SourceHandler(http.server.BaseHTTPRequestHandler):
    def _handle(self):
        length = int(self.headers.get("Content-Length") or "0")
        if length:
            self.rfile.read(length)
        if self.path.startswith("/redirect/"):
            code = int(self.path.split("/")[-1])
            payload = b"leak prm_secret123 wrp_secret456"
            self.send_response(code)
            self.send_header("Location", f"http://127.0.0.1:{target_port}/steal")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        assert self.headers.get("Authorization") == "Bearer prm_secret123"
        assert self.headers.get("X-Warp-Token") == "wrp_secret456"
        payload = json.dumps({"ok": True}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
    def do_GET(self):
        self._handle()
    def do_POST(self):
        self._handle()
    def log_message(self, format, *args):
        pass

source = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SourceHandler)
source_port = source.server_port

t1 = threading.Thread(target=target.serve_forever, daemon=True)
t2 = threading.Thread(target=source.serve_forever, daemon=True)
t1.start()
t2.start()
try:
    cfg = pw.PrismWarpConfig(
        prism_token="prm_secret123",
        workspace_id="ws",
        resource_id="res",
        folder="f",
        machine_warp_url=f"http://127.0.0.1:{source_port}",
        machine_warp_token="wrp_secret456",
        channels_warp_url=f"http://127.0.0.1:{source_port}",
        channels_warp_token="wrp_secret456",
        dev_channel_url=f"http://127.0.0.1:{source_port}/main.json",
    )
    client = pw.PrismDevWarpClient(cfg, timeout_sec=5)
    for code, method in ((301, "GET"), (302, "GET"), (303, "POST"), (307, "POST"), (308, "POST")):
        try:
            client._request(
                f"http://127.0.0.1:{source_port}/redirect/{code}",
                method=method,
                warp_token="wrp_secret456",
                include_prism_auth=True,
                body=b"{}" if method == "POST" else None,
                content_type="application/json" if method == "POST" else None,
            )
            raise AssertionError(f"Expected redirect {code} to fail")
        except pw.PrismWarpError as exc:
            msg = str(exc)
            assert f"HTTP {code}" in msg, msg
            assert "prm_secret123" not in msg, msg
            assert "wrp_secret456" not in msg, msg
            assert "prm_[REDACTED]" in msg and "wrp_[REDACTED]" in msg, msg
    assert target_requests == [], f"Redirect target received requests: {target_requests}"
    status, raw = client._request(
        f"http://127.0.0.1:{source_port}/ok",
        method="GET",
        warp_token="wrp_secret456",
        include_prism_auth=True,
    )
    assert status == 200
    assert json.loads(raw.decode("utf-8")) == {"ok": True}
    print("OK")
finally:
    source.shutdown()
    target.shutdown()
    source.server_close()
    target.server_close()
`;
    const run = spawnSync('python3', ['-B', '-W', 'error::DeprecationWarning', '-c', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(run.stdout.trim(), 'OK');
  });
});

test('sessionHealth.rendererGone fails launch once before finish and ignores non-fatal reasons', async () => {
  await withTempDir('opentv-health-p2-', async (dir) => {
    for (const reason of ['crashed', 'oom'] as const) {
      const events: Array<{ event: string; props?: Record<string, unknown> }> = [];
      const tracker = {
        isActive: () => true,
        flush: async () => null,
        capture: (event: string, props?: Record<string, unknown>) => { events.push({ event, props }); },
      };
      const session = createSessionHealth(tracker, dir, '0.1.4', 'stable', { elapsed: () => 42 });
      session.electronReady();
      session.rendererGone('killed');
      assert.equal(events.length, 0);
      assert.equal(existsSync(join(dir, 'desktop-session.json')), true);

      const ret = session.rendererGone(reason);
      assert.equal(ret, undefined);
      session.windowRevealed();
      session.loaded();
      await session.failed(new Error('later error'));
      session.rendererGone('crashed');
      session.end();

      assert.equal(events.length, 1);
      assert.equal(events[0].event, 'desktop_launch_finished');
      assert.partialDeepStrictEqual(events[0].props, {
        outcome: 'failure',
        failure_stage: 'sidecar',
        error_category: 'runtime',
        duration_ms: 42,
        electron_ready_ms: 42,
      });
      assert.equal(existsSync(join(dir, 'desktop-session.json')), false);
    }
  });
});
