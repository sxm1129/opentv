import { readFileSync } from 'node:fs';
import type { ModelModality } from '../../shared/types.ts';

export const MICRO_PER_CNY = 1_000_000n;

export interface TariffEntry {
  modality: ModelModality;
  unit: '1k_tokens' | 'image' | 'second' | '1k_chars' | 'request';
  baseCnyPerUnit?: string;
  inputCnyPer1k?: string;
  outputCnyPer1k?: string;
  defaultMaxInputTokens?: number;
  defaultMaxOutputTokens?: number;
  resolutionMultipliers?: Record<string, string>;
}

export interface TariffTable {
  version: string;
  currency: 'CNY';
  models: Record<string, TariffEntry>;
}

export interface QuoteInput {
  modelId: string;
  modality: ModelModality;
  upstreamPreflightCny?: string;
  durationSec?: number;
  resolution?: string;
  quantity?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  charCount?: number;
}

export interface BillingQuote {
  currency: 'CNY';
  estimateMicro: bigint;
  source: 'upstream_preflight' | 'local_tariff';
  tariffVersion: string;
  modelId: string;
  modality: ModelModality;
  unit: string;
  quantity: number;
}

const MAX_BIGINT = 9_223_372_036_854_775_807n;

export class InvalidQuoteInputError extends Error {
  readonly status = 400;
  readonly code = 'INVALID_QUOTE_INPUT';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidQuoteInputError';
  }
}

export class ModelNotPricedError extends Error {
  readonly status = 403;
  readonly code = 'MODEL_NOT_PRICED';

  constructor(modelId: string) {
    super(`Model is not configured for cloud billing: ${modelId}`);
    this.name = 'ModelNotPricedError';
  }
}

export const DEFAULT_TARIFF_TABLE: TariffTable = JSON.parse(
  readFileSync(new URL('./tariffs.json', import.meta.url), 'utf8'),
) as TariffTable;

/** Exact decimal-to-micro-CNY parser rounding UP (ceil) beyond 6 fractional digits. */
export function decimalCnyToMicroCeil(raw: string): bigint {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) throw new InvalidQuoteInputError(`Invalid non-negative CNY decimal: ${raw}`);
  const whole = BigInt(match[1]) * MICRO_PER_CNY;
  const fracRaw = match[2] ?? '';
  const fracPadded = fracRaw.slice(0, 6).padEnd(6, '0');
  const remainder = fracRaw.slice(6);
  const hasNonZeroRemainder = /[1-9]/.test(remainder);
  const micro = whole + BigInt(fracPadded) + (hasNonZeroRemainder ? 1n : 0n);
  if (micro > MAX_BIGINT) throw new InvalidQuoteInputError(`CNY amount exceeds BIGINT limit: ${raw}`);
  return micro;
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new InvalidQuoteInputError(`Invalid ${label}: expected non-negative finite number`);
  }
  return value;
}

function resolveMultiplier(
  modelId: string,
  entry: TariffEntry,
  resolution: string | undefined,
): string | undefined {
  if (!entry.resolutionMultipliers || !resolution?.trim()) return undefined;
  const resKey = resolution.trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(entry.resolutionMultipliers, resKey)) {
    throw new ModelNotPricedError(`${modelId}@${resKey}`);
  }
  return entry.resolutionMultipliers[resKey];
}

export function formatMicroCny(micro: bigint): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO_PER_CNY;
  const frac = (abs % MICRO_PER_CNY).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

function mulCeilDecimal(micro: bigint, factorRaw: string): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(factorRaw.trim());
  if (!match) throw new InvalidQuoteInputError(`Invalid multiplier decimal: ${factorRaw}`);
  const scale = 10n ** BigInt((match[2] ?? '').length);
  const factor = BigInt(match[1] + (match[2] ?? ''));
  return (micro * factor + scale - 1n) / scale;
}

function mulDivCeil(a: bigint, b: bigint, denom: bigint): bigint {
  if (a <= 0n || b <= 0n) return 0n;
  return (a * b + denom - 1n) / denom;
}

export function isModelPriced(
  modelId: string,
  table: TariffTable = DEFAULT_TARIFF_TABLE,
): boolean {
  return Object.prototype.hasOwnProperty.call(table.models, modelId.trim());
}

