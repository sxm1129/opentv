import { createHash } from 'node:crypto';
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
