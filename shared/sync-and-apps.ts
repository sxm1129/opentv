export interface AssetManifestEntry {
  rel: string;
  sha256: string;
  sizeBytes: number;
  versionId?: string;
  updatedAt?: string;
}

export interface SyncDiffItem {
  rel: string;
  sha256: string;
  sizeBytes: number;
  reusableFromRel?: string;
  reusableFromProjectId?: string;
}

export interface SyncDiffResult {
  missingOnCloud: SyncDiffItem[];
  missingOnLocal: AssetManifestEntry[];
  unchanged: AssetManifestEntry[];
  reusableBySha256: SyncDiffItem[];
}

export type TemplateInputType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'image_url'
  | 'aspect_ratio'
  | 'number';

export interface TemplateInputField {
  key: string;
  label: string;
  type: TemplateInputType;
  required?: boolean;
  placeholder?: string;
  defaultValue?: string | number;
  options?: string[];
  min?: number;
  max?: number;
  nodeId?: string;
}

export type TemplateVisibility = 'workspace' | 'public';

export type TemplatePublishStatus = 'draft' | 'published' | 'unlisted' | 'archived';

export interface PublishedTemplateSummary {
  id: string;
  slug: string;
  workspaceId: string;
  title: string;
  summary: string;
  category: string;
  visibility: TemplateVisibility;
  status: TemplatePublishStatus;
  appMode: boolean;
  inputSchema: TemplateInputField[];
  revenueShareBps: number;
  runCount: number;
  coverAssetRel: string | null;
  isOwner?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PublishedTemplateDetail extends PublishedTemplateSummary {
  sanitizedCanvas: Record<string, unknown>;
}

export interface TemplateAppRun {
  id: string;
  templateId: string;
  projectId: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed';
  chargeMicro: string;
  creatorShareMicro: string;
  createdAt: string;
}

export const MAX_REVENUE_SHARE_BPS = 1000;
export const DEFAULT_REVENUE_SHARE_BPS = 500;

const BPS_DENOMINATOR = 10000n;
const MAX_SCHEMA_FIELDS = 16;
const MAX_TEXT_INPUT_LENGTH = 4000;
const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_DATA_URI_BYTES = 256;
const MAX_SANITIZE_DEPTH = 32;
const MAX_LABEL_LENGTH = 120;
const MAX_PLACEHOLDER_LENGTH = 240;
const MAX_NODE_ID_LENGTH = 120;
const MAX_SELECT_OPTIONS = 50;
const MAX_SELECT_OPTION_LENGTH = 200;

const SAFE_FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_KEY_RE =
  /^(?:api[-_]?key|secret|token|password|authorization|cookie|access[-_]?key|private[-_]?key|credential|session[-_]?id|bearer)$/i;
const LOCAL_PATH_FIELD_RE = /^(?:localPath|rootDir|projectDir|absolutePath)$/i;
const UNIX_ABS_PATH_RE = /(?:^|[\s"'(=])\/(?:Users|home|tmp|var|etc|opt|private)\//;
const WIN_ABS_PATH_RE = /(?:^|[\s"'(=])[A-Za-z]:\\/;
const FILE_URL_RE = /\bfile:\/\//i;
const DATA_URI_RE = /^\s*data:/i;

const ALLOWED_INPUT_TYPES = new Set<TemplateInputType>([
  'text',
  'textarea',
  'select',
  'image_url',
  'aspect_ratio',
  'number',
]);

const ALLOWED_ASPECT_RATIOS = new Set([
  '16:9',
  '9:16',
  '1:1',
  '4:3',
  '3:4',
  '21:9',
  '2.39:1',
  'auto',
]);

const UTF8_ENCODER = new TextEncoder();

function normalizeSha256(sha256: string): string {
  return sha256.trim().toLowerCase();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shouldRedactString(value: string): boolean {
  if (UNIX_ABS_PATH_RE.test(value) || WIN_ABS_PATH_RE.test(value) || FILE_URL_RE.test(value)) {
    return true;
  }
  if (DATA_URI_RE.test(value)) {
    if (value.length > MAX_DATA_URI_BYTES) return true;
    return UTF8_ENCODER.encode(value).byteLength > MAX_DATA_URI_BYTES;
  }
  return false;
}

export function computeSyncManifestDiff(
  localEntries: readonly AssetManifestEntry[],
  cloudProjectEntries: readonly AssetManifestEntry[],
  workspaceCloudEntries?: readonly (AssetManifestEntry & { projectId: string })[],
): SyncDiffResult {
  const cloudByRel = new Map<string, { entry: AssetManifestEntry; sha256: string }>();
  for (const entry of cloudProjectEntries) {
    cloudByRel.set(entry.rel, { entry, sha256: normalizeSha256(entry.sha256) });
  }

  const workspaceBySha = new Map<string, AssetManifestEntry & { projectId: string }>();
  if (workspaceCloudEntries) {
    for (const entry of workspaceCloudEntries) {
      const sha = normalizeSha256(entry.sha256);
      if (!workspaceBySha.has(sha)) {
        workspaceBySha.set(sha, entry);
      }
    }
  }

  const missingOnCloud: SyncDiffItem[] = [];
  const missingOnLocal: AssetManifestEntry[] = [];
  const unchanged: AssetManifestEntry[] = [];
  const reusableBySha256: SyncDiffItem[] = [];
  const localRels = new Set<string>();

  for (const local of localEntries) {
    localRels.add(local.rel);
    const localSha = normalizeSha256(local.sha256);
    const existing = cloudByRel.get(local.rel);
    if (existing && existing.sha256 === localSha) {
      const merged: AssetManifestEntry = { ...local, sha256: localSha };
      if (merged.versionId === undefined && existing.entry.versionId !== undefined) {
        merged.versionId = existing.entry.versionId;
      }
      if (merged.updatedAt === undefined && existing.entry.updatedAt !== undefined) {
        merged.updatedAt = existing.entry.updatedAt;
      }
      unchanged.push(merged);
      continue;
    }

    const reusable = workspaceBySha.get(localSha);
    if (reusable) {
      reusableBySha256.push({
        rel: local.rel,
        sha256: localSha,
        sizeBytes: local.sizeBytes,
        reusableFromRel: reusable.rel,
        reusableFromProjectId: reusable.projectId,
      });
      continue;
    }

    missingOnCloud.push({
      rel: local.rel,
      sha256: localSha,
      sizeBytes: local.sizeBytes,
    });
  }

  for (const entry of cloudProjectEntries) {
    if (!localRels.has(entry.rel)) {
      missingOnLocal.push({
        ...entry,
        sha256: normalizeSha256(entry.sha256),
      });
    }
  }

  return {
    missingOnCloud,
    missingOnLocal,
    unchanged,
    reusableBySha256,
  };
}

export function computeCreatorShareMicro(chargeMicro: bigint, shareBps: number): bigint {
  if (typeof chargeMicro !== 'bigint' || chargeMicro < 0n) {
    throw new RangeError('chargeMicro must be a non-negative bigint');
  }
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > MAX_REVENUE_SHARE_BPS) {
    throw new RangeError(`shareBps must be an integer between 0 and ${MAX_REVENUE_SHARE_BPS}`);
  }
  return (chargeMicro * BigInt(shareBps)) / BPS_DENOMINATOR;
}

interface SanitizeState {
  strippedCount: number;
  ancestors: WeakSet<object>;
}

function sanitizeValue(value: unknown, depth: number, state: SanitizeState): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string') {
    if (shouldRedactString(value as string)) {
      state.strippedCount += 1;
      return '';
    }
    return value;
  }
  if (kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value as number) ? value : null;
  if (kind === 'bigint') return (value as bigint).toString();
  if (kind !== 'object') return undefined;

  const obj = value as object;
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
  }
  if (state.ancestors.has(obj) || depth >= MAX_SANITIZE_DEPTH) {
    state.strippedCount += 1;
    return null;
  }

  state.ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (const item of obj) {
        const cleaned = sanitizeValue(item, depth + 1, state);
        out.push(cleaned === undefined ? null : cleaned);
      }
      return out;
    }

    const record = obj as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(record)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        state.strippedCount += 1;
        continue;
      }
      if (SECRET_KEY_RE.test(key)) {
        state.strippedCount += 1;
        continue;
      }
      if (LOCAL_PATH_FIELD_RE.test(key)) {
        if (entryValue !== undefined && entryValue !== null && entryValue !== '') {
          state.strippedCount += 1;
        }
        continue;
      }
      if (key === 'outputAssets' && Array.isArray(entryValue)) {
        if (entryValue.length > 0) {
          state.strippedCount += entryValue.length;
        }
        out[key] = [];
        continue;
      }
      const cleaned = sanitizeValue(entryValue, depth + 1, state);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  } finally {
    state.ancestors.delete(obj);
  }
}

