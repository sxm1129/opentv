import type { ChildProcess } from 'node:child_process';

export const DEFAULT_CLI_IDLE_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_CLI_MAX_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_CLI_STOP_GRACE_MS = 2_000;
export const DEFAULT_CLI_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CLI_MAX_LINE_BYTES = 2 * 1024 * 1024;

export interface CliProcessOptions {
  idleTimeoutMs?: number;
  maxTimeoutMs?: number;
  stopGraceMs?: number;
  maxOutputBytes?: number;
  maxLineBytes?: number;
}

export interface CliWatchdogOptions {
  idleMs: number;
  maxMs: number;
  onTimeout: (reason: 'idle' | 'max', timeoutMs: number) => void;
}

export interface CliWatchdog {
  touch: () => void;
  dispose: () => void;
}

export function createCliWatchdog(opts: CliWatchdogOptions): CliWatchdog {
  let disposed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (maxTimer !== undefined) {
      clearTimeout(maxTimer);
      maxTimer = undefined;
    }
  };

  const fire = (reason: 'idle' | 'max', timeoutMs: number) => {
    if (disposed) return;
    disposed = true;
    clearTimers();
    opts.onTimeout(reason, timeoutMs);
  };

  const armIdle = () => {
    if (disposed || !Number.isFinite(opts.idleMs) || opts.idleMs <= 0) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fire('idle', opts.idleMs), opts.idleMs);
    idleTimer.unref?.();
  };

  armIdle();
  if (Number.isFinite(opts.maxMs) && opts.maxMs > 0) {
    maxTimer = setTimeout(() => fire('max', opts.maxMs), opts.maxMs);
    maxTimer.unref?.();
  }

  return {
    touch: () => {
      if (disposed) return;
      armIdle();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimers();
    },
  };
}

function forceKillChild(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && pid > 1 && child.exitCode === null && child.signalCode === null) {
    try {
      // SIGKILL the process group on POSIX; fall back to direct child kill if not a group leader.
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-pid, 'SIGKILL');
    } catch {
      // fail-open: group may not exist or process may already have exited
      try {
        child.kill('SIGKILL');
      } catch {
        // fail-open: process already exited between check and signal
      }
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function streamsFinished(child: ChildProcess): boolean {
  const stdoutDone = !child.stdout || child.stdout.destroyed || child.stdout.readableEnded;
  const stderrDone = !child.stderr || child.stderr.destroyed || child.stderr.readableEnded;
  return stdoutDone && stderrDone;
}

export function stopAndCloseChild(
  child: ChildProcess,
  stopFn: (child: ChildProcess) => Promise<void> | void,
  graceMs = DEFAULT_CLI_STOP_GRACE_MS,
): Promise<void> {
  const safeGraceMs = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : DEFAULT_CLI_STOP_GRACE_MS;
  const killWaitMs = Math.max(100, Math.min(safeGraceMs, 500));

  let stopPromise: Promise<void>;
  try {
    stopPromise = Promise.resolve(stopFn(child)).catch(() => {
      // fail-open: grace timer escalates to SIGKILL if stopFn fails
    });
  } catch {
    // fail-open: grace timer escalates to SIGKILL if stopFn throws synchronously
    stopPromise = Promise.resolve();
  }

  if (!child.pid || child.pid <= 1) {
    return Promise.resolve();
  }
  if ((child.exitCode !== null || child.signalCode !== null) && streamsFinished(child)) {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, killWaitMs);
      timer.unref?.();
      void stopPromise.then(finish);
    });
  }

  return new Promise<void>((resolve) => {
    let done = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let finalTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (done) return;
      done = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (finalTimer !== undefined) clearTimeout(finalTimer);
      child.removeListener('close', onClose);
      resolve();
    };

    const onClose = () => {
      if (finalTimer !== undefined) clearTimeout(finalTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      finalTimer = setTimeout(finish, killWaitMs);
      finalTimer.unref?.();
      void stopPromise.then(finish);
    };

    child.once('close', onClose);
    graceTimer = setTimeout(() => {
      forceKillChild(child);
      finalTimer = setTimeout(finish, killWaitMs);
      finalTimer.unref?.();
    }, safeGraceMs);
    graceTimer.unref?.();
  });
}

export class CliOutputLimitError extends Error {
  readonly kind: 'total' | 'line';
  readonly limitBytes: number;
  readonly actualBytes: number;

  constructor(kind: 'total' | 'line', limitBytes: number, actualBytes: number) {
    super(
      kind === 'line'
        ? `CLI output line exceeded limit (${actualBytes} > ${limitBytes} bytes)`
        : `CLI output exceeded limit (${actualBytes} > ${limitBytes} bytes)`,
    );
    this.name = 'CliOutputLimitError';
    this.kind = kind;
    this.limitBytes = limitBytes;
    this.actualBytes = actualBytes;
  }
}

export interface CappedTextBufferOptions {
  maxTotalBytes?: number;
  maxLineBytes?: number;
}

