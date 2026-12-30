import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import {
  runAcpAdapter,
  runAgyStreamJsonAdapter,
  runClaudeStreamAdapter,
  runCliFallbackAdapter,
  runCodexTurnAdapter,
  runDshHeadlessAdapter,
  runHermesOneShotAdapter,
  runPiRpcAdapter,
  type ProviderAdapterCallbacks,
} from '../server/agents/adapters.ts';
import {
  CappedTextBuffer,
  CliOutputLimitError,
  createCliWatchdog,
  stopAndCloseChild,
} from '../server/agents/cli-process.ts';
import type { BuiltinAgentDef } from '../server/agents/discovery.ts';

function noopCallbacks(overrides: Partial<ProviderAdapterCallbacks> = {}): ProviderAdapterCallbacks {
  return {
    onThreadId: async () => {},
    onStatus: async () => {},
    onReasoningDelta: async () => {},
    onReasoningComplete: async () => {},
    onMessageDelta: async () => {},
    onMessageComplete: async () => {},
    onToolStarted: async () => {},
    onToolUpdated: async () => {},
    onToolFinished: async () => {},
    onPlanUpdate: async () => {},
    onUsageUpdate: async () => {},
    onApprovalRequest: async () => false,
    ...overrides,
  };
}

function trackUnhandledRejections(t: TestContext): unknown[] {
  const errors: unknown[] = [];
  const handler = (err: unknown) => {
    errors.push(err);
  };
  process.on('unhandledRejection', handler);
  t.after(() => {
    process.removeListener('unhandledRejection', handler);
  });
  return errors;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs = 1500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(20);
  }
  return !isPidAlive(pid);
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFakeCli(dir: string, name: string, body: string): Promise<string> {
  const filePath = path.join(dir, name);
  await writeFile(filePath, `#!${process.execPath}\n${body}\n`, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

test('createCliWatchdog fires on idle and max timeouts, resets on touch, and clears on dispose', async () => {
  const idleReasons: Array<[string, number]> = [];
  const idleDog = createCliWatchdog({
    idleMs: 80,
    maxMs: 500,
    onTimeout: (reason, ms) => idleReasons.push([reason, ms]),
  });
  await delay(45);
  idleDog.touch();
  await delay(45);
  assert.equal(idleReasons.length, 0, 'touch() must reset idle timer');
  await delay(70);
  assert.deepEqual(idleReasons, [['idle', 80]]);
  idleDog.dispose();

  const maxReasons: Array<[string, number]> = [];
  const maxDog = createCliWatchdog({
    idleMs: 90,
    maxMs: 130,
    onTimeout: (reason, ms) => maxReasons.push([reason, ms]),
  });
  for (let i = 0; i < 4; i++) {
    await delay(45);
    maxDog.touch();
  }
  assert.deepEqual(maxReasons, [['max', 130]]);
  maxDog.dispose();

  const disposedReasons: string[] = [];
  const disposedDog = createCliWatchdog({
    idleMs: 50,
    maxMs: 80,
    onTimeout: (reason) => disposedReasons.push(reason),
  });
  disposedDog.dispose();
  await delay(120);
  assert.deepEqual(disposedReasons, []);
});

test('stopAndCloseChild waits for cooperative child exit and escalates to SIGKILL on uncooperative child', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await makeTempDir(t, 'opentv-b5-stop-');
  const marker = path.join(dir, 'exited.txt');

  const cooperative = spawn(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs');
       process.on('SIGTERM', () => {
         setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'clean'); process.exit(0); }, 120);
       });
       console.log('ready');
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  await new Promise<void>((resolve) => cooperative.stdout.once('data', () => resolve()));
  const started = Date.now();
  await stopAndCloseChild(cooperative, (c) => {
    c.kill('SIGTERM');
  }, 2000);
  assert.ok(Date.now() - started >= 100, 'must wait for actual child exit before resolving');
  assert.equal(existsSync(marker), true);
  assert.equal(readFileSync(marker, 'utf8'), 'clean');
  assert.notEqual(cooperative.exitCode, null);

  const stubborn = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {});
       console.log('ready');
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  await new Promise<void>((resolve) => stubborn.stdout.once('data', () => resolve()));
  const stubbornStart = Date.now();
  await stopAndCloseChild(stubborn, (c) => {
    c.kill('SIGTERM');
  }, 120);
  assert.ok(Date.now() - stubbornStart < 1500, 'must escalate to SIGKILL instead of hanging');
  assert.equal(stubborn.signalCode, 'SIGKILL');

  const unhandled = trackUnhandledRejections(t);
  const throwing = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {});
       console.log('ready');
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  await new Promise<void>((resolve) => throwing.stdout.once('data', () => resolve()));
  await stopAndCloseChild(throwing, () => {
    throw new Error('stop failed');
  }, 100);
  assert.equal(throwing.signalCode, 'SIGKILL');

  const hangingStop = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {});
       console.log('ready');
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  await new Promise<void>((resolve) => hangingStop.stdout.once('data', () => resolve()));
  const hangStart = Date.now();
  await stopAndCloseChild(hangingStop, () => new Promise<void>(() => {}), 100);
  assert.ok(Date.now() - hangStart < 1500, 'hanging stopFn must not block past graceMs');
  assert.equal(hangingStop.signalCode, 'SIGKILL');
  assert.deepEqual(unhandled, []);
});