export function sanitizeCanvasForTemplatePublish(canvas: unknown): {
  sanitizedCanvas: Record<string, unknown>;
  strippedCount: number;
} {
  if (!isPlainRecord(canvas)) {
    return { sanitizedCanvas: {}, strippedCount: 0 };
  }
  const state: SanitizeState = { strippedCount: 0, ancestors: new WeakSet<object>() };
  const cleaned = sanitizeValue(canvas, 0, state);
  return {
    sanitizedCanvas: isPlainRecord(cleaned) ? cleaned : {},
    strippedCount: state.strippedCount,
  };
}

function isValidHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_IMAGE_URL_LENGTH || !URL.canParse(raw)) {
    return false;
  }
  const parsed = new URL(raw);
  return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
}

function validateFieldDefault(
  field: TemplateInputField,
  defaultValue: unknown,
): { ok: true; value: string | number } | { ok: false; error: string } {
  if (field.type === 'number') {
    if (typeof defaultValue !== 'number' || !Number.isFinite(defaultValue)) {
      return { ok: false, error: `Field "${field.key}" defaultValue must be a finite number` };
    }
    if (field.min !== undefined && defaultValue < field.min) {
      return { ok: false, error: `Field "${field.key}" defaultValue is below min` };
    }
    if (field.max !== undefined && defaultValue > field.max) {
      return { ok: false, error: `Field "${field.key}" defaultValue is above max` };
    }
    return { ok: true, value: defaultValue };
  }
  if (typeof defaultValue !== 'string') {
    return { ok: false, error: `Field "${field.key}" defaultValue must be a string` };
  }
  if (field.type === 'select') {
    if (!field.options || !field.options.includes(defaultValue)) {
      return { ok: false, error: `Field "${field.key}" defaultValue must match an option` };
    }
    return { ok: true, value: defaultValue };
  }
  if (field.type === 'aspect_ratio') {
    if (!ALLOWED_ASPECT_RATIOS.has(defaultValue)) {
      return { ok: false, error: `Field "${field.key}" defaultValue is not a supported aspect ratio` };
    }
    return { ok: true, value: defaultValue };
  }
  if (field.type === 'image_url') {
    if (defaultValue !== '' && !isValidHttpUrl(defaultValue.trim())) {
      return { ok: false, error: `Field "${field.key}" defaultValue must be an http(s) URL` };
    }
    return { ok: true, value: defaultValue.trim() };
  }
  if (defaultValue.length > MAX_TEXT_INPUT_LENGTH) {
    return { ok: false, error: `Field "${field.key}" defaultValue exceeds max length` };
  }
  return { ok: true, value: defaultValue };
}

