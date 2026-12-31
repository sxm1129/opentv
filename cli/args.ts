import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const CLI_EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  CONFLICT: 4,
} as const;

export type CliExitCode = (typeof CLI_EXIT)[keyof typeof CLI_EXIT];

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: CliExitCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: {
      exitCode?: CliExitCode;
      hint?: string;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = options.exitCode ?? CLI_EXIT.ERROR;
    this.hint = options.hint;
    this.details = options.details;
  }
}

export interface ParsedArgv {
  positionals: string[];
  flags: Map<string, Array<string | boolean>>;
}

const SHORT_FLAG_ALIASES: Record<string, string> = {
  h: 'help',
  v: 'version',
  p: 'project',
  c: 'canvas',
  o: 'out',
  q: 'quiet',
  f: 'input',
  m: 'model',
  r: 'ref',
  d: 'duration',
  a: 'aspect',
};

const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'json',
  'human',
  'quiet',
  'schema',
  'dry-run',
  'wait',
  'no-wait',
  'open',
  'no-open',
  'no-launch',
  'web',
  'use',
  'activate',
  'summary',
  'all',
  'run',
  'force',
  'refresh',
  'available-only',
  'first-last-frame',
  'ref-images',
  'audio-output',
  'create-node',
  'create-nodes',
  'create-presets',
  'stop-on-error',
  'audio',
  'no-audio',
  'local',
  'include-models',
  'auto',
  'no-skills',
  'update-check',
  'no-update-check',
]);

type FlagEntry = { name: string; value: string | boolean };
const flagOrders = new WeakMap<ParsedArgv, FlagEntry[]>();

function pushFlag(
  flags: Map<string, Array<string | boolean>>,
  order: FlagEntry[],
  name: string,
  value: string | boolean,
): void {
  const list = flags.get(name);
  if (list) {
    list.push(value);
  } else {
    flags.set(name, [value]);
  }
  order.push({ name, value });
}

function coerceBoolFlag(value: string | boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  return Boolean(value);
}

function isNegativeNumberToken(token: string): boolean {
  return /^-\d+(?:\.\d+)?$/.test(token);
}

