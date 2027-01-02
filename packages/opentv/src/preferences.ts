import type { ShellSdk } from '@opendesignai/shell-sdk';
import type { Preferences } from '@/store/preferences';
import manifest from '../open-design.json';

function settleStorageWrite(pending: Promise<unknown>): void {
  // fail-open: keep in-memory preference state if shell storage IPC rejects.
  void Promise.resolve(pending).catch(() => undefined);
}

// The shell owns physical keys and applies the manifest's legacy migration rules.
export async function shellPreferences(storage: ShellSdk['storage']): Promise<Preferences> {
  const values = new Map<string, string | null>();
  await Promise.all(manifest.od.storage.legacyKeys.map(async ({ key }) => {
    const result = await storage.get({ key });
    if (result.ok) values.set(key, result.data.value);
  }));
  const draft = await storage.get({ key: 'homeDraft', area: 'session' });
  if (draft.ok) values.set('homeDraft', draft.data.value);
  // Use a fixed physical key so account and workspace identifiers never appear in storage keys.
  const slots = new Map<string, string>();
  const saved = await storage.get({ key: 'homeDrafts', area: 'session' });
  if (saved.ok && saved.data.value) {
    try {
      for (const entry of JSON.parse(saved.data.value)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          slots.set(entry[0], entry[1]);
        }
      }
    } catch {
      // fail-open: a damaged session draft must not prevent the product from mounting.
    }
  }
  return {
    get: (key) => key.startsWith('homeDraft.') ? slots.get(key) ?? null : values.get(key) ?? null,
    set(key, value) {
      if (key.startsWith('homeDraft.')) {
        if (value) slots.set(key, value);
        else slots.delete(key);
        if (slots.size) settleStorageWrite(storage.set({ key: 'homeDrafts', value: JSON.stringify([...slots]), area: 'session' }));
        else settleStorageWrite(storage.remove({ key: 'homeDrafts', area: 'session' }));
        return;
      }
      values.set(key, value);
      if (key === 'homeDraft') {
        if (value) settleStorageWrite(storage.set({ key, value, area: 'session' }));
        else settleStorageWrite(storage.remove({ key, area: 'session' }));
      } else settleStorageWrite(storage.set({ key, value }));
    },
  };
}
