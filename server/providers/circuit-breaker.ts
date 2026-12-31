export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenMaxProbes?: number;
  now?: () => number;
}

export interface CircuitCheckResult {
  allowed: boolean;
  state: CircuitState;
  retryAfterMs: number;
}

export interface CircuitSnapshot {
  providerId: string;
  modelId: string;
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  halfOpenInFlight: number;
}

interface CircuitEntry {
  providerId: string;
  modelId: string;
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  halfOpenInFlight: number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_HALF_OPEN_MAX_PROBES = 1;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const MULTIPLIER_SCALE = 10_000n;

function circuitMapKey(providerId: string, modelId: string): string {
  return `${providerId.trim().toLowerCase()}\0${modelId.trim().toLowerCase()}`;
}

/**
 * Pure per-(providerId, modelId) circuit breaker implementing closed -> open -> half_open transitions.
 */
export class ProviderCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CircuitEntry>();

  constructor(options: CircuitBreakerOptions = {}) {
    const failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const halfOpenMaxProbes = options.halfOpenMaxProbes ?? DEFAULT_HALF_OPEN_MAX_PROBES;
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError('failureThreshold must be a positive integer');
    }
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError('cooldownMs must be a non-negative finite number');
    }
    if (!Number.isInteger(halfOpenMaxProbes) || halfOpenMaxProbes < 1) {
      throw new RangeError('halfOpenMaxProbes must be a positive integer');
    }
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.halfOpenMaxProbes = halfOpenMaxProbes;
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreate(providerId: string, modelId: string): CircuitEntry {
    const key = circuitMapKey(providerId, modelId);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        providerId: providerId.trim(),
        modelId: modelId.trim(),
        state: 'closed',
        consecutiveFailures: 0,
        openedAtMs: null,
        halfOpenInFlight: 0,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private refreshState(entry: CircuitEntry, currentMs: number): void {
    if (entry.state === 'open' && entry.openedAtMs !== null && currentMs >= entry.openedAtMs + this.cooldownMs) {
      entry.state = 'half_open';
      entry.halfOpenInFlight = 0;
    }
  }

  getState(providerId: string, modelId: string): CircuitState {
    const entry = this.entries.get(circuitMapKey(providerId, modelId));
    if (!entry) return 'closed';
    this.refreshState(entry, this.now());
    return entry.state;
  }

  canExecute(providerId: string, modelId: string): CircuitCheckResult {
    const currentMs = this.now();
    const entry = this.entries.get(circuitMapKey(providerId, modelId));
    if (!entry) {
      return { allowed: true, state: 'closed', retryAfterMs: 0 };
    }
    this.refreshState(entry, currentMs);
    if (entry.state === 'closed') {
      return { allowed: true, state: 'closed', retryAfterMs: 0 };
    }
    if (entry.state === 'open') {
      const retryAfterMs = entry.openedAtMs === null ? 0 : Math.max(0, entry.openedAtMs + this.cooldownMs - currentMs);
      return { allowed: false, state: 'open', retryAfterMs };
    }
    if (entry.halfOpenInFlight < this.halfOpenMaxProbes) {
      entry.halfOpenInFlight += 1;
      return { allowed: true, state: 'half_open', retryAfterMs: 0 };
    }
    return { allowed: false, state: 'half_open', retryAfterMs: 0 };
  }

  recordSuccess(providerId: string, modelId: string): CircuitState {
    const entry = this.getOrCreate(providerId, modelId);
    entry.state = 'closed';
    entry.consecutiveFailures = 0;
    entry.openedAtMs = null;
    entry.halfOpenInFlight = 0;
    return entry.state;
  }

  recordFailure(providerId: string, modelId: string): CircuitState {
    const currentMs = this.now();
    const entry = this.getOrCreate(providerId, modelId);
    this.refreshState(entry, currentMs);
    if (entry.state === 'half_open') {
      entry.state = 'open';
      entry.openedAtMs = currentMs;
      entry.halfOpenInFlight = 0;
      entry.consecutiveFailures += 1;
      return entry.state;
    }
    if (entry.state === 'open') {
      entry.consecutiveFailures += 1;
      return entry.state;
    }
    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = 'open';
      entry.openedAtMs = currentMs;
      entry.halfOpenInFlight = 0;
    }
    return entry.state;
  }

  getSnapshot(providerId: string, modelId: string): CircuitSnapshot {
    const currentMs = this.now();
    const entry = this.entries.get(circuitMapKey(providerId, modelId));
    if (!entry) {
      return {
        providerId: providerId.trim(),
        modelId: modelId.trim(),
        state: 'closed',
        consecutiveFailures: 0,
        openedAtMs: null,
        halfOpenInFlight: 0,
      };
    }
    this.refreshState(entry, currentMs);
    return {
      providerId: entry.providerId,
      modelId: entry.modelId,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      openedAtMs: entry.openedAtMs,
      halfOpenInFlight: entry.halfOpenInFlight,
    };
  }

  listSnapshots(): CircuitSnapshot[] {
    const currentMs = this.now();
    const out: CircuitSnapshot[] = [];
    for (const entry of this.entries.values()) {
      this.refreshState(entry, currentMs);
      out.push({
        providerId: entry.providerId,
        modelId: entry.modelId,
        state: entry.state,
        consecutiveFailures: entry.consecutiveFailures,
        openedAtMs: entry.openedAtMs,
        halfOpenInFlight: entry.halfOpenInFlight,
      });
    }
    return out;
  }

  reset(providerId?: string, modelId?: string): void {
    if (providerId === undefined || modelId === undefined) {
      this.entries.clear();
      return;
    }
    this.entries.delete(circuitMapKey(providerId, modelId));
  }
}

