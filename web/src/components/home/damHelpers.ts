import type { AssetItem } from '@shared/types';
import { localPreferences } from '../../store/preferences';

export interface DamStorageLike {
  getItem?(key: string): string | null;
  setItem?(key: string, value: string): void;
  get?(key: string): string | null;
  set?(key: string, value: string): void;
}

export interface DamAssetMeta {
  favorite?: boolean;
  tags: string[];
}

export type WorkspaceDamMetaMap = Record<string, DamAssetMeta>;

export type DamKindFilter = 'all' | 'image' | 'video' | 'audio' | 'script';

export interface DamFilterOptions {
  kind: DamKindFilter;
  model: string;
  tag: string;
  favoritesOnly: boolean;
  query: string;
  meta: WorkspaceDamMetaMap;
}

const MAX_TAG_LENGTH = 32;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeMetaKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_META_KEYS.has(key);
}

function getMetaEntry(meta: WorkspaceDamMetaMap, key: string): DamAssetMeta | undefined {
  if (!isSafeMetaKey(key) || !Object.hasOwn(meta, key)) return undefined;
  return meta[key];
}

function toPlainMetaMap(map: WorkspaceDamMetaMap): WorkspaceDamMetaMap {
  return Object.fromEntries(Object.entries(map));
}

export function damAssetKey(asset: Pick<AssetItem, 'projectId' | 'relativePath'>): string {
  return `${asset.projectId}:${asset.relativePath}`;
}

export function damStorageKey(workspaceId?: string | null): string {
  const scope = (workspaceId ?? '').trim() || 'local';
  return `opentv.dam.meta.${scope}`;
}

export function normalizeDamTag(raw: string): string {
  const cleaned = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) return '';
  return cleaned.slice(0, MAX_TAG_LENGTH);
}

