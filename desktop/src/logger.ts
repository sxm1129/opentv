import { appendFileSync, existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { classifyTrackingError } from '../../shared/tracking-config.ts';

export const streams = ['main', 'sidecar', 'renderer', 'updater'] as const;
type Stream = typeof streams[number];
const levels = ['debug', 'info', 'warn', 'error'] as const;
type Level = typeof levels[number];
export const maxBytes = 2 * 1024 * 1024;
const previousLog = (stream: Stream) => stream + '.previous.log';
export const sidecarRotations = ['sidecar.1.log', 'sidecar.2.log'];
export const rotations = [...streams.map(stream => stream + '.1.log'), sidecarRotations[1]];
export const archivedLogFiles = [...streams.map(previousLog), ...rotations];
export const logFiles = [...streams.map(stream => stream + '.log'), ...archivedLogFiles];

export function redactDesktopText(text: string) {
  const sanitized = text.replace(/(?:https?|file):\/\/\S+|(?:[A-Za-z]:)?[/\\][^\r\n]*/gi, '[path]')
    .replace(/(?<![a-z0-9_-])[a-z0-9_-]*?(?:authorization|cookie|password|secret|api[_-]?key|token|prompt|dialogue|script)\b["']?\s*[:=].*/gi, '[redacted]')
    .replace(/\b(?:Bearer\s+|Basic\s+|sk[-_]|eyJ|gh[pousr]_|github_pat_|AKIA)\S+/gi, '[redacted]');
  return sanitized.includes('@') ? sanitized.replace(/\S{1,128}@\S+/g, '[email]') : sanitized;
}

// Process output can contain arbitrary scripts, multi-line prompts and split credentials.
// Project it to known signals before writing anything, even in debug mode.
function signal(value: unknown) {
  const text = value instanceof Error
    ? String((value as NodeJS.ErrnoException).code ?? '').slice(0, 64) + ' ' + value.message.slice(0, 4096)
    : typeof value === 'string' ? value.slice(0, 4096) : '';
  const code = /\b(ENOSPC|EACCES|EPERM|EADDRINUSE|EROFS|EMFILE|ENOENT|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|ENOMEM)\b/.exec(text);
  const phase = /^OpenTV server listening/m.test(text) ? 'listening'
    : text.startsWith('Differential download:') ? 'differential'
    : text.startsWith('Cannot download differentially') ? 'full_fallback'
    : text.startsWith('Checking for update') ? 'checking'
    : text.startsWith('Downloading update') ? 'downloading'
    : text.startsWith('Update for version') ? 'available'
    : text.startsWith('Update has already been downloaded') ? 'cached'
    : undefined;
  const error = value as { statusCode?: unknown; status?: unknown } | null;
  const status = error?.statusCode ?? error?.status ??
    Number(/\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:Code)?)[:= ]+([1-5]\d\d)\b/i.exec(text)?.[1]);
  return {
    category: classifyTrackingError(text || value), phase, code: code?.[1],
    status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
  };
}

export class DesktopLogger {
  readonly dir: string;
  private readonly correlation: string;
  private readonly threshold: number;
  private readonly limit: number;
  private readonly recent = new Map<string, number>();

  constructor(dir: string, level = process.env.OPENTV_LOG_LEVEL, limit = maxBytes, correlation = '-') {
    this.correlation = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(correlation) ? correlation : '-';
    this.dir = dir;
    this.limit = limit;
    this.threshold = levels.includes(level as Level) ? levels.indexOf(level as Level) : 1;
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* fail-open: read-only profile */ }
    for (const stream of streams) this.previous(stream);
  }

  private previous(stream: Stream) {
    try {
      renameSync(path.join(this.dir, stream + '.log'), path.join(this.dir, previousLog(stream)));
    } catch { /* fail-open: missing or locked; keep appending to original file */ }
  }

  state(file: 'session-state.json' | 'crash-marker.json' | 'gpu-info.json', value: unknown) {
    try {
      const target = path.join(this.dir, file);
      if (existsSync(target) && !lstatSync(target).isFile()) return;
      writeFileSync(target, JSON.stringify(value), { mode: 0o600 });
    } catch { /* fail-open: diagnostics must survive ENOSPC/EMFILE */ }
  }

  // Only internal event labels and already validated metadata belong here.
  log(stream: Stream, level: Level, event: string, fields?: object) {
    if (levels.indexOf(level) < this.threshold) return;
    try {
      const line = new Date().toISOString() + ' ' + level + ' ' + stream + ' ' + this.correlation + ' ' +
        redactDesktopText(event + (fields ? ' ' + JSON.stringify(fields) : '')).slice(0, 4096) + '\n';
      const file = path.join(this.dir, stream + '.log');
      const stat = existsSync(file) ? lstatSync(file) : undefined;
      if (stat && !stat.isFile()) return;
      if (stat && stat.size + Buffer.byteLength(line) > this.limit) {
        if (stream === 'sidecar') {
          const older = path.join(this.dir, sidecarRotations[0]);
          if (existsSync(older)) renameSync(older, path.join(this.dir, sidecarRotations[1]));
          renameSync(file, older);
        } else {
          renameSync(file, path.join(this.dir, stream + '.1.log'));
        }
      }
      appendFileSync(file, line, { mode: 0o600 });
    } catch { /* fail-open: never turn a logging failure into a process failure */ }
  }

  output(stream: 'sidecar' | 'updater', level: Level, value: unknown) {
    try {
      const fields = signal(value);
      const key = stream + level + JSON.stringify(fields);
      if (Date.now() - (this.recent.get(key) ?? 0) < 1000) return;
      if (this.recent.size >= 128) this.recent.clear();
      this.recent.set(key, Date.now());
      this.log(stream, level, 'output', fields);
    } catch { /* fail-open: ignore malformed log arguments */ }
  }

  updater = {
    debug: (v: unknown) => this.output('updater', 'debug', v),
    info: (v: unknown) => this.output('updater', 'info', v),
    warn: (v: unknown) => this.output('updater', 'warn', v),
    error: (v: unknown) => this.output('updater', 'error', v),
  };
}
