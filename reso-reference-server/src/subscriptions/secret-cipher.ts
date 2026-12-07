/**
 * Signing secrets at rest. A signing secret has to be kept in a form the server can sign with, so it cannot be
 * hashed; it is encrypted, with AES-256-GCM from `node:crypto`, and the key comes from a key provider.
 *
 * What is stored for a secret is one string:
 *
 *   enc.v1.<key id>.<wrapped data key, or "-">.<nonce>.<authentication tag>.<ciphertext>
 *
 * Every part is base64url. The key id says which key decrypts it, so keys can be rotated: a new secret is sealed with
 * the current key, and an old one still opens with the key it names. The subscription key is bound in as additional
 * authenticated data, so a stored secret copied onto another subscription does not open.
 *
 * Two providers:
 * - `createEnvironmentKeyProvider`: a 32-byte key from the server's settings, with earlier keys kept for opening.
 * - `createKmsKeyProvider`: envelope encryption. Each secret gets its own data key from a key management service;
 *   the data key is stored beside the secret only in its encrypted form, and the service decrypts it when the secret
 *   is opened. The service is passed in as two operations, so this module imports no SDK.
 *
 * A secret is opened only to sign a delivery or to check a challenge response. Nothing here logs.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const FORMAT = 'enc';
const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const NO_WRAPPED_KEY = '-';

/** A key to encrypt one secret with. */
export interface EncryptionKey {
  readonly keyId: string;
  /** 32 bytes. */
  readonly key: Buffer;
  /** The key itself, encrypted by the key management service, to be stored beside the secret. Envelope providers only. */
  readonly wrappedKey?: Buffer;
}

export interface KeyProvider {
  /** The key the next secret is sealed with. */
  readonly forEncryption: () => Promise<EncryptionKey>;
  /** The key a stored secret names. Rejects when this provider does not have it. */
  readonly forDecryption: (keyId: string, wrappedKey: Buffer | undefined) => Promise<Buffer>;
}

export interface SecretCipher {
  /** Encrypts a secret for storage. `context` is the subscription key. */
  readonly seal: (secret: string, context: string) => Promise<string>;
  /** Decrypts a stored secret. Rejects when it is not in the stored form, was altered or belongs to another context. */
  readonly open: (stored: string, context: string) => Promise<string>;
}

/** Whether a stored value is in the encrypted form. A value that is not is never used as a secret. */
export const isSealed = (stored: string): boolean => stored.startsWith(`${FORMAT}.${VERSION}.`);

const encode = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const decode = (text: string): Buffer => Buffer.from(text, 'base64url');

export const createSecretCipher = (keys: KeyProvider): SecretCipher => ({
  seal: async (secret, context) => {
    const { keyId, key, wrappedKey } = await keys.forEncryption();
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, nonce);
    cipher.setAAD(Buffer.from(context, 'utf-8'));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf-8'), cipher.final()]);
    return [
      FORMAT,
      VERSION,
      encode(Buffer.from(keyId, 'utf-8')),
      wrappedKey ? encode(wrappedKey) : NO_WRAPPED_KEY,
      encode(nonce),
      encode(cipher.getAuthTag()),
      encode(ciphertext)
    ].join('.');
  },

  open: async (stored, context) => {
    const parts = stored.split('.');
    if (parts.length !== 7 || parts[0] !== FORMAT || parts[1] !== VERSION) throw new Error('The stored signing secret is not encrypted.');
    const [, , keyId, wrapped, nonce, tag, ciphertext] = parts;
    const key = await keys.forDecryption(decode(keyId).toString('utf-8'), wrapped === NO_WRAPPED_KEY ? undefined : decode(wrapped));
    const decipher = createDecipheriv(ALGORITHM, key, decode(nonce));
    decipher.setAAD(Buffer.from(context, 'utf-8'));
    decipher.setAuthTag(decode(tag));
    return Buffer.concat([decipher.update(decode(ciphertext)), decipher.final()]).toString('utf-8');
  }
});

/** A key as the settings give it: base64 of exactly 32 bytes. */
export const parseKey = (base64: string, name: string): Buffer => {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES) throw new Error(`${name} must be the base64 encoding of exactly ${KEY_BYTES} bytes.`);
  return key;
};

/** An id for a key when the settings give none: the start of its SHA-256, which says which key without revealing it. */
export const defaultKeyId = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

export interface EnvironmentKeys {
  readonly current: { readonly id: string; readonly key: Buffer };
  /** Keys that were current before, by id: still used to open what they sealed. */
  readonly previous: Readonly<Record<string, Buffer>>;
}

/** A key provider on keys from the server's settings. */
export const createEnvironmentKeyProvider = (keys: EnvironmentKeys): KeyProvider => ({
  forEncryption: async () => ({ keyId: keys.current.id, key: keys.current.key }),
  forDecryption: async keyId => {
    if (keyId === keys.current.id) return keys.current.key;
    if (Object.hasOwn(keys.previous, keyId)) return keys.previous[keyId];
    throw new Error(`No key with id ${keyId} is configured to open this signing secret.`);
  }
});

/** The two operations of a key management service that envelope encryption needs (the shape of AWS KMS). */
export interface KeyManagementService {
  /** A new 256-bit data key: in the clear, to use now, and encrypted under the named key, to store. */
  readonly generateDataKey: (keyId: string) => Promise<{ readonly plaintext: Uint8Array; readonly ciphertext: Uint8Array }>;
  /** The data key in the clear, from its encrypted form. */
  readonly decrypt: (keyId: string, ciphertext: Uint8Array) => Promise<Uint8Array>;
}

/**
 * Envelope encryption with a key management service: a new data key for every secret, stored encrypted beside it.
 * The key id stored with a secret is the service's key that wrapped its data key, so that key can be rotated too.
 */
export const createKmsKeyProvider = (service: KeyManagementService, serviceKeyId: string): KeyProvider => ({
  forEncryption: async () => {
    const dataKey = await service.generateDataKey(serviceKeyId);
    return { keyId: serviceKeyId, key: Buffer.from(dataKey.plaintext), wrappedKey: Buffer.from(dataKey.ciphertext) };
  },
  forDecryption: async (keyId, wrappedKey) => {
    if (wrappedKey === undefined)
      throw new Error('This signing secret has no wrapped data key and was not sealed by the key management service.');
    return Buffer.from(await service.decrypt(keyId, wrappedKey));
  }
});
