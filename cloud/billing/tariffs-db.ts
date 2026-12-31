import type { ModelModality } from '../../shared/types.ts';
import type { Queryable } from '../db.ts';
import type { CloudLogger } from '../logger.ts';
import {
  type BillingQuote,
  DEFAULT_TARIFF_TABLE,
  InvalidQuoteInputError,
  type QuoteInput,
  quoteOperation,
  type TariffEntry,
  type TariffTable,
} from './quote.ts';

const VALID_MODALITIES = new Set<ModelModality>(['text', 'image', 'video', 'audio']);
const VALID_UNITS = new Set<TariffEntry['unit']>(['1k_tokens', 'image', 'second', '1k_chars', 'request']);
const BPS_SCALE = 10_000n;
const MAX_MARKUP_BPS = 10_000;

export interface LoadedTariffTable extends TariffTable {
  source: 'db' | 'fallback';
  markupBpsByModel: Record<string, number>;
  effectiveFromByModel: Record<string, string>;
}

export interface LoadActiveTariffsOptions {
  now?: Date;
  currency?: 'CNY';
  fallbackTable?: TariffTable;
  logger?: CloudLogger;
}

interface BillingTariffRow {
  version: string;
  model_id: string;
  modality: string;
  unit: string;
  currency: string;
  base_cny_per_unit: string | null;
  input_cny_per_1k: string | null;
  output_cny_per_1k: string | null;
  resolution_multipliers: unknown;
  platform_markup_bps: number;
  effective_from: Date | string;
}

/**
 * Apply platform markup in basis points using exact BigInt ceiling arithmetic.
 * Zero floating-point operations: ceil(rawMicro * (10000 + markupBps) / 10000).
 */
export function applyPlatformMarkupMicro(rawMicro: bigint, markupBps: number): bigint {
  if (rawMicro < 0n) {
    throw new InvalidQuoteInputError('Base micro-CNY amount must be non-negative');
  }
  if (!Number.isInteger(markupBps) || markupBps < 0 || markupBps > MAX_MARKUP_BPS) {
    throw new InvalidQuoteInputError(`Invalid platform_markup_bps: expected integer in [0, ${MAX_MARKUP_BPS}]`);
  }
  if (rawMicro === 0n || markupBps === 0) return rawMicro;
  const factor = BPS_SCALE + BigInt(markupBps);
  return (rawMicro * factor + BPS_SCALE - 1n) / BPS_SCALE;
}

function normalizeDecimal(value: string | null): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.includes('.') ? trimmed.replace(/\.?0+$/, '') || '0' : trimmed;
}