test('CappedTextBuffer enforces total and single-line UTF-8 byte limits and handles split CRLF lines', () => {
  // Multi-byte UTF-8: each CJK char is 3 bytes, emoji is 4 bytes.
  const lineBuf = new CappedTextBuffer({ maxTotalBytes: 100, maxLineBytes: 10 });
  lineBuf.append('你你你'); // 9 bytes <= 10
  assert.equal(lineBuf.byteLength, 9);
  assert.throws(
    () => lineBuf.append('你'), // 9 + 3 = 12 > 10
    (err: unknown) => {
      assert.ok(err instanceof CliOutputLimitError);
      assert.equal(err.kind, 'line');
      assert.equal(err.limitBytes, 10);
      assert.equal(err.actualBytes, 12);
      return true;
    },
  );

  const emojiBuf = new CappedTextBuffer({ maxTotalBytes: 100, maxLineBytes: 8 });
  emojiBuf.track(Buffer.from('😀', 'utf8')); // 4 bytes
  assert.throws(
    () => emojiBuf.track(Buffer.from('😀a', 'utf8')), // 4 + 5 = 9 > 8
    (err: unknown) => err instanceof CliOutputLimitError && err.kind === 'line',
  );

  const totalBuf = new CappedTextBuffer({ maxTotalBytes: 12, maxLineBytes: 10 });
  totalBuf.append('12345\r');
  totalBuf.append('\n1234'); // total = 6 + 5 = 11 <= 12; line 1 = 5 bytes, line 2 = 4 bytes
  assert.equal(totalBuf.byteLength, 11);
  assert.throws(
    () => totalBuf.append('56'), // total = 13 > 12
    (err: unknown) => {
      assert.ok(err instanceof CliOutputLimitError);
      assert.equal(err.kind, 'total');
      assert.equal(err.limitBytes, 12);
      assert.equal(err.actualBytes, 13);
      return true;
    },
  );

  const crlfLines = new CappedTextBuffer({ maxTotalBytes: 100, maxLineBytes: 5 });
  assert.deepEqual(crlfLines.pushLines('12345\r'), []);
  assert.deepEqual(crlfLines.pushLines('\nabcde\r\ntail'), ['12345', 'abcde']);
  assert.equal(crlfLines.flushRemainder(), 'tail');
  assert.equal(crlfLines.flushRemainder(), '');

  const rawBuf = new CappedTextBuffer({ maxTotalBytes: 100, maxLineBytes: 10 });
  rawBuf.track(Buffer.from('1234567890\r'));
  rawBuf.track(Buffer.from('\n你你你\n'));
  assert.equal(rawBuf.byteLength, 22);
});

