/**
 * V2-H.4.3 — AES-256-GCM for encrypted backup artifacts.
 *
 * Encrypted blob layout (self-describing, no manifest required to decrypt):
 *   [ magic "AGBKP001"  8 bytes ]
 *   [ iv                 12 bytes ]
 *   [ auth tag           16 bytes ]
 *   [ ciphertext        remainder ]
 */

import * as crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm' as const;
const MAGIC = Buffer.from('AGBKP001', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES + TAG_BYTES;
const KEY_BYTES = 32;

export function parseEncryptionKey(base64: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(base64, 'base64');
  } catch {
    throw new Error('BACKUP_ENCRYPTION_KEY is not valid base64');
  }
  if (key.length !== KEY_BYTES) {
    throw new Error(
      'BACKUP_ENCRYPTION_KEY must decode to exactly ' +
        KEY_BYTES +
        ' bytes; got ' +
        key.length +
        '. Generate with: openssl rand -base64 32'
    );
  }
  return key;
}

export interface EncryptedBlob {
  blob: Buffer;
  iv: Buffer;
  tag: Buffer;
}

export function encryptBuffer(plain: Buffer, key: Buffer): EncryptedBlob {
  if (key.length !== KEY_BYTES) {
    throw new Error('encryption key must be ' + KEY_BYTES + ' bytes');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([MAGIC, iv, tag, ciphertext]);
  return { blob, iv, tag };
}

export function decryptBlob(blob: Buffer, key: Buffer): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error('encryption key must be ' + KEY_BYTES + ' bytes');
  }
  if (blob.length < HEADER_BYTES) {
    throw new Error('encrypted blob too short');
  }
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('encrypted blob magic mismatch');
  }
  const iv = blob.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const tag = blob.subarray(MAGIC.length + IV_BYTES, HEADER_BYTES);
  const ciphertext = blob.subarray(HEADER_BYTES);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