function parseResolutionMultipliers(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of entries) {
    const cleanKey = key.trim().toUpperCase();
    if (!cleanKey) continue;
    if (typeof val === 'string' && val.trim()) {
      out[cleanKey] = val.trim();
    } else if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      out[cleanKey] = String(val);
    } else {
      throw new InvalidQuoteInputError(`Invalid resolution multiplier for ${cleanKey}`);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildFallbackResult(fallback: TariffTable): LoadedTariffTable {
  return {
    version: fallback.version,
    currency: fallback.currency,
    models: { ...fallback.models },
    source: 'fallback',
    markupBpsByModel: {},
    effectiveFromByModel: {},
  };
}

function toTariffEntry(row: BillingTariffRow, fallbackEntry: TariffEntry | undefined): TariffEntry {
  if (!VALID_MODALITIES.has(row.modality as ModelModality)) {
    throw new InvalidQuoteInputError(`Unsupported tariff modality for ${row.model_id}: ${row.modality}`);
  }
  if (!VALID_UNITS.has(row.unit as TariffEntry['unit'])) {
    throw new InvalidQuoteInputError(`Unsupported tariff unit for ${row.model_id}: ${row.unit}`);
  }
  const entry: TariffEntry = {
    modality: row.modality as ModelModality,
    unit: row.unit as TariffEntry['unit'],
  };
  const baseCny = normalizeDecimal(row.base_cny_per_unit);
  const inputCny = normalizeDecimal(row.input_cny_per_1k);
  const outputCny = normalizeDecimal(row.output_cny_per_1k);
  if (baseCny !== undefined) entry.baseCnyPerUnit = baseCny;
  if (inputCny !== undefined) entry.inputCnyPer1k = inputCny;
  if (outputCny !== undefined) entry.outputCnyPer1k = outputCny;
  if (fallbackEntry?.defaultMaxInputTokens !== undefined) {
    entry.defaultMaxInputTokens = fallbackEntry.defaultMaxInputTokens;
  }
  if (fallbackEntry?.defaultMaxOutputTokens !== undefined) {
    entry.defaultMaxOutputTokens = fallbackEntry.defaultMaxOutputTokens;
  }
  const multipliers = parseResolutionMultipliers(row.resolution_multipliers);
  if (multipliers) entry.resolutionMultipliers = multipliers;
  return entry;
}

/**
 * Load the latest effective active billing_tariffs rows from PostgreSQL,
 * falling back safely to tariffs.json when the table is empty or unavailable.
 */
export async function loadActiveTariffs(
  pool: Queryable,
  options?: LoadActiveTariffsOptions,
): Promise<LoadedTariffTable> {
  const now = options?.now ?? new Date();
  const currency = options?.currency ?? 'CNY';
  const fallback = options?.fallbackTable ?? DEFAULT_TARIFF_TABLE;

  try {
    const res = await pool.query<BillingTariffRow>(
      `SELECT DISTINCT ON (model_id)
         version,
         model_id,
         modality,
         unit,
         currency,
         base_cny_per_unit::text,
         input_cny_per_1k::text,
         output_cny_per_1k::text,
         resolution_multipliers,
         platform_markup_bps,
         effective_from
       FROM billing_tariffs
       WHERE active = true
         AND effective_from <= $1::timestamptz
         AND currency = $2
       ORDER BY model_id ASC, effective_from DESC, id DESC`,
      [now.toISOString(), currency],
    );
    if (res.rows.length === 0) {
      return buildFallbackResult(fallback);
    }

    const models: Record<string, TariffEntry> = {};
    const markupBpsByModel: Record<string, number> = {};
    const effectiveFromByModel: Record<string, string> = {};
    let latestVersion = res.rows[0].version;
    let latestEffectiveMs = -Infinity;

    for (const row of res.rows) {
      const modelId = row.model_id.trim();
      if (!modelId) continue;
      if (!Number.isInteger(row.platform_markup_bps) || row.platform_markup_bps < 0 || row.platform_markup_bps > MAX_MARKUP_BPS) {
        throw new InvalidQuoteInputError(`Invalid platform_markup_bps for ${modelId}`);
      }
      const fallbackEntry = Object.prototype.hasOwnProperty.call(fallback.models, modelId)
        ? fallback.models[modelId]
        : undefined;
      models[modelId] = toTariffEntry(row, fallbackEntry);
      markupBpsByModel[modelId] = row.platform_markup_bps;
      const effectiveDate = row.effective_from instanceof Date ? row.effective_from : new Date(row.effective_from);
      const effectiveMs = effectiveDate.getTime();
      effectiveFromByModel[modelId] = Number.isFinite(effectiveMs) ? effectiveDate.toISOString() : String(row.effective_from);
      if (effectiveMs >= latestEffectiveMs) {
        latestEffectiveMs = effectiveMs;
        latestVersion = row.version;
      }
    }

    if (Object.keys(models).length === 0) {
      return buildFallbackResult(fallback);
    }

    return {
      version: latestVersion,
      currency,
      models,
      source: 'db',
      markupBpsByModel,
      effectiveFromByModel,
    };
  } catch (err) {
    // fail-open: preserve local operational tariffs when PG tariff table is empty, unmigrated, or transiently unavailable.
    const pgCode = (err as { code?: unknown } | null)?.code;
    options?.logger?.warn({
      event: 'TARIFFS_DB_FALLBACK',
      errorCategory: typeof pgCode === 'string' ? pgCode : 'tariff_load_failed',
    });
    return buildFallbackResult(fallback);
  }
}

/** Quote an operation and apply its configured DB platform markup in exact micro-CNY integer units. */
export function quoteOperationWithMarkup(
  input: QuoteInput,
  table: LoadedTariffTable,
): BillingQuote {
  const quote = quoteOperation(input, table);
  const markupBps = Object.prototype.hasOwnProperty.call(table.markupBpsByModel, quote.modelId)
    ? table.markupBpsByModel[quote.modelId]
    : 0;
  if (markupBps === 0) return quote;
  return {
    ...quote,
    estimateMicro: applyPlatformMarkupMicro(quote.estimateMicro, markupBps),
  };
}
