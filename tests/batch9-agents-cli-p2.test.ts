import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { getBoolFlag, hasFlag, parseArgv, type ParsedArgv } from '../cli/args.ts';
import { integrationConfig } from '../integrations/dsh/config.ts';
import {
  runClaudeStreamAdapter,
  runCliFallbackAdapter,
  runCodexTurnAdapter,
  type ProviderAdapterCallbacks,
} from '../server/agents/adapters.ts';
import {
  CappedTextBuffer,
  CliOutputLimitError,
  findUnsafePlanModeFlag,
} from '../server/agents/cli-process.ts';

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

describe('Batch 9 P2: CappedTextBuffer lone CR handling', () => {
  it('handles split CRLF, empty chunks, and consecutive lone CR accurately for strings', () => {
    const crlf = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 5 });
    crlf.track('12345\r');
    crlf.track('\n');
    crlf.track('12345\r');
    crlf.track('');
    crlf.track('\n');
    assert.equal(crlf.byteLength, 14);

    const trailingCrThenCrlf = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 5 });
    trailingCrThenCrlf.track('12345\r');
    assert.throws(
      () => trailingCrThenCrlf.track('\r\n'),
      (err: unknown) => {
        assert.ok(err instanceof CliOutputLimitError);
        assert.equal(err.kind, 'line');
        assert.equal(err.actualBytes, 6);
        return true;
      },
    );

    const exactCrPair = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 2 });
    exactCrPair.track('a\r');
    exactCrPair.track('\r');
    exactCrPair.track('\n');
    assert.equal(exactCrPair.byteLength, 4);

    const fullActual = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 6 });
    fullActual.track('12345\r');
    assert.throws(
      () => fullActual.track('xy'),
      (err: unknown) => {
        assert.ok(err instanceof CliOutputLimitError);
        assert.equal(err.kind, 'line');
        assert.equal(err.actualBytes, 8);
        return true;
      },
    );

    const bypass = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 10 });
    bypass.track('12345\r');
    for (let i = 0; i < 5; i++) bypass.track('\r');
    // Line holds '12345' + 5 counted lone '\r' = 10 bytes, plus 1 pending '\r'.
    assert.throws(
      () => bypass.track('\r'),
      (err: unknown) => {
        assert.ok(err instanceof CliOutputLimitError);
        assert.equal(err.kind, 'line');
        assert.equal(err.actualBytes, 11);
        return true;
      },
    );
  });

  it('handles split CRLF, empty buffers, and consecutive lone CR accurately for Buffers', () => {
    const crlf = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 5 });
    crlf.track(Buffer.from('12345\r'));
    crlf.track(Buffer.alloc(0));
    crlf.track(Buffer.from('\n'));
    crlf.track(Buffer.from('12345\r'));
    crlf.track(Buffer.from('\n'));
    assert.equal(crlf.byteLength, 14);

    const trailingCrThenCrlf = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 5 });
    trailingCrThenCrlf.track(Buffer.from('12345\r'));
    assert.throws(
      () => trailingCrThenCrlf.track(Buffer.from('\r\n')),
      (err: unknown) => {
        assert.ok(err instanceof CliOutputLimitError);
        assert.equal(err.kind, 'line');
        assert.equal(err.actualBytes, 6);
        return true;
      },
    );

    const bypass = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 10 });
    bypass.track(Buffer.from('12345\r'));
    for (let i = 0; i < 5; i++) bypass.track(Buffer.from('\r'));
    assert.throws(
      () => bypass.track(Buffer.from('\r')),
      (err: unknown) => {
        assert.ok(err instanceof CliOutputLimitError);
        assert.equal(err.kind, 'line');
        assert.equal(err.actualBytes, 11);
        return true;
      },
    );
  });

  it('resets line tracking state when flushRemainder clears an end-of-stream lone CR', () => {
    const buf = new CappedTextBuffer({ maxTotalBytes: 200, maxLineBytes: 5 });
    assert.deepEqual(buf.pushLines('12345\r'), []);
    assert.equal(buf.flushRemainder(), '12345\r');
    assert.deepEqual(buf.pushLines('12345\n'), ['12345']);
  });
});

