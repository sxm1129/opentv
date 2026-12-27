import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { CloudMasterKeyRing } from '../config.ts';

export interface EncryptedSecret {
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  keyVersion: number;
}

function secretAad(keyId: string, keyVersion: number): Buffer {
  return Buffer.from(`${keyId}:${keyVersion}`, 'utf8');
}

export function encryptSubKey(
  plaintext: string,
  keyId: string,
  ring: CloudMasterKeyRing,
): EncryptedSecret {
  const keyVersion = ring.currentVersion;
  const masterKey = ring.keys.get(keyVersion);
  if (!masterKey || masterKey.length !== 32) {
    throw new Error(`Missing 32-byte master key for version ${keyVersion}`);
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
  cipher.setAAD(secretAad(keyId, keyVersion));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertextB64: encrypted.toString('base64'),
    ivB64: iv.toString('base64'),
    authTagB64: authTag.toString('base64'),
    keyVersion,
  };
}

export function decryptSubKey(
  encrypted: EncryptedSecret,
  keyId: string,
  ring: CloudMasterKeyRing,
): string {
  const masterKey = ring.keys.get(encrypted.keyVersion);
  if (!masterKey || masterKey.length !== 32) {
    throw new Error(`Missing 32-byte master key for version ${encrypted.keyVersion}`);
  }
  const iv = Buffer.from(encrypted.ivB64, 'base64');
  const authTag = Buffer.from(encrypted.authTagB64, 'base64');
  if (iv.length !== 12) throw new Error('Invalid AES-GCM IV length');
  if (authTag.length !== 16) throw new Error('Invalid AES-GCM auth tag length');
  const ciphertext = Buffer.from(encrypted.ciphertextB64, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
  decipher.setAAD(secretAad(keyId, encrypted.keyVersion));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function formatKeyHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 10) return `${trimmed.slice(0, 3)}...`;
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}