export function validateTemplateInputSchema(raw: unknown):
  | { ok: true; schema: TemplateInputField[] }
  | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'inputSchema must be an array' };
  }
  if (raw.length > MAX_SCHEMA_FIELDS) {
    return { ok: false, error: `inputSchema supports at most ${MAX_SCHEMA_FIELDS} fields` };
  }

  const seenKeys = new Set<string>();
  const schema: TemplateInputField[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainRecord(item)) {
      return { ok: false, error: `inputSchema[${i}] must be an object` };
    }

    const key = item.key;
    if (typeof key !== 'string' || !SAFE_FIELD_KEY_RE.test(key) || UNSAFE_OBJECT_KEYS.has(key)) {
      return { ok: false, error: `inputSchema[${i}].key is invalid` };
    }
    if (seenKeys.has(key)) {
      return { ok: false, error: `Duplicate inputSchema field key: ${key}` };
    }
    seenKeys.add(key);

    const label = item.label;
    if (typeof label !== 'string' || label.trim().length === 0 || label.trim().length > MAX_LABEL_LENGTH) {
      return { ok: false, error: `Field "${key}" label must be a non-empty string` };
    }

    const type = item.type;
    if (typeof type !== 'string' || !ALLOWED_INPUT_TYPES.has(type as TemplateInputType)) {
      return { ok: false, error: `Field "${key}" has unsupported type` };
    }

    const field: TemplateInputField = {
      key,
      label: label.trim(),
      type: type as TemplateInputType,
    };

    if (item.required !== undefined) {
      if (typeof item.required !== 'boolean') {
        return { ok: false, error: `Field "${key}" required must be a boolean` };
      }
      field.required = item.required;
    }

    if (item.placeholder !== undefined) {
      if (typeof item.placeholder !== 'string' || item.placeholder.length > MAX_PLACEHOLDER_LENGTH) {
        return { ok: false, error: `Field "${key}" placeholder is invalid` };
      }
      field.placeholder = item.placeholder;
    }

    if (item.nodeId !== undefined) {
      if (
        typeof item.nodeId !== 'string' ||
        item.nodeId.trim().length === 0 ||
        item.nodeId.length > MAX_NODE_ID_LENGTH
      ) {
        return { ok: false, error: `Field "${key}" nodeId is invalid` };
      }
      field.nodeId = item.nodeId.trim();
    }

    if (item.options !== undefined || field.type === 'select') {
      if (
        !Array.isArray(item.options) ||
        item.options.length === 0 ||
        item.options.length > MAX_SELECT_OPTIONS
      ) {
        return { ok: false, error: `Field "${key}" options must be a non-empty string array` };
      }
      const options: string[] = [];
      for (const option of item.options) {
        if (typeof option !== 'string' || option.length === 0 || option.length > MAX_SELECT_OPTION_LENGTH) {
          return { ok: false, error: `Field "${key}" contains an invalid option` };
        }
        options.push(option);
      }
      field.options = options;
    }

    if (item.min !== undefined) {
      if (typeof item.min !== 'number' || !Number.isFinite(item.min)) {
        return { ok: false, error: `Field "${key}" min must be a finite number` };
      }
      field.min = item.min;
    }

    if (item.max !== undefined) {
      if (typeof item.max !== 'number' || !Number.isFinite(item.max)) {
        return { ok: false, error: `Field "${key}" max must be a finite number` };
      }
      field.max = item.max;
    }

    if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
      return { ok: false, error: `Field "${key}" min cannot exceed max` };
    }

    if (item.defaultValue !== undefined) {
      const checked = validateFieldDefault(field, item.defaultValue);
      if (!checked.ok) return checked;
      field.defaultValue = checked.value;
    }

    schema.push(field);
  }

  return { ok: true, schema };
}