test('adapters settle cleanly on callback throw without hanging or unhandledRejection', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await makeTempDir(t, 'opentv-b5-cbthrow-');
  const unhandled = trackUnhandledRejections(t);

  const codexBin = await writeFakeCli(
    dir,
    'codex',
    `if (process.argv[2] === 'app-server') process.exit(1);
     console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'boom' } }));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runCodexTurnAdapter({
        bin: codexBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'canvas-only',
        permissionMode: 'on-request',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageComplete: async () => {
            throw new Error('codex callback exploded');
          },
        }),
      }),
    /codex callback exploded/,
  );

  const agyJsonBin = await writeFakeCli(
    dir,
    'agy-json',
    `console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'hi' }));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runAgyStreamJsonAdapter({
        bin: agyJsonBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        permissionMode: 'on-request',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('agy json callback exploded');
          },
        }),
      }),
    /agy json callback exploded/,
  );

  const agyTextBin = await writeFakeCli(
    dir,
    'agy-text',
    `console.log('plain text line');
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runAgyStreamJsonAdapter({
        bin: agyTextBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        permissionMode: 'on-request',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('agy text callback exploded');
          },
        }),
      }),
    /agy text callback exploded/,
  );

  const claudeBin = await writeFakeCli(
    dir,
    'claude',
    `console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runClaudeStreamAdapter({
        bin: claudeBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        permissionMode: 'on-request',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageComplete: async () => {
            throw new Error('claude callback exploded');
          },
        }),
      }),
    /claude callback exploded/,
  );

  const piBin = await writeFakeCli(
    dir,
    'pi',
    `console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runPiRpcAdapter({
        bin: piBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('pi callback exploded');
          },
        }),
      }),
    /pi callback exploded/,
  );

  const dshBin = await writeFakeCli(
    dir,
    'dsh',
    `console.log('hello from dsh');`,
  );
  await assert.rejects(
    () =>
      runDshHeadlessAdapter({
        bin: dshBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('dsh callback exploded');
          },
        }),
      }),
    /dsh callback exploded/,
  );

  const hermesBin = await writeFakeCli(dir, 'hermes', `console.log('hello from hermes');`);
  await assert.rejects(
    () =>
      runHermesOneShotAdapter({
        bin: hermesBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageComplete: async () => {
            throw new Error('hermes callback exploded');
          },
        }),
      }),
    /hermes callback exploded/,
  );

  const genericBin = await writeFakeCli(dir, 'generic', `console.log('hello');`);
  await assert.rejects(
    () =>
      runCliFallbackAdapter({
        bin: genericBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('generic callback exploded');
          },
        }),
      }),
    /generic callback exploded/,
  );

  const acpThrowBin = await writeFakeCli(
    dir,
    'acp-throw',
    `const readline = require('node:readline');
     readline.createInterface({ input: process.stdin }).on('line', (line) => {
       const msg = JSON.parse(line);
       if (msg.method === 'initialize') {
         console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
       } else if (msg.method === 'session/new') {
         console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }));
       } else if (msg.method === 'session/prompt') {
         console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'boom' } } } }));
         console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { usage: { total_tokens: 1 } } }));
       }
     });`,
  );
  let acpCompleted = false;
  let acpUsage = false;
  await assert.rejects(
    () =>
      runAcpAdapter({
        agentDef: {
          id: 'fake-acp',
          label: 'FakeACP',
          bin: 'fake-acp',
          acpArgs: ['--acp'],
          installed: true,
          models: [],
          description: 'test',
          supportsMcp: true,
        } as unknown as BuiltinAgentDef,
        bin: acpThrowBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        permissionMode: 'on-request',
        mcpServers: [],
        signal: new AbortController().signal,
        callbacks: noopCallbacks({
          onMessageDelta: async () => {
            throw new Error('acp callback exploded');
          },
          onUsageUpdate: async () => {
            acpUsage = true;
          },
          onMessageComplete: async () => {
            acpCompleted = true;
          },
        }),
      }),
    /acp callback exploded/,
  );
  assert.equal(acpUsage, false, 'onUsageUpdate must not run after queued ACP callback failure');
  assert.equal(acpCompleted, false, 'onMessageComplete must not run after queued ACP callback failure');

  await delay(30);
  assert.deepEqual(unhandled, []);
});

test('abort waits for exiting CLI before rejecting and before removing Claude MCP config', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await makeTempDir(t, 'opentv-b5-abort-');
  const unhandled = trackUnhandledRejections(t);

  const claudeMarker = path.join(dir, 'claude-exit.json');
  const claudeBin = await writeFakeCli(
    dir,
    'claude-abort',
    `const fs = require('node:fs');
     const idx = process.argv.indexOf('--mcp-config');
     const cfgPath = idx >= 0 ? process.argv[idx + 1] : '';
     process.on('SIGTERM', () => {
       setTimeout(() => {
         fs.writeFileSync(${JSON.stringify(claudeMarker)}, JSON.stringify({
           pid: process.pid,
           mcpExistsAtExit: cfgPath ? fs.existsSync(cfgPath) : false,
         }));
         process.exit(0);
       }, 120);
     });
     console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
     setInterval(() => {}, 1000);`,
  );
  const claudeAc = new AbortController();
  const claudePromise = runClaudeStreamAdapter({
    bin: claudeBin,
    cwd: dir,
    prompt: 'hi',
    mode: 'auto',
    permissionMode: 'auto',
    mcpUrl: 'http://127.0.0.1:1/mcp',
    signal: claudeAc.signal,
    callbacks: noopCallbacks({
      onThreadId: async () => {
        claudeAc.abort();
      },
    }),
  });
  await assert.rejects(claudePromise, /Agent conversation stopped/);
  assert.equal(existsSync(claudeMarker), true, 'abort must wait for child exit before rejecting');
  const claudeState = JSON.parse(readFileSync(claudeMarker, 'utf8')) as { pid: number; mcpExistsAtExit: boolean };
  assert.equal(claudeState.mcpExistsAtExit, true, 'temp mcp.json must still exist while child is exiting');
  assert.equal(isPidAlive(claudeState.pid), false);

  const codexMarker = path.join(dir, 'codex-exit.txt');
  const codexBin = await writeFakeCli(
    dir,
    'codex-abort',
    `const fs = require('node:fs');
     if (process.argv[2] === 'app-server') process.exit(1);
     process.on('SIGTERM', () => {
       setTimeout(() => { fs.writeFileSync(${JSON.stringify(codexMarker)}, String(process.pid)); process.exit(0); }, 100);
     });
     console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
     setInterval(() => {}, 1000);`,
  );
  const codexAc = new AbortController();
  await assert.rejects(
    () =>
      runCodexTurnAdapter({
        bin: codexBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'canvas-only',
        permissionMode: 'on-request',
        signal: codexAc.signal,
        callbacks: noopCallbacks({
          onThreadId: async () => {
            codexAc.abort();
          },
        }),
      }),
    /Agent conversation stopped/,
  );
  assert.equal(existsSync(codexMarker), true);
  assert.equal(isPidAlive(Number(readFileSync(codexMarker, 'utf8'))), false);
  assert.deepEqual(unhandled, []);
});

test('idle timeout kills hung CLI scripts across adapters and resets while output arrives', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await makeTempDir(t, 'opentv-b5-timeout-');
  const unhandled = trackUnhandledRejections(t);

  const sharedHung = path.join(dir, 'hung-cli');
  await writeFile(
    sharedHung,
    `#!/bin/sh
