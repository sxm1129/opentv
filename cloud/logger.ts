export type CloudLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface CloudLogFields {
  event?: string;
  reqId?: string;
  wsId?: string;
  userId?: string;
  jobId?: string;
  maasJobId?: string;
  status?: number | string;
  latencyMs?: number;
  errorCategory?: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[a-zA-Z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /(?:__Host-)?opentv_sid=[^;\s]+/gi,
  /([?&](?:X-Amz-Signature|Signature|token|api[_-]?key)=)[^&\s]+/gi,
];

function redact(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, prefix?: unknown) => (typeof prefix === 'string' ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

export function formatCloudLog(level: CloudLogLevel, fields: CloudLogFields): string {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
  };
  const allow: readonly (keyof CloudLogFields)[] = [
    'event', 'reqId', 'wsId', 'userId', 'jobId', 'maasJobId', 'status', 'latencyMs', 'errorCategory',
  ];
  for (const key of allow) {
    const val = fields[key];
    if (val === undefined) continue;
    entry[key] = typeof val === 'string' ? redact(val).slice(0, 200) : val;
  }
  return JSON.stringify(entry);
}

export interface CloudLogger {
  info(fields: CloudLogFields): void;
  warn(fields: CloudLogFields): void;
  error(fields: CloudLogFields): void;
}

export function createCloudLogger(sink: (line: string) => void = (line) => { process.stderr.write(line + '\n'); }): CloudLogger {
  return {
    info: (fields) => sink(formatCloudLog('info', fields)),
    warn: (fields) => sink(formatCloudLog('warn', fields)),
    error: (fields) => sink(formatCloudLog('error', fields)),
  };
}
