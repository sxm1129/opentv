import { createHash, randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CloudAssetStorageAdapter, CloudProjectHooks } from '../cloud-contracts.ts';
import { buildAssetUrl, isExternalAssetUrl } from '../../shared/asset-urls.ts';
import type { AssetCategory, AssetItem, AssetKind, ProjectMetadata } from '../../shared/types.ts';

export async function readCloudProjectAssets(
  storage: CloudAssetStorageAdapter,
  project: ProjectMetadata,
  filter: { kind?: AssetKind; category?: AssetCategory },
): Promise<AssetItem[] | undefined> {
  const entries = await storage.listLiveAssets(project.id);
  if (!entries) return undefined;
  const items: AssetItem[] = [];
  for (const entry of entries) {
    const item = entry.item;
    if (filter.kind && item.kind !== filter.kind) continue;
    if (filter.category && item.category !== filter.category) continue;
    items.push({
      ...item,
      id: item.id || `asset-${createHash('sha256').update(entry.rel).digest('hex').slice(0, 24)}`,
      projectId: project.id,
      projectName: project.name,
      relativePath: entry.rel,
      url: isExternalAssetUrl(item.url) ? item.url : buildAssetUrl(project.id, entry.rel),
      sizeBytes: entry.sizeBytes,
      createdAt: item.createdAt || entry.mtimeIso,
    });
  }
  items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return items;
}

export function resolveManagedRoot(
  projectsRoot: string,
  cloudHooks: CloudProjectHooks | undefined,
  workspaceId: string | undefined,
): string {
  if (cloudHooks?.managedProjectsRoot) {
    const ws = workspaceId?.trim();
    if (!ws) throw new Error('Tenant workspace identity is required in cloud mode');
    return cloudHooks.managedProjectsRoot(ws);
  }
  return projectsRoot;
}

export async function syncUploadedAsset(
  storage: CloudAssetStorageAdapter | undefined,
  projectId: string,
  rel: string,
  sourcePath: string,
  item: AssetItem,
  signal?: AbortSignal,
): Promise<AssetItem> {
  if (!storage) return item;
  const uploaded = await storage.putAssetFile({ projectId, rel, sourcePath, item, signal });
  return {
    ...uploaded.item,
    sizeBytes: uploaded.sizeBytes,
    sha256: uploaded.sha256,
  };
}

export async function syncOrCleanupAsset(
  storage: CloudAssetStorageAdapter | undefined,
  projectId: string,
  rel: string,
  absPath: string,
  item: AssetItem,
  signal?: AbortSignal,
): Promise<AssetItem> {
  try {
    return await syncUploadedAsset(storage, projectId, rel, absPath, item, signal);
  } catch (error) {
    try { await rm(absPath, { force: true }); } catch { /* fail-open: preserve primary upload error while removing orphan */ }
    throw error;
  }
}

export async function syncArchiveAsset(
  storage: CloudAssetStorageAdapter | undefined,
  params: {
    projectId: string;
    projectName: string;
    rel: string;
    absPath: string;
    existing?: AssetItem;
    kind: AssetKind;
    mimeType: string;
    now: string;
    signal?: AbortSignal;
    cleanupLocalOnError?: boolean;
  },
): Promise<AssetItem | undefined> {
  if (!storage || !params.rel.startsWith('assets/')) return undefined;
  const info = await stat(params.absPath);
  const { kind } = params;
  const category: AssetCategory = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'script' || kind === 'model3d' ? kind : 'other';
  const base: AssetItem = params.existing ?? {
    id: `asset-${randomUUID().slice(0, 8)}`,
    projectId: params.projectId,
    projectName: params.projectName,
    relativePath: params.rel,
    url: buildAssetUrl(params.projectId, params.rel),
    kind,
    category,
    mimeType: params.mimeType,
    name: path.basename(params.rel),
    sizeBytes: info.size,
    source: 'uploaded',
    createdAt: params.now,
  };
  const item: AssetItem = { ...base, projectId: params.projectId, projectName: params.projectName, sizeBytes: info.size };
  return params.cleanupLocalOnError
    ? syncOrCleanupAsset(storage, params.projectId, params.rel, params.absPath, item, params.signal)
    : syncUploadedAsset(storage, params.projectId, params.rel, params.absPath, item, params.signal);
}

export async function rollbackSyncedAssets(
  storage: CloudAssetStorageAdapter | undefined,
  projectId: string,
  rels: Iterable<string>,
): Promise<void> {
  if (!storage) return;
  await Promise.allSettled(Array.from(rels, (rel) => storage.deleteAsset({ projectId, rel })));
}

export async function extractAndSyncCanvasAssets<TEntry>(params: {
  storage: CloudAssetStorageAdapter | undefined;
  projectId: string;
  projectName: string;
  fileMap: Map<string, TEntry>;
  parsedIndex: Record<string, AssetItem> | undefined;
  resolveTarget: (rel: string) => Promise<string>;
  alreadyExists: (absPath: string) => boolean;
  ensureDir: (dir: string) => Promise<void>;
  extractEntry: (entry: TEntry, tmpPath: string) => Promise<void>;
  publishFile: (tmpPath: string, targetPath: string) => Promise<boolean>;
  inferKind: (rel: string) => AssetKind;
  inferMime: (rel: string) => string;
}): Promise<{ synced: Map<string, AssetItem>; rollback: () => Promise<void> }> {
  const syncedCanvasAssets = new Map<string, AssetItem>();
  const writtenLocalPaths: string[] = [];
  const now = new Date().toISOString();
  const rollback = async () => {
    await rollbackSyncedAssets(params.storage, params.projectId, syncedCanvasAssets.keys());
    await Promise.allSettled(writtenLocalPaths.map((p) => rm(p, { force: true })));
  };
  try {
    for (const [relName, data] of params.fileMap.entries()) {
      if (!relName.startsWith('assets/')) continue;
      const targetPath = await params.resolveTarget(relName);
      if (params.alreadyExists(targetPath)) continue;
      await params.ensureDir(path.dirname(targetPath));
      const temporary = `${targetPath}.tmp-${randomUUID()}`;
      try {
        await params.extractEntry(data, temporary);
        if (!(await params.publishFile(temporary, targetPath))) continue;
        writtenLocalPaths.push(targetPath);
        const existing = params.parsedIndex?.[relName];
        const synced = await syncArchiveAsset(params.storage, {
          projectId: params.projectId, projectName: params.projectName, rel: relName, absPath: targetPath,
          existing, kind: existing?.kind ?? params.inferKind(relName), mimeType: params.inferMime(relName),
          now, cleanupLocalOnError: true,
        });
        if (synced) syncedCanvasAssets.set(relName, synced);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    return { synced: syncedCanvasAssets, rollback };
  } catch (error) {
    await rollback();
    throw error;
  }
}

export async function syncAssetMetadata(
  storage: CloudAssetStorageAdapter | undefined,
  projectId: string,
  rel: string,
  sourcePath: string,
  sha256: string | undefined,
  item: AssetItem,
): Promise<AssetItem> {
  if (!storage) return item;
  if (sha256) {
    const updated = await storage.updateAssetMetadata({ projectId, rel, sha256, item });
    if (updated) return item;
  }
  return syncUploadedAsset(storage, projectId, rel, sourcePath, item);
}