export function validateAppFormInputs(
  schema: readonly TemplateInputField[],
  inputs: Record<string, unknown>,
):
  | { ok: true; values: Record<string, string | number> }
  | { ok: false; error: string; fieldKey?: string } {
  if (!isPlainRecord(inputs)) {
    return { ok: false, error: 'inputs must be an object' };
  }

  const fieldMap = new Map<string, TemplateInputField>();
  for (const field of schema) {
    fieldMap.set(field.key, field);
  }

  for (const key of Object.keys(inputs)) {
    if (!fieldMap.has(key)) {
      return { ok: false, error: `Unknown input field: ${key}`, fieldKey: key };
    }
  }

  const values: Record<string, string | number> = {};
  for (const field of schema) {
    const hasExplicit =
      Object.hasOwn(inputs, field.key) &&
      inputs[field.key] !== undefined &&
      inputs[field.key] !== null;
    const candidate = hasExplicit ? inputs[field.key] : field.defaultValue;

    if (candidate === undefined) {
      if (field.required) {
        return { ok: false, error: `Missing required field: ${field.key}`, fieldKey: field.key };
      }
      continue;
    }

    if (field.type === 'text' || field.type === 'textarea') {
      if (typeof candidate !== 'string') {
        return { ok: false, error: `Field "${field.key}" must be a string`, fieldKey: field.key };
      }
      if (candidate.length > MAX_TEXT_INPUT_LENGTH) {
        return {
          ok: false,
          error: `Field "${field.key}" exceeds ${MAX_TEXT_INPUT_LENGTH} characters`,
          fieldKey: field.key,
        };
      }
      if (field.required && candidate.trim().length === 0) {
        return { ok: false, error: `Field "${field.key}" is required`, fieldKey: field.key };
      }
      values[field.key] = candidate;
      continue;
    }

    if (field.type === 'select') {
      if (typeof candidate !== 'string') {
        return { ok: false, error: `Field "${field.key}" must be a string`, fieldKey: field.key };
      }
      if (!Array.isArray(field.options) || !field.options.includes(candidate)) {
        return { ok: false, error: `Field "${field.key}" must match an allowed option`, fieldKey: field.key };
      }
      values[field.key] = candidate;
      continue;
    }

    if (field.type === 'aspect_ratio') {
      if (typeof candidate !== 'string' || !ALLOWED_ASPECT_RATIOS.has(candidate)) {
        return { ok: false, error: `Field "${field.key}" is not a valid aspect ratio`, fieldKey: field.key };
      }
      values[field.key] = candidate;
      continue;
    }

    if (field.type === 'image_url') {
      if (typeof candidate !== 'string') {
        return { ok: false, error: `Field "${field.key}" must be a URL string`, fieldKey: field.key };
      }
      const trimmed = candidate.trim();
      if (trimmed.length === 0) {
        if (field.required) {
          return { ok: false, error: `Field "${field.key}" is required`, fieldKey: field.key };
        }
        continue;
      }
      if (!isValidHttpUrl(trimmed)) {
        return { ok: false, error: `Field "${field.key}" must be an http:// or https:// URL`, fieldKey: field.key };
      }
      values[field.key] = trimmed;
      continue;
    }

    if (field.type === 'number') {
      if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
        return { ok: false, error: `Field "${field.key}" must be a finite number`, fieldKey: field.key };
      }
      if (field.min !== undefined && candidate < field.min) {
        return { ok: false, error: `Field "${field.key}" must be at least ${field.min}`, fieldKey: field.key };
      }
      if (field.max !== undefined && candidate > field.max) {
        return { ok: false, error: `Field "${field.key}" must be at most ${field.max}`, fieldKey: field.key };
      }
      values[field.key] = candidate;
      continue;
    }

    return { ok: false, error: `Field "${field.key}" has an unsupported type`, fieldKey: field.key };
  }

  return { ok: true, values };
}

