import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CloudProviderHooks, MediaOutput } from '../cloud-contracts.ts';
import type { ProviderConfig } from '../../shared/types.ts';
import { AIAPBOT_BASE_URL, AIAPBOT_PROVIDER_ID } from '../../shared/aiapbot-models.ts';

export async function loadCloudProviders(
  hooks: CloudProviderHooks,
): Promise<ProviderConfig[] | undefined> {
  if (!hooks.tenantCredentialHook) return undefined;
  const cred = await hooks.tenantCredentialHook(AIAPBOT_PROVIDER_ID, 'aiapbot');
  const enabled = cred?.enabled ?? Boolean(cred?.apiKey?.trim());
  return [{
    id: AIAPBOT_PROVIDER_ID,
    kind: 'aiapbot',
    name: 'Aiapbot',
    enabled,
    baseUrl: cred?.baseUrl?.trim() || AIAPBOT_BASE_URL,
    ...(cred?.apiKey?.trim() ? { apiKey: cred.apiKey.trim() } : {}),
  }];
}

export function cloudCatalogCacheKey(
  baseKey: string,
  hooks: CloudProviderHooks | undefined,
): string | undefined {
  const partition = hooks?.catalogPartitionKey?.()?.trim();
  if (partition) return JSON.stringify([partition, baseKey]);
  if (hooks?.tenantCredentialHook) return undefined;
  return baseKey;
}

export async function saveMediaOutputIfRequested<T extends MediaOutput & { savedPath?: string; sourceUrl?: string }>(
  outputs: T[],
  saveToPath?: string,
): Promise<T[]> {
  if (!saveToPath || !outputs.length) return outputs;
  const dir = path.dirname(saveToPath);
  await mkdir(dir, { recursive: true });
  const ext = path.extname(saveToPath);
  const stem = ext ? saveToPath.slice(0, -ext.length) : saveToPath;
  const saved: T[] = [];
  try {
    for (let i = 0; i < outputs.length; i++) {
      const out = outputs[i];
      const target = i === 0 ? saveToPath : `${stem}-${i + 1}${ext}`;
      if (out.file) await copyFile(out.file, target);
      else if (out.buffer) await writeFile(target, out.buffer);
      saved.push({ ...out, savedPath: target });
    }
    return saved;
  } catch (error) {
    await Promise.allSettled(outputs.map((out) => (out.file ? out.dispose() : undefined)));
    throw error;
  }
}