export function parseArgv(argv: readonly string[]): ParsedArgv {
  const positionals: string[] = [];
  const flags = new Map<string, Array<string | boolean>>();
  const order: FlagEntry[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eqIdx = body.indexOf('=');
      if (eqIdx !== -1) {
        const name = body.slice(0, eqIdx);
        const rawVal = body.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(name) && (rawVal === 'true' || rawVal === 'false')) {
          pushFlag(flags, order, name, rawVal === 'true');
        } else {
          pushFlag(flags, order, name, rawVal);
        }
        continue;
      }
      const name = body;
      if (name === 'json') {
        const next = argv[i + 1];
        if (next !== undefined && next.trimStart().startsWith('{')) {
          pushFlag(flags, order, name, next);
          i += 1;
        } else {
          pushFlag(flags, order, name, true);
        }
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (name.startsWith('no-') && name !== 'no-open' && name !== 'no-wait' && name !== 'no-launch' && name !== 'no-audio' && name !== 'no-skills') {
          pushFlag(flags, order, name.slice(3), false);
        } else {
          pushFlag(flags, order, name, true);
        }
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && (next === '-' || isNegativeNumberToken(next) || !next.startsWith('-'))) {
        pushFlag(flags, order, name, next);
        i += 1;
      } else {
        pushFlag(flags, order, name, true);
      }
      continue;
    }
    if (token.startsWith('-') && token.length === 2 && !isNegativeNumberToken(token)) {
      const short = token.slice(1);
      const mapped = SHORT_FLAG_ALIASES[short];
      if (!mapped) {
        throw new CliError('USAGE_ERROR', `Unknown short option: ${token}`, {
          exitCode: CLI_EXIT.USAGE,
          hint: 'Run `opentv --help` to see supported options.',
        });
      }
      if (BOOLEAN_FLAGS.has(mapped)) {
        pushFlag(flags, order, mapped, true);
      } else {
        const next = argv[i + 1];
        if (next === undefined || (next.startsWith('-') && next !== '-' && !isNegativeNumberToken(next))) {
          throw new CliError('USAGE_ERROR', `Missing value for option ${token} (--${mapped})`, {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        pushFlag(flags, order, mapped, next);
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  const parsed: ParsedArgv = { positionals, flags };
  flagOrders.set(parsed, order);
  return parsed;
}

export function getStringFlag(parsed: ParsedArgv, ...names: string[]): string | undefined {
  for (const name of names) {
    const vals = parsed.flags.get(name);
    if (!vals || vals.length === 0) continue;
    const last = vals[vals.length - 1];
    if (typeof last === 'string') return last;
    if (last === true) {
      throw new CliError('USAGE_ERROR', `Option --${name} requires a value.`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }
  }
  return undefined;
}

export function getQuickAudioFlags(parsed: ParsedArgv, kind: 'audio' | 'image' | 'video') {
  const voiceId = getStringFlag(parsed, 'voice', 'voice-id');
  const audioTrackKind = (getStringFlag(parsed, 'kind', 'track-kind') as 'voiceover' | 'bgm' | 'sfx' | undefined) ?? 'voiceover';
  const quickSpeech = kind === 'audio' && audioTrackKind === 'voiceover';
  if (quickSpeech && voiceId !== undefined && !voiceId.trim()) {
    throw new CliError('USAGE_ERROR', 'Option --voice requires a non-empty voice ID.', { exitCode: CLI_EXIT.USAGE });
  }
  return { voiceId, audioTrackKind, quickSpeech };
}

export function getStringListFlag(parsed: ParsedArgv, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const vals = parsed.flags.get(name);
    if (!vals) continue;
    for (const v of vals) {
      if (typeof v !== 'string') {
        throw new CliError('USAGE_ERROR', `Option --${name} requires a value.`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      for (const piece of v.split(',')) {
        const trimmed = piece.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

export function getBoolFlag(parsed: ParsedArgv, name: string, fallback = false): boolean {
  const order = flagOrders.get(parsed);
  if (order) {
    const negName = `no-${name}`;
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = order[i]!;
      if (entry.name === name) return coerceBoolFlag(entry.value);
      if (entry.name === negName) return !coerceBoolFlag(entry.value);
    }
    return fallback;
  }
  const neg = parsed.flags.get(`no-${name}`);
  const pos = parsed.flags.get(name);
  if (neg && neg.length > 0 && (!pos || pos.length === 0)) {
    return false;
  }
  if (!pos || pos.length === 0) return fallback;
  const last = pos[pos.length - 1];
  return last === undefined ? fallback : coerceBoolFlag(last);
}

export function hasFlag(parsed: ParsedArgv, ...names: string[]): boolean {
  return names.some((name) => {
    const vals = parsed.flags.get(name);
    return Boolean(vals && vals.length > 0);
  });
}

export function getNumberFlag(parsed: ParsedArgv, ...names: string[]): number | undefined {
  const raw = getStringFlag(parsed, ...names);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new CliError('USAGE_ERROR', `Option --${names[0]} must be a valid number, got "${raw}".`, {
      exitCode: CLI_EXIT.USAGE,
    });
  }
  return num;
}

export async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError('USAGE_ERROR', 'Expected JSON input on stdin, but stdin is an interactive terminal.', {
      exitCode: CLI_EXIT.USAGE,
      hint: 'Pipe JSON via stdin or pass --input <file.json> / --json \'{...}\'.',
    });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonInput(
  parsed: ParsedArgv,
  cwd: string,
  options: { required?: boolean; stdinReader?: () => Promise<string> } = {},
): Promise<Record<string, unknown> | undefined> {
  const inlineRaw = getStringFlag(parsed, 'payload', 'data');
  // Support --json '{...}' when --json is passed a string value (distinct from boolean --json output mode).
  const jsonVals = parsed.flags.get('json');
  const jsonStringVal = jsonVals?.find((v): v is string => typeof v === 'string');
  const inputSource = getStringFlag(parsed, 'input', 'file');

  let rawText: string | undefined;
  let sourceDesc = 'input';

  if (inputSource !== undefined) {
    if (inputSource === '-') {
      sourceDesc = 'stdin';
      rawText = await (options.stdinReader ?? readStdinText)();
    } else {
      const cleaned = inputSource.startsWith('@') ? inputSource.slice(1) : inputSource;
      const resolved = path.resolve(cwd, cleaned);
      if (!existsSync(resolved)) {
        throw new CliError('FILE_NOT_FOUND', `Input file not found: ${resolved}`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      sourceDesc = resolved;
      rawText = await readFile(resolved, 'utf8');
    }
  } else if (jsonStringVal !== undefined) {
    sourceDesc = '--json';
    rawText = jsonStringVal;
  } else if (inlineRaw !== undefined) {
    sourceDesc = '--payload';
    rawText = inlineRaw;
  }

  if (rawText === undefined) {
    if (options.required) {
      throw new CliError('USAGE_ERROR', 'Missing JSON payload. Pass --input <file.json>, --input -, or --json \'{...}\'.', {
        exitCode: CLI_EXIT.USAGE,
      });
    }
    return undefined;
  }

  try {
    const parsedJson = JSON.parse(rawText) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Root JSON value must be an object');
    }
    return parsedJson as Record<string, unknown>;
  } catch (error) {
    throw new CliError(
      'INVALID_JSON',
      `Failed to parse JSON from ${sourceDesc}: ${error instanceof Error ? error.message : String(error)}`,
      { exitCode: CLI_EXIT.USAGE },
    );
  }
}

export function classifyToolErrorExitCode(message: string, code?: string): CliExitCode {
  if (code === 'CANVAS_REVISION_CONFLICT' || /canvas revision conflict|expectedRevision/i.test(message)) {
    return CLI_EXIT.CONFLICT;
  }
  if (
    /opentv_account_login|not signed in|missing.*api key|missing.*credential|HTTP 401\b/i.test(message)
  ) {
    return CLI_EXIT.AUTH;
  }
  return CLI_EXIT.ERROR;
}