export interface HourlyBurnRateBreakerOptions {
  maxHourlyMicro: bigint;
  baselineMultiplier?: number;
  avgHourlyMicro?: bigint;
  windowMs?: number;
  now?: () => number;
}

export type BurnRateTripReason = 'ok' | 'max_hourly_exceeded' | 'baseline_spike';

export interface BurnRateStatus {
  tripped: boolean;
  reason: BurnRateTripReason;
  rollingTotalMicro: bigint;
  projectedTotalMicro: bigint;
  effectiveLimitMicro: bigint;
  maxHourlyMicro: bigint;
  baselineLimitMicro: bigint | null;
  windowMs: number;
}

interface SpendEvent {
  timestampMs: number;
  micro: bigint;
}

function mulBigIntCeil(value: bigint, multiplier: number): bigint {
  const scaled = BigInt(Math.ceil(multiplier * Number(MULTIPLIER_SCALE)));
  return (value * scaled + MULTIPLIER_SCALE - 1n) / MULTIPLIER_SCALE;
}

/**
 * Rolling 60-minute micro-CNY spend breaker that trips when burn exceeds either
 * maxHourlyMicro or baselineMultiplier * avgHourlyMicro.
 */
export class HourlyBurnRateBreaker {
  private readonly maxHourlyMicro: bigint;
  private readonly baselineMultiplier: number | undefined;
  private avgHourlyMicro: bigint;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly events: SpendEvent[] = [];

  constructor(options: HourlyBurnRateBreakerOptions) {
    if (options.maxHourlyMicro <= 0n) {
      throw new RangeError('maxHourlyMicro must be positive');
    }
    if (options.baselineMultiplier !== undefined && (!Number.isFinite(options.baselineMultiplier) || options.baselineMultiplier <= 0)) {
      throw new RangeError('baselineMultiplier must be a positive finite number');
    }
    const avg = options.avgHourlyMicro ?? 0n;
    if (avg < 0n) {
      throw new RangeError('avgHourlyMicro must be non-negative');
    }
    const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('windowMs must be a positive finite number');
    }
    this.maxHourlyMicro = options.maxHourlyMicro;
    this.baselineMultiplier = options.baselineMultiplier;
    this.avgHourlyMicro = avg;
    this.windowMs = windowMs;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(currentMs: number): bigint {
    const cutoff = currentMs - this.windowMs;
    let dropCount = 0;
    while (dropCount < this.events.length && this.events[dropCount].timestampMs <= cutoff) {
      dropCount += 1;
    }
    if (dropCount > 0) {
      this.events.splice(0, dropCount);
    }
    let total = 0n;
    for (const ev of this.events) total += ev.micro;
    return total;
  }

  private computeStatus(rollingTotalMicro: bigint, additionalMicro: bigint): BurnRateStatus {
    const projectedTotalMicro = rollingTotalMicro + additionalMicro;
    const baselineLimitMicro =
      this.baselineMultiplier !== undefined && this.avgHourlyMicro > 0n
        ? mulBigIntCeil(this.avgHourlyMicro, this.baselineMultiplier)
        : null;
    const effectiveLimitMicro =
      baselineLimitMicro !== null && baselineLimitMicro < this.maxHourlyMicro
        ? baselineLimitMicro
        : this.maxHourlyMicro;

    let reason: BurnRateTripReason = 'ok';
    if (projectedTotalMicro > this.maxHourlyMicro) {
      reason = 'max_hourly_exceeded';
    } else if (baselineLimitMicro !== null && projectedTotalMicro > baselineLimitMicro) {
      reason = 'baseline_spike';
    }

    return {
      tripped: reason !== 'ok',
      reason,
      rollingTotalMicro,
      projectedTotalMicro,
      effectiveLimitMicro,
      maxHourlyMicro: this.maxHourlyMicro,
      baselineLimitMicro,
      windowMs: this.windowMs,
    };
  }

  setBaseline(avgHourlyMicro: bigint): void {
    if (avgHourlyMicro < 0n) {
      throw new RangeError('avgHourlyMicro must be non-negative');
    }
    this.avgHourlyMicro = avgHourlyMicro;
  }

  check(additionalMicro = 0n, timestampMs?: number): BurnRateStatus {
    if (additionalMicro < 0n) {
      throw new RangeError('additionalMicro must be non-negative');
    }
    const rollingTotal = this.prune(timestampMs ?? this.now());
    return this.computeStatus(rollingTotal, additionalMicro);
  }

  recordSpend(micro: bigint, timestampMs?: number): BurnRateStatus {
    if (micro < 0n) {
      throw new RangeError('spend micro must be non-negative');
    }
    const ts = timestampMs ?? this.now();
    const rollingBefore = this.prune(ts);
    if (micro > 0n) {
      this.events.push({ timestampMs: ts, micro });
    }
    return this.computeStatus(rollingBefore + micro, 0n);
  }

  reset(): void {
    this.events.length = 0;
  }
}