export class CappedTextBuffer {
  readonly maxTotalBytes: number;
  readonly maxLineBytes: number;
  private totalBytes = 0;
  private currentLineBytes = 0;
  private pendingCr = false;
  private chunks: string[] = [];
  private remainder = '';

  constructor(options: CappedTextBufferOptions = {}) {
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_CLI_MAX_TOTAL_BYTES;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_CLI_MAX_LINE_BYTES;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  private addLineBytes(bytes: number): void {
    const nextLine = this.currentLineBytes + bytes;
    if (nextLine > this.maxLineBytes) {
      throw new CliOutputLimitError('line', this.maxLineBytes, nextLine);
    }
    this.currentLineBytes = nextLine;
  }

  private trackString(chunk: string): void {
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    const nextTotal = this.totalBytes + chunkBytes;
    if (nextTotal > this.maxTotalBytes) {
      throw new CliOutputLimitError('total', this.maxTotalBytes, nextTotal);
    }
    this.totalBytes = nextTotal;

    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf('\n', start);
      if (nl === -1) {
        const segment = chunk.slice(start);
        const endsWithCr = segment.endsWith('\r');
        const body = endsWithCr ? segment.slice(0, -1) : segment;
        this.addLineBytes((this.pendingCr ? 1 : 0) + Buffer.byteLength(body, 'utf8'));
        this.pendingCr = endsWithCr;
        return;
      }
      const raw = chunk.slice(start, nl);
      const body = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      this.addLineBytes((this.pendingCr && raw.length > 0 ? 1 : 0) + Buffer.byteLength(body, 'utf8'));
      this.pendingCr = false;
      this.currentLineBytes = 0;
      start = nl + 1;
    }
  }

  private trackBuffer(chunk: Buffer): void {
    const nextTotal = this.totalBytes + chunk.length;
    if (nextTotal > this.maxTotalBytes) {
      throw new CliOutputLimitError('total', this.maxTotalBytes, nextTotal);
    }
    this.totalBytes = nextTotal;

    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        const endsWithCr = chunk[chunk.length - 1] === 0x0d;
        const bodyBytes = chunk.length - start - (endsWithCr ? 1 : 0);
        this.addLineBytes((this.pendingCr ? 1 : 0) + bodyBytes);
        this.pendingCr = endsWithCr;
        return;
      }
      const endsWithCr = nl > start && chunk[nl - 1] === 0x0d;
      const bodyBytes = nl - start - (endsWithCr ? 1 : 0);
      this.addLineBytes((this.pendingCr && nl > start ? 1 : 0) + bodyBytes);
      this.pendingCr = false;
      this.currentLineBytes = 0;
      start = nl + 1;
    }
  }

  track(chunk: string | Buffer): void {
    if (typeof chunk === 'string') this.trackString(chunk);
    else this.trackBuffer(chunk);
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.trackString(chunk);
    this.chunks.push(chunk);
  }

  pushLines(chunk: string): string[] {
    if (!chunk) return [];
    this.trackString(chunk);
    const combined = this.remainder + chunk;
    const lines = combined.split(/\r?\n/);
    this.remainder = lines.pop() ?? '';
    return lines;
  }

  flushRemainder(): string {
    const tail = this.remainder;
    this.remainder = '';
    this.currentLineBytes = 0;
    this.pendingCr = false;
    return tail;
  }

  toString(): string {
    return this.chunks.join('');
  }
}

export interface CliTurnGuardOptions extends CliProcessOptions {
  child: ChildProcess;
  signal: AbortSignal;
  label: string;
  stopFn: (child: ChildProcess) => Promise<void> | void;
  onAbort?: () => void;
  onCleanup?: () => void;
  transformError?: (err: Error) => Error;
  resolve: () => void;
  reject: (err: Error) => void;
}

export interface CliTurnGuard {
  readonly settled: boolean;
  touch: () => void;
  attachReadline: (rl: { close: () => void }) => void;
  trackStdout: (chunk: string | Buffer) => boolean;
  appendStdout: (chunk: string) => boolean;
  readLines: (chunk: string) => string[] | null;
  flushRemainder: () => string;
  stdoutText: () => string;
  enqueue: (fn: () => Promise<unknown> | unknown) => void;
  waitQueue: () => Promise<unknown>;
  onClose: (fn: () => Promise<void> | void) => void;
  fail: (err: Error, stop?: boolean) => void;
  succeed: (stop?: boolean) => void;
}