function cloneJsonValue(value: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value as number) ? value : null;
  if (kind === 'bigint') return (value as bigint).toString();
  if (kind !== 'object') return undefined;

  const obj = value as object;
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
  }
  if (ancestors.has(obj) || depth >= MAX_SANITIZE_DEPTH) return null;

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => {
        const cloned = cloneJsonValue(item, ancestors, depth + 1);
        return cloned === undefined ? null : cloned;
      });
    }
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(obj as Record<string, unknown>)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      const cloned = cloneJsonValue(entryValue, ancestors, depth + 1);
      if (cloned !== undefined) {
        out[key] = cloned;
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

export function materializeAppCanvas(
  sanitizedCanvas: Record<string, unknown>,
  schema: readonly TemplateInputField[],
  values: Readonly<Record<string, string | number>>,
): Record<string, unknown> {
  const cloned = cloneJsonValue(sanitizedCanvas, new WeakSet<object>(), 0);
  const canvas = isPlainRecord(cloned) ? cloned : {};
  const nodes = canvas.nodes;
  if (!Array.isArray(nodes) || schema.length === 0) {
    return canvas;
  }

  const nodeById = new Map<string, Record<string, unknown>>();
  for (const node of nodes) {
    if (isPlainRecord(node) && typeof node.id === 'string') {
      nodeById.set(node.id, node);
    }
  }

  for (const field of schema) {
    if (!field.nodeId || !Object.hasOwn(values, field.key)) continue;
    const targetNode = nodeById.get(field.nodeId);
    if (!targetNode) continue;
    const value = values[field.key];
    if (value === undefined) continue;

    const data: Record<string, unknown> = isPlainRecord(targetNode.data) ? targetNode.data : {};
    targetNode.data = data;
    if (field.type === 'aspect_ratio') {
      data.aspectRatio = value;
    } else if (field.type === 'image_url') {
      data.referenceUrl = value;
    } else {
      data.prompt = typeof value === 'string' ? value : String(value);
    }
  }

  return canvas;
}