describe('Batch 9 P2: adapters silent non-zero exit after partial progress', () => {
  it('Codex exec rejects non-zero/signal exit without turn.completed, resolves with turn.completed or exit 0', {
    skip: process.platform === 'win32',
  }, async (t) => {
    const dir = await makeTempDir(t, 'opentv-b9-codex-');
    const makeCodex = (name: string, tail: string) =>
      writeFakeCli(
        dir,
        name,
        `if (process.argv[2] === 'app-server') process.exit(1);
         console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'partial reply' } }));
         ${tail}`,
      );

    const exit1 = await makeCodex('codex-exit1', 'process.exit(1);');
    await assert.rejects(
      () => runCodexTurnAdapter({
        bin: exit1, cwd: dir, prompt: 'hi', mode: 'canvas-only', permissionMode: 'on-request',
        signal: new AbortController().signal, callbacks: noopCallbacks(),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { exitCode?: number }).exitCode, 1);
        return true;
      },
    );

    const sigterm = await makeCodex('codex-sigterm', 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 1000);');
    await assert.rejects(
      () => runCodexTurnAdapter({
        bin: sigterm, cwd: dir, prompt: 'hi', mode: 'canvas-only', permissionMode: 'on-request',
        signal: new AbortController().signal, callbacks: noopCallbacks(),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { exitSignal?: string }).exitSignal, 'SIGTERM');
        return true;
      },
    );

    const completedThenExit1 = await makeCodex(
      'codex-completed-exit1',
      'console.log(JSON.stringify({ type: "turn.completed" })); process.exit(1);',
    );
    await runCodexTurnAdapter({
      bin: completedThenExit1, cwd: dir, prompt: 'hi', mode: 'canvas-only', permissionMode: 'on-request',
      signal: new AbortController().signal, callbacks: noopCallbacks(),
    });

    const exit0 = await makeCodex('codex-exit0', 'process.exit(0);');
    await runCodexTurnAdapter({
      bin: exit0, cwd: dir, prompt: 'hi', mode: 'canvas-only', permissionMode: 'on-request',
      signal: new AbortController().signal, callbacks: noopCallbacks(),
    });
  });

  it('Claude stream rejects non-zero/signal exit without result, resolves with clean result or exit 0', {
    skip: process.platform === 'win32',
  }, async (t) => {
    const dir = await makeTempDir(t, 'opentv-b9-claude-');
    const makeClaude = (name: string, tail: string) =>
      writeFakeCli(
        dir,
        name,
        `console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } } }));
         console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }));
         ${tail}`,
      );

    const exit1 = await makeClaude('claude-exit1', 'process.exit(1);');
    await assert.rejects(
      () => runClaudeStreamAdapter({
        bin: exit1, cwd: dir, prompt: 'hi', mode: 'plan', permissionMode: 'on-request',
        signal: new AbortController().signal, callbacks: noopCallbacks(),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { exitCode?: number }).exitCode, 1);
        return true;
      },
    );

    const sigterm = await makeClaude('claude-sigterm', 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 1000);');
    await assert.rejects(
      () => runClaudeStreamAdapter({
        bin: sigterm, cwd: dir, prompt: 'hi', mode: 'plan', permissionMode: 'on-request',
        signal: new AbortController().signal, callbacks: noopCallbacks(),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { exitSignal?: string }).exitSignal, 'SIGTERM');
        return true;
      },
    );

    const resultThenExit1 = await makeClaude(
      'claude-result-exit1',
      'console.log(JSON.stringify({ type: "result", result: "done", is_error: false })); process.exit(1);',
    );
    await runClaudeStreamAdapter({
      bin: resultThenExit1, cwd: dir, prompt: 'hi', mode: 'plan', permissionMode: 'on-request',
      signal: new AbortController().signal, callbacks: noopCallbacks(),
    });

    const exit0 = await makeClaude('claude-exit0', 'process.exit(0);');
    await runClaudeStreamAdapter({
      bin: exit0, cwd: dir, prompt: 'hi', mode: 'plan', permissionMode: 'on-request',
      signal: new AbortController().signal, callbacks: noopCallbacks(),
    });
  });
});

describe('Batch 9 P2: plan-mode unsafe flag detection', () => {
  it('blocks =-form auto-approve flags and unsafe permission/approval/sandbox values while allowing safe flags', async (t) => {
    const blockedCases: string[][] = [
      ['--yes=true'],
      ['--yes-always=1'],
      ['-y=true'],
      ['--yolo=1'],
      ['--dangerously-skip-permissions=true'],
      ['--dangerously-bypass-approvals-and-sandbox'],
      ['--bypass-permissions=1'],
      ['--auto-approve=always'],
      ['--full-auto=true'],
      ['--allow-all=true'],
      ['--permission-mode=bypassPermissions'],
      ['--permission-mode', 'bypassPermissions'],
      ['--permission-mode="acceptEdits"'],
      ['--approval-mode=yolo'],
      ['--approval-mode', 'auto-edit'],
      ['--sandbox=danger-full-access'],
      ['-s', 'danger-full-access'],
      ['--sandbox=none'],
    ];
    for (const args of blockedCases) {
      assert.ok(findUnsafePlanModeFlag(args), `expected block for ${JSON.stringify(args)}`);
    }

    const allowedCases: string[][] = [
      ['--permission-mode=plan'],
      ['--permission-mode', 'plan'],
      ['--sandbox=read-only'],
      ['-s', 'read-only'],
      ['-s', 'none'],
      ['--prompt=please say --yes'],
      ['--model=claude-sonnet-4'],
    ];
    for (const args of allowedCases) {
      assert.equal(findUnsafePlanModeFlag(args), undefined, `expected allow for ${JSON.stringify(args)}`);
    }

    const dir = await makeTempDir(t, 'opentv-b9-plan-');
    const fakeBin = await writeFakeCli(dir, 'custom-cli', 'console.log("should not run");');
    for (const customStartArgs of [['--yes=true'], ['--permission-mode=bypassPermissions'], ['--sandbox', 'danger-full-access']]) {
      await assert.rejects(
        () => runCliFallbackAdapter({
          bin: fakeBin, cwd: dir, prompt: 'hi', mode: 'plan', customStartArgs,
          signal: new AbortController().signal, callbacks: noopCallbacks(),
        }),
        /unsafe auto-approve flag/i,
      );
    }
  });
});