if [ "$1" = "--noop" ]; then exit 0; fi
if [ "$1" = "app-server" ]; then exit 1; fi
printf '%s' "$$" > "./cli.pid"
exec sleep 30
`,
    'utf8',
  );
  await chmod(sharedHung, 0o755);
  // Warm up macOS script scanning once before starting short watchdog timers.
  execFileSync(sharedHung, ['--noop'], { stdio: 'ignore' });

  const cases: Array<{ name: string; run: (cwd: string) => Promise<void> }> = [
    {
      name: 'codex-exec',
      run: (cwd) =>
        runCodexTurnAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'canvas-only',
          permissionMode: 'on-request',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'claude',
      run: (cwd) =>
        runClaudeStreamAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          permissionMode: 'on-request',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'acp',
      run: (cwd) =>
        runAcpAdapter({
          agentDef: {
            id: 'fake-acp',
            label: 'FakeACP',
            bin: 'fake-acp',
            acpArgs: ['--acp'],
            installed: true,
            models: [],
            description: 'test',
            supportsMcp: true,
          } as unknown as BuiltinAgentDef,
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          permissionMode: 'on-request',
          mcpServers: [],
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'agy',
      run: (cwd) =>
        runAgyStreamJsonAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          permissionMode: 'on-request',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'pi',
      run: (cwd) =>
        runPiRpcAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'dsh',
      run: (cwd) =>
        runDshHeadlessAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'hermes',
      run: (cwd) =>
        runHermesOneShotAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
    {
      name: 'fallback',
      run: (cwd) =>
        runCliFallbackAdapter({
          bin: sharedHung,
          cwd,
          prompt: 'hi',
          mode: 'plan',
          idleTimeoutMs: 250,
          maxTimeoutMs: 2000,
          signal: new AbortController().signal,
          callbacks: noopCallbacks(),
        }),
    },
  ];

  await Promise.all(
    cases.map(async (c) => {
      const caseDir = await makeTempDir(t, `opentv-b5-t-${c.name}-`);
      await assert.rejects(() => c.run(caseDir), /timed out.*\(idle\)/, c.name);
      const pid = Number(readFileSync(path.join(caseDir, 'cli.pid'), 'utf8'));
      assert.equal(await waitForExit(pid), true, `${c.name} hung child pid ${pid} must be terminated`);
    }),
  );

  // Output activity keeps watchdog alive until completion.
  const chattyBin = await writeFakeCli(
    dir,
    'chatty-hermes',
    `if (process.argv.includes('--noop')) process.exit(0);
     let count = 0;
     process.stdout.write('chunk-0\\n');
     const timer = setInterval(() => {
       process.stdout.write('chunk-' + (++count) + '\\n');
       if (count >= 4) { clearInterval(timer); process.exit(0); }
     }, 160);`,
  );
  execFileSync(chattyBin, ['--noop'], { stdio: 'ignore' });
  let output = '';
  await runHermesOneShotAdapter({
    bin: chattyBin,
    cwd: dir,
    prompt: 'hi',
    mode: 'plan',
    idleTimeoutMs: 420,
    maxTimeoutMs: 3000,
    signal: new AbortController().signal,
    callbacks: noopCallbacks({
      onMessageComplete: async (_id, text) => {
        output = text;
      },
    }),
  });
  assert.match(output, /chunk-4/);
  assert.deepEqual(unhandled, []);
});

test('stdout overflow terminates child cleanly with CliOutputLimitError', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await makeTempDir(t, 'opentv-b5-overflow-');
  const unhandled = trackUnhandledRejections(t);

  const dshPidFile = path.join(dir, 'dsh-overflow.pid');
  const dshBin = await writeFakeCli(
    dir,
    'dsh-overflow',
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(dshPidFile)}, String(process.pid));
     process.stdout.write('x'.repeat(2048));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runDshHeadlessAdapter({
        bin: dshBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        maxOutputBytes: 4096,
        maxLineBytes: 512,
        signal: new AbortController().signal,
        callbacks: noopCallbacks(),
      }),
    (err: unknown) => err instanceof CliOutputLimitError && err.kind === 'line',
  );
  assert.equal(await waitForExit(Number(readFileSync(dshPidFile, 'utf8'))), true);

  const hermesPidFile = path.join(dir, 'hermes-overflow.pid');
  const hermesBin = await writeFakeCli(
    dir,
    'hermes-overflow',
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(hermesPidFile)}, String(process.pid));
     for (let i = 0; i < 10; i++) process.stdout.write('a'.repeat(100) + '\\n');
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runHermesOneShotAdapter({
        bin: hermesBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        maxOutputBytes: 400,
        maxLineBytes: 200,
        signal: new AbortController().signal,
        callbacks: noopCallbacks(),
      }),
    (err: unknown) => err instanceof CliOutputLimitError && err.kind === 'total',
  );
  assert.equal(await waitForExit(Number(readFileSync(hermesPidFile, 'utf8'))), true);

  const fallbackPidFile = path.join(dir, 'fallback-overflow.pid');
  const fallbackBin = await writeFakeCli(
    dir,
    'fallback-overflow',
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(fallbackPidFile)}, String(process.pid));
     process.stdout.write('你'.repeat(200));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runCliFallbackAdapter({
        bin: fallbackBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        maxOutputBytes: 1000,
        maxLineBytes: 300, // 200 * 3 = 600 UTF-8 bytes > 300
        signal: new AbortController().signal,
        callbacks: noopCallbacks(),
      }),
    (err: unknown) => err instanceof CliOutputLimitError && err.kind === 'line',
  );
  assert.equal(await waitForExit(Number(readFileSync(fallbackPidFile, 'utf8'))), true);

  const agyPidFile = path.join(dir, 'agy-overflow.pid');
  const agyBin = await writeFakeCli(
    dir,
    'agy-overflow',
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(agyPidFile)}, String(process.pid));
     process.stdout.write('z'.repeat(1024));
     setInterval(() => {}, 1000);`,
  );
  await assert.rejects(
    () =>
      runAgyStreamJsonAdapter({
        bin: agyBin,
        cwd: dir,
        prompt: 'hi',
        mode: 'plan',
        permissionMode: 'on-request',
        maxOutputBytes: 4096,
        maxLineBytes: 512,
        signal: new AbortController().signal,
        callbacks: noopCallbacks(),
      }),
    (err: unknown) => err instanceof CliOutputLimitError && err.kind === 'line',
  );
  assert.equal(await waitForExit(Number(readFileSync(agyPidFile, 'utf8'))), true);
  assert.deepEqual(unhandled, []);
});