export function quoteOperation(
  input: QuoteInput,
  table: TariffTable = DEFAULT_TARIFF_TABLE,
): BillingQuote {
  const modelId = input.modelId.trim();
  if (input.upstreamPreflightCny !== undefined) {
    const estimateMicro = decimalCnyToMicroCeil(input.upstreamPreflightCny);
    if (estimateMicro <= 0n) {
      throw new InvalidQuoteInputError(`Upstream preflight amount must be positive for ${modelId}`);
    }
    const qty = assertNonNegativeFinite(input.quantity ?? 1, 'quantity');
    return {
      currency: 'CNY',
      estimateMicro,
      source: 'upstream_preflight',
      tariffVersion: table.version,
      modelId,
      modality: input.modality,
      unit: 'preflight',
      quantity: Math.max(1, Math.ceil(qty)),
    };
  }

  const entry = Object.prototype.hasOwnProperty.call(table.models, modelId) ? table.models[modelId] : undefined;
  if (!entry) throw new ModelNotPricedError(modelId);

  let estimateMicro = 0n;
  let quantity = 1;

  if (entry.unit === '1k_tokens') {
    const inTokens = Math.ceil(assertNonNegativeFinite(input.maxInputTokens ?? entry.defaultMaxInputTokens ?? 4000, 'maxInputTokens'));
    const outTokens = Math.ceil(assertNonNegativeFinite(input.maxOutputTokens ?? entry.defaultMaxOutputTokens ?? 2000, 'maxOutputTokens'));
    const inRate = decimalCnyToMicroCeil(entry.inputCnyPer1k ?? '0');
    const outRate = decimalCnyToMicroCeil(entry.outputCnyPer1k ?? '0');
    estimateMicro = mulDivCeil(inRate, BigInt(inTokens), 1000n) + mulDivCeil(outRate, BigInt(outTokens), 1000n);
    quantity = inTokens + outTokens;
    if (quantity <= 0) throw new InvalidQuoteInputError(`Token budget must be positive for ${modelId}`);
  } else if (entry.unit === 'image') {
    const rawQty = assertNonNegativeFinite(input.quantity ?? 1, 'quantity');
    quantity = Math.max(1, Math.ceil(rawQty));
    let unitMicro = decimalCnyToMicroCeil(entry.baseCnyPerUnit ?? '0');
    const mult = resolveMultiplier(modelId, entry, input.resolution);
    if (mult) unitMicro = mulCeilDecimal(unitMicro, mult);
    estimateMicro = unitMicro * BigInt(quantity);
  } else if (entry.unit === 'second') {
    const rawSec = assertNonNegativeFinite(input.durationSec ?? input.quantity ?? 5, 'durationSec');
    quantity = Math.max(1, Math.ceil(rawSec));
    let unitMicro = decimalCnyToMicroCeil(entry.baseCnyPerUnit ?? '0');
    const mult = resolveMultiplier(modelId, entry, input.resolution);
    if (mult) unitMicro = mulCeilDecimal(unitMicro, mult);
    estimateMicro = unitMicro * BigInt(quantity);
  } else if (entry.unit === '1k_chars') {
    const rawChars = assertNonNegativeFinite(input.charCount ?? 500, 'charCount');
    quantity = Math.max(1, Math.ceil(rawChars));
    const rate = decimalCnyToMicroCeil(entry.baseCnyPerUnit ?? '0');
    estimateMicro = mulDivCeil(rate, BigInt(quantity), 1000n);
  } else {
    const rawQty = assertNonNegativeFinite(input.quantity ?? 1, 'quantity');
    quantity = Math.max(1, Math.ceil(rawQty));
    estimateMicro = decimalCnyToMicroCeil(entry.baseCnyPerUnit ?? '0') * BigInt(quantity);
  }

  if (estimateMicro <= 0n) throw new ModelNotPricedError(modelId);
  if (estimateMicro > MAX_BIGINT) {
    throw new InvalidQuoteInputError(`Estimated CNY amount exceeds BIGINT limit for ${modelId}`);
  }
  return {
    currency: 'CNY',
    estimateMicro,
    source: 'local_tariff',
    tariffVersion: table.version,
    modelId,
    modality: entry.modality,
    unit: entry.unit,
    quantity,
  };
}
