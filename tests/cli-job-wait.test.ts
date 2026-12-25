import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runCli } from '../cli/index.ts';

test('job get --wait returns immediately when a video job is already waiting for recovery', async (t) => {
  let polls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string };
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'wait-session' });
        if (body.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        polls += 1;
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { structuredContent: { found: true, jobId: 'job-wait', job: { status: 'waiting' } } },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const started = Date.now();
  const result = await runCli(['job', 'get', 'job-wait', '--wait', '--timeout', '5'], {
    serverUrl: `http://127.0.0.1:${addr.port}`,
  });
  assert.equal(result.exitCode, 0);
  assert.equal((result.payload?.data as { job?: { status?: string } } | undefined)?.job?.status, 'waiting');
  assert.equal(polls, 1);
  assert.ok(Date.now() - started < 2_000);
});