/** Reject dangerous schemes, protocol-relative URLs, and control characters before linking downloads. */
export function safeAssetDownloadUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) return null;
    return trimmed;
  }
  if (!URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

function getDefaultStorage(): DamStorageLike | null {
  try {
    return typeof window !== 'undefined' ? localPreferences() : null;
  } catch {
    // fail-open: inaccessible storage in sandboxed/private contexts behaves as empty metadata.
    return null;
  }
}

function readStorageKey(storage: DamStorageLike, key: string): string | null {
  if (typeof storage.getItem === 'function') return storage.getItem(key);
  if (typeof storage.get === 'function') return storage.get(key);
  return null;
}

function writeStorageKey(storage: DamStorageLike, key: string, value: string): boolean {
  if (typeof storage.setItem === 'function') {
    storage.setItem(key, value);
    return true;
  }
  if (typeof storage.set === 'function') {
    storage.set(key, value);
    return true;
  }
  return false;
}

export function loadWorkspaceDamMeta(
  workspaceId?: string | null,
  storage: DamStorageLike | null = getDefaultStorage(),
): WorkspaceDamMetaMap {
  if (!storage) return {};
  try {
    const raw = readStorageKey(storage, damStorageKey(workspaceId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const safe: WorkspaceDamMetaMap = Object.create(null) as WorkspaceDamMetaMap;
    for (const key of Object.keys(record)) {
      if (!isSafeMetaKey(key)) continue;
      const value = record[key];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const favorite = entry.favorite === true;
      const rawTags = Array.isArray(entry.tags) ? entry.tags : [];
      const seen = new Set<string>();
      const tags: string[] = [];
      for (const item of rawTags) {
        if (typeof item !== 'string') continue;
        const normalized = normalizeDamTag(item);
        const fold = normalized.toLowerCase();
        if (!normalized || seen.has(fold)) continue;
        seen.add(fold);
        tags.push(normalized);
      }
      if (favorite || tags.length > 0) {
        safe[key] = favorite ? { favorite: true, tags } : { tags };
      }
    }
    return toPlainMetaMap(safe);
  } catch {
    // fail-open: corrupt JSON or blocked storage must never break the Assets gallery.
    return {};
  }
}

export function saveWorkspaceDamMeta(
  workspaceId: string | null | undefined,
  meta: WorkspaceDamMetaMap,
  storage: DamStorageLike | null = getDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return writeStorageKey(storage, damStorageKey(workspaceId), JSON.stringify(meta));
  } catch {
    // fail-open: quota or private-mode write failures keep in-memory state responsive.
    return false;
  }
}

export function toggleAssetFavorite(meta: WorkspaceDamMetaMap, key: string): WorkspaceDamMetaMap {
  if (!isSafeMetaKey(key)) return meta;
  const prev = getMetaEntry(meta, key) ?? { tags: [] };
  const nextFav = !prev.favorite;
  if (!nextFav && prev.tags.length === 0) {
    const rest = { ...meta };
    delete rest[key];
    return rest;
  }
  return {
    ...meta,
    [key]: nextFav ? { ...prev, favorite: true } : { tags: prev.tags },
  };
}

export function setAssetsFavorite(
  meta: WorkspaceDamMetaMap,
  keys: readonly string[],
  favorite: boolean,
): WorkspaceDamMetaMap {
  let next = meta;
  let changed = false;
  for (const key of keys) {
    if (!isSafeMetaKey(key)) continue;
    const prev = getMetaEntry(next, key) ?? { tags: [] };
    if (Boolean(prev.favorite) === favorite) continue;
    if (!changed) {
      next = { ...meta };
      changed = true;
    }
    if (!favorite && prev.tags.length === 0) {
      delete next[key];
    } else {
      next[key] = favorite ? { ...prev, favorite: true } : { tags: prev.tags };
    }
  }
  return next;
}

export function addAssetTag(
  meta: WorkspaceDamMetaMap,
  key: string,
  rawTag: string,
): WorkspaceDamMetaMap {
  if (!isSafeMetaKey(key)) return meta;
  const tag = normalizeDamTag(rawTag);
  if (!tag) return meta;
  const prev = getMetaEntry(meta, key) ?? { tags: [] };
  const fold = tag.toLowerCase();
  if (prev.tags.some((t) => t.toLowerCase() === fold)) return meta;
  return {
    ...meta,
    [key]: {
      ...(prev.favorite ? { favorite: true } : {}),
      tags: [...prev.tags, tag],
    },
  };
}

export function removeAssetTag(
  meta: WorkspaceDamMetaMap,
  key: string,
  tagToRemove: string,
): WorkspaceDamMetaMap {
  if (!isSafeMetaKey(key)) return meta;
  const prev = getMetaEntry(meta, key);
  if (!prev) return meta;
  const fold = tagToRemove.toLowerCase();
  const nextTags = prev.tags.filter((t) => t.toLowerCase() !== fold);
  if (nextTags.length === prev.tags.length) return meta;
  if (!prev.favorite && nextTags.length === 0) {
    const rest = { ...meta };
    delete rest[key];
    return rest;
  }
  return {
    ...meta,
    [key]: {
      ...(prev.favorite ? { favorite: true } : {}),
      tags: nextTags,
    },
  };
}

export function collectDamModels(assets: readonly AssetItem[]): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const asset of assets) {
    const model = asset.model?.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  return models.sort((a, b) => a.localeCompare(b));
}

export function collectDamTags(assets: readonly AssetItem[], meta: WorkspaceDamMetaMap): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const asset of assets) {
    const entry = getMetaEntry(meta, damAssetKey(asset));
    if (!entry) continue;
    for (const tag of entry.tags) {
      const fold = tag.toLowerCase();
      if (seen.has(fold)) continue;
      seen.add(fold);
      tags.push(tag);
    }
  }
  return tags.sort((a, b) => a.localeCompare(b));
}

export function filterDamAssets(
  assets: readonly AssetItem[],
  options: DamFilterOptions,
): AssetItem[] {
  const modelFilter = options.model.trim();
  const tagFilter = options.tag.trim().toLowerCase();
  const query = options.query.trim().toLowerCase();
  return assets.filter((asset) => {
    if (options.kind !== 'all' && asset.kind !== options.kind) return false;
    if (modelFilter && modelFilter !== 'all' && (asset.model ?? '').trim() !== modelFilter) {
      return false;
    }
    const entry = getMetaEntry(options.meta, damAssetKey(asset));
    if (options.favoritesOnly && !entry?.favorite) return false;
    if (tagFilter && tagFilter !== 'all') {
      const hasTag = entry?.tags.some((t) => t.toLowerCase() === tagFilter) ?? false;
      if (!hasTag) return false;
    }
    if (!query) return true;
    const tagMatch = entry?.tags.some((t) => t.toLowerCase().includes(query)) ?? false;
    return (
      asset.name.toLowerCase().includes(query) ||
      (asset.projectName ?? '').toLowerCase().includes(query) ||
      (asset.prompt ?? '').toLowerCase().includes(query) ||
      (asset.model ?? '').toLowerCase().includes(query) ||
      tagMatch
    );
  });
}
