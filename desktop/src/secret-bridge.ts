import type { ChildProcess } from 'node:child_process';
export interface DesktopStorage {
  getSelectedStorageBackend(): string;
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

const namespace = 'OpenTV credentials v1\n';

// This listener belongs only to the spawned child. No renderer or HTTP decrypt API.
export function attachSecretBridge(child: ChildProcess, storage: DesktopStorage) {
  child.on('message', async message => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'opentv:secret') return;
    const { id, operation, data } = message as Record<string, unknown>;
    if (typeof id !== 'string' || typeof data !== 'string') return;
    let result: string | undefined;
    try {
      if (!await storage.isAsyncEncryptionAvailable() || (process.platform === 'linux' &&
          ['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))) {
        throw new Error('No OS credential store');
      }
      if (operation === 'seal') {
        result = (await storage.encryptStringAsync(namespace + data)).toString('base64');
      } else if (operation === 'open') {
        const plaintext = (await storage.decryptStringAsync(Buffer.from(data, 'base64'))).result;
        if (plaintext.startsWith(namespace)) result = plaintext.slice(namespace.length);
      }
    } catch {
      // fail-open: never send native errors or key material in diagnostics.
    }
    if (child.connected) child.send({ type: 'opentv:secret-result', id, result }, () => {});
  });
}