export function createCliTurnGuard(opts: CliTurnGuardOptions): CliTurnGuard {
  let settled = false;
  let cleaned = false;
  let rl: { close: () => void } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const stopGraceMs = opts.stopGraceMs ?? DEFAULT_CLI_STOP_GRACE_MS;
  const output = new CappedTextBuffer({
    maxTotalBytes: opts.maxOutputBytes,
    maxLineBytes: opts.maxLineBytes,
  });

  let watchdog: CliWatchdog;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    opts.signal.removeEventListener('abort', handleAbort);
    watchdog.dispose();
    try {
      rl?.close();
    } catch {
      // fail-open: readline interface may already be closed
    }
    opts.onCleanup?.();
  };

  const fail = (err: Error, stop = true) => {
    if (settled) return;
    settled = true;
    cleanup();
    const out = opts.transformError ? opts.transformError(err) : err;
    if (stop) {
      void stopAndCloseChild(opts.child, opts.stopFn, stopGraceMs).then(() => opts.reject(out));
    } else {
      opts.reject(out);
    }
  };

  const succeed = (stop = true) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (stop) {
      void stopAndCloseChild(opts.child, opts.stopFn, stopGraceMs).then(() => opts.resolve());
    } else {
      opts.resolve();
    }
  };

  const handleAbort = () => {
    if (settled) return;
    try {
      opts.onAbort?.();
    } catch {
      // fail-open: abort notification is best-effort before stopping child
    }
    fail(new Error('Agent conversation stopped'), true);
  };

  watchdog = createCliWatchdog({
    idleMs: opts.idleTimeoutMs ?? DEFAULT_CLI_IDLE_TIMEOUT_MS,
    maxMs: opts.maxTimeoutMs ?? DEFAULT_CLI_MAX_TIMEOUT_MS,
    onTimeout: (reason, timeoutMs) => {
      fail(new Error(`${opts.label} timed out after ${timeoutMs}ms (${reason})`), true);
    },
  });

  opts.signal.addEventListener('abort', handleAbort, { once: true });
  if (opts.signal.aborted) handleAbort();

  const captureOutput = <T>(fn: () => T, fallback: T): T => {
    if (settled) return fallback;
    watchdog.touch();
    try {
      return fn();
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)), true);
      return fallback;
    }
  };

  return {
    get settled() {
      return settled;
    },
    touch: () => {
      if (!settled) watchdog.touch();
    },
    attachReadline: (nextRl) => {
      rl = nextRl;
      if (cleaned) {
        try {
          rl.close();
        } catch {
          // fail-open: readline interface may already be closed
        }
      }
    },
    trackStdout: (chunk) =>
      captureOutput(() => {
        output.track(chunk);
        return true;
      }, false),
    appendStdout: (chunk) =>
      captureOutput(() => {
        output.append(chunk);
        return true;
      }, false),
    readLines: (chunk) => captureOutput(() => output.pushLines(chunk), null),
    flushRemainder: () => output.flushRemainder(),
    stdoutText: () => output.toString(),
    enqueue: (fn) => {
      if (settled) return;
      queue = queue
        .then(() => {
          if (settled) return;
          return fn();
        })
        .catch((err) => {
          fail(err instanceof Error ? err : new Error(String(err)), true);
        });
    },
    waitQueue: () => queue,
    onClose: (fn) => {
      cleanup();
      void queue
        .then(async () => {
          if (settled) return;
          await fn();
        })
        .catch((err) => {
          fail(err instanceof Error ? err : new Error(String(err)), false);
        });
    },
    fail,
    succeed,
  };
}

const UNSAFE_PLAN_MODE_FLAGS_RE =
  /^(?:--yes|--yes-always|-y|--yolo|--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--bypass-permissions|--auto-approve|--full-auto|--allow-all)(?:=.*)?$/i;
const UNSAFE_PERMISSION_MODE_RE =
  /^(?:bypasspermissions|acceptedits|auto|auto[-_]?edit|auto[-_]?approve|yolo|full[-_]?auto|allow[-_]?all|dontask)$/i;
const UNSAFE_SANDBOX_MODE_RE = /^(?:danger[-_]?full[-_]?access|unrestricted|none|off|disabled)$/i;
const UNSAFE_SHORT_SANDBOX_MODE_RE = /^(?:danger[-_]?full[-_]?access|unrestricted)$/i;

function unquoteArgValue(raw: string | undefined): string | undefined {
  return raw?.trim().replace(/^(['"])(.*)\1$/, '$2');
}

export function findUnsafePlanModeFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const trimmed = args[i]!.trim();
    if (UNSAFE_PLAN_MODE_FLAGS_RE.test(trimmed)) return trimmed;
    const eqIdx = trimmed.indexOf('=');
    const flag = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx)).toLowerCase();
    const val = unquoteArgValue(eqIdx === -1 ? args[i + 1] : trimmed.slice(eqIdx + 1));
    if ((flag === '--permission-mode' || flag === '--approval-mode') && val && UNSAFE_PERMISSION_MODE_RE.test(val)) {
      return eqIdx === -1 ? `${trimmed} ${val}` : trimmed;
    }
    if (
      val &&
      ((flag === '--sandbox' && UNSAFE_SANDBOX_MODE_RE.test(val)) ||
        (flag === '-s' && UNSAFE_SHORT_SANDBOX_MODE_RE.test(val)))
    ) {
      return eqIdx === -1 ? `${trimmed} ${val}` : trimmed;
    }
  }
  return undefined;
}

export function summarizeStderrTail(stderr: string, maxLines = 3): string {
  return stderr.trim().split('\n').filter(Boolean).slice(-maxLines).join(' ');
}