describe('Batch 9 P2: DSH integrationConfig OPENTV_HOST collision', () => {
  it('ignores OPENTV_HOST=dsh and unrelated HOST, honoring OPENTV_BIND_HOST strictly', () => {
    const dshEnv = integrationConfig('/tmp/opentv-root', {
      HOME: '/tmp/fake-home',
      OPENTV_HOST: 'dsh',
    });
    assert.equal(dshEnv.host, '127.0.0.1');
    assert.equal(dshEnv.studioOrigin, 'http://127.0.0.1:41730');

    const withBindHost = integrationConfig('/tmp/opentv-root', {
      HOME: '/tmp/fake-home',
      OPENTV_HOST: 'dsh',
      HOST: 'macbook.local',
      OPENTV_BIND_HOST: 'localhost',
    });
    assert.equal(withBindHost.host, 'localhost');
    assert.equal(withBindHost.studioOrigin, 'http://localhost:41730');

    const ipv6 = integrationConfig('/tmp/opentv-root', {
      HOME: '/tmp/fake-home',
      OPENTV_BIND_HOST: '::1',
    });
    assert.equal(ipv6.host, '[::1]');

    const unrelatedHost = integrationConfig('/tmp/opentv-root', {
      HOME: '/tmp/fake-home',
      OPENTV_HOST: 'dsh',
      HOST: 'macbook.local',
    });
    assert.equal(unrelatedHost.host, '127.0.0.1');

    assert.throws(
      () => integrationConfig('/tmp/opentv-root', { HOME: '/tmp/fake-home', OPENTV_BIND_HOST: 'evil.com' }),
      /Invalid loopback host/,
    );
  });
});

describe('Batch 9 P2: cli/args.ts --no-<flag> last-flag-wins ordering', () => {
  it('respects argv order for negated boolean flags while preserving hasFlag and positionals', () => {
    const openThenNoOpen = parseArgv(['open', 'proj-1', '--open', '--no-open']);
    assert.deepEqual(openThenNoOpen.positionals, ['open', 'proj-1']);
    assert.equal(getBoolFlag(openThenNoOpen, 'open', true), false);
    assert.equal(hasFlag(openThenNoOpen, 'no-open'), true);
    assert.equal(hasFlag(openThenNoOpen, 'open'), true);

    const noOpenThenOpen = parseArgv(['open', 'proj-1', '--no-open', '--open']);
    assert.equal(getBoolFlag(noOpenThenOpen, 'open', false), true);

    assert.equal(getBoolFlag(parseArgv(['login', '--wait', '--no-wait']), 'wait', true), false);
    assert.equal(hasFlag(parseArgv(['login', '--wait', '--no-wait']), 'no-wait'), true);
    assert.equal(getBoolFlag(parseArgv(['login', '--no-wait', '--wait']), 'wait', false), true);

    assert.equal(getBoolFlag(parseArgv(['video', '--audio', '--no-audio']), 'audio', true), false);
    assert.equal(getBoolFlag(parseArgv(['video', '--no-audio', '--audio']), 'audio', false), true);

    assert.equal(getBoolFlag(parseArgv(['status', '--update-check', '--no-update-check']), 'update-check', true), false);
    assert.equal(getBoolFlag(parseArgv(['status', '--no-update-check', '--update-check']), 'update-check', false), true);

    assert.equal(getBoolFlag(parseArgv(['--no-open=false']), 'open', false), true);
    assert.equal(getBoolFlag(parseArgv(['--no-open=0']), 'open', false), true);
    assert.equal(getBoolFlag(parseArgv(['--no-update-check=false']), 'update-check', false), true);

    assert.equal(getBoolFlag(parseArgv(['--foo', '--no-foo']), 'foo', true), false);
    assert.equal(getBoolFlag(parseArgv(['--no-foo', '--foo']), 'foo', false), true);

    const afterDash = parseArgv(['--open', '--', '--no-open']);
    assert.deepEqual(afterDash.positionals, ['--no-open']);
    assert.equal(getBoolFlag(afterDash, 'open', false), true);

    const manual: ParsedArgv = {
      positionals: [],
      flags: new Map([['no-open', [true]]]),
    };
    assert.equal(getBoolFlag(manual, 'open', true), false);
  });
});
