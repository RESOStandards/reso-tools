/**
 * Signing secrets at rest (secret-cipher.ts): AES-256-GCM behind a key provider, with a key from the settings and
 * with envelope encryption through a key management service. The service here is a fake the test supplies: no AWS
 * account, no request off this machine.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type KeyManagementService,
  createEnvironmentKeyProvider,
  createKmsKeyProvider,
  createSecretCipher,
  defaultKeyId,
  isSealed,
  parseKey
} from '../src/subscriptions/secret-cipher.js';

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const SUBSCRIPTION = '5f0c1a3e-0000-4000-8000-000000000001';
const keyA = Buffer.alloc(32, 1);
const keyB = Buffer.alloc(32, 2);

const environmentCipher = (
  current: Buffer,
  id: string,
  previous: Readonly<Record<string, Buffer>> = {}
): ReturnType<typeof createSecretCipher> => createSecretCipher(createEnvironmentKeyProvider({ current: { id, key: current }, previous }));

/** Replaces one of the seven parts of a stored secret. */
const withPart = (stored: string, index: number, value: string): string =>
  stored
    .split('.')
    .map((part, at) => (at === index ? value : part))
    .join('.');

describe('a key from the settings', () => {
  it('seals a secret into the stored form and opens it again', async () => {
    const cipher = environmentCipher(keyA, 'key-a');
    const stored = await cipher.seal(SECRET, SUBSCRIPTION);
    expect(isSealed(stored)).toBe(true);
    expect(stored.split('.')).toHaveLength(7);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(SECRET.slice('whsec_'.length));
    expect(await cipher.open(stored, SUBSCRIPTION)).toBe(SECRET);
  });

  it('stores the id of the key with the secret, and no wrapped key', async () => {
    const stored = await environmentCipher(keyA, 'key-a').seal(SECRET, SUBSCRIPTION);
    const [format, version, keyId, wrapped] = stored.split('.');
    expect([format, version, Buffer.from(keyId, 'base64url').toString('utf-8'), wrapped]).toEqual(['enc', 'v1', 'key-a', '-']);
  });

  it('uses a new nonce every time: the same secret never seals to the same text', async () => {
    const cipher = environmentCipher(keyA, 'key-a');
    expect(await cipher.seal(SECRET, SUBSCRIPTION)).not.toBe(await cipher.seal(SECRET, SUBSCRIPTION));
  });

  it('opens with an earlier key after the key is rotated, and seals with the new one', async () => {
    const old = await environmentCipher(keyA, 'key-a').seal(SECRET, SUBSCRIPTION);
    const rotated = environmentCipher(keyB, 'key-b', { 'key-a': keyA });
    expect(await rotated.open(old, SUBSCRIPTION)).toBe(SECRET);
    const fresh = await rotated.seal(SECRET, SUBSCRIPTION);
    expect(Buffer.from(fresh.split('.')[2], 'base64url').toString('utf-8')).toBe('key-b');
    expect(await rotated.open(fresh, SUBSCRIPTION)).toBe(SECRET);
  });

  it('refuses a secret sealed with a key it no longer has', async () => {
    const old = await environmentCipher(keyA, 'key-a').seal(SECRET, SUBSCRIPTION);
    await expect(environmentCipher(keyB, 'key-b').open(old, SUBSCRIPTION)).rejects.toThrow(/No key with id key-a/);
  });

  it('refuses a secret sealed with a different key under the same id', async () => {
    const stored = await environmentCipher(keyA, 'same').seal(SECRET, SUBSCRIPTION);
    await expect(environmentCipher(keyB, 'same').open(stored, SUBSCRIPTION)).rejects.toThrow();
  });

  it('refuses a stored secret that was altered, in the ciphertext, the tag or the nonce', async () => {
    const cipher = environmentCipher(keyA, 'key-a');
    const stored = await cipher.seal(SECRET, SUBSCRIPTION);
    const flipped = (part: string): string => {
      const bytes = Buffer.from(part, 'base64url');
      bytes[0] ^= 1;
      return bytes.toString('base64url');
    };
    const parts = stored.split('.');
    for (const index of [4, 5, 6]) {
      await expect(cipher.open(withPart(stored, index, flipped(parts[index])), SUBSCRIPTION)).rejects.toThrow();
    }
  });

  it('refuses a stored secret moved to another subscription', async () => {
    const cipher = environmentCipher(keyA, 'key-a');
    const stored = await cipher.seal(SECRET, SUBSCRIPTION);
    await expect(cipher.open(stored, 'another-subscription')).rejects.toThrow();
  });

  it('refuses a value that is not in the stored form, such as a secret stored in the clear', async () => {
    const cipher = environmentCipher(keyA, 'key-a');
    expect(isSealed(SECRET)).toBe(false);
    await expect(cipher.open(SECRET, SUBSCRIPTION)).rejects.toThrow(/not encrypted/);
    await expect(cipher.open('enc.v2.a.b.c.d.e', SUBSCRIPTION)).rejects.toThrow(/not encrypted/);
  });

  it('accepts a key only as base64 of exactly 32 bytes', () => {
    expect(parseKey(keyA.toString('base64'), 'KEY')).toEqual(keyA);
    expect(() => parseKey(Buffer.alloc(16).toString('base64'), 'KEY')).toThrow(/KEY must be the base64 encoding of exactly 32 bytes/);
    expect(() => parseKey('', 'KEY')).toThrow();
  });

  it('derives a key id that says which key without revealing it', () => {
    expect(defaultKeyId(keyA)).toMatch(/^[0-9a-f]{16}$/);
    expect(defaultKeyId(keyA)).toBe(defaultKeyId(Buffer.alloc(32, 1)));
    expect(defaultKeyId(keyA)).not.toBe(defaultKeyId(keyB));
  });
});

describe('envelope encryption with a key management service', () => {
  /**
   * A stand-in for the service: it wraps data keys with a master key it alone holds, and records what it was asked.
   * The master key never leaves this function, as the real one never leaves the service.
   */
  const fakeService = (): KeyManagementService & { readonly calls: string[]; readonly dataKeys: Buffer[] } => {
    const masters: Readonly<Record<string, Buffer>> = { 'alias/subscriptions': randomBytes(32), 'alias/other': randomBytes(32) };
    const calls: string[] = [];
    const dataKeys: Buffer[] = [];
    return {
      calls,
      dataKeys,
      generateDataKey: async keyId => {
        calls.push(`generateDataKey ${keyId}`);
        const plaintext = randomBytes(32);
        dataKeys.push(plaintext);
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', masters[keyId], nonce);
        const ciphertext = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
        return { plaintext, ciphertext };
      },
      decrypt: async (keyId, ciphertext) => {
        calls.push(`decrypt ${keyId}`);
        const wrapped = Buffer.from(ciphertext);
        const decipher = createDecipheriv('aes-256-gcm', masters[keyId], wrapped.subarray(0, 12));
        decipher.setAuthTag(wrapped.subarray(wrapped.length - 16));
        return Buffer.concat([decipher.update(wrapped.subarray(12, wrapped.length - 16)), decipher.final()]);
      }
    };
  };

  it('seals each secret with its own data key and stores that key only in its wrapped form', async () => {
    const service = fakeService();
    const cipher = createSecretCipher(createKmsKeyProvider(service, 'alias/subscriptions'));
    const first = await cipher.seal(SECRET, SUBSCRIPTION);
    const second = await cipher.seal(SECRET, 'another-subscription');

    expect(service.calls).toEqual(['generateDataKey alias/subscriptions', 'generateDataKey alias/subscriptions']);
    expect(service.dataKeys[0].equals(service.dataKeys[1])).toBe(false);
    const [, , keyId, wrapped] = first.split('.');
    expect(Buffer.from(keyId, 'base64url').toString('utf-8')).toBe('alias/subscriptions');
    expect(wrapped).not.toBe('-');
    // Neither the secret nor the data key in the clear is in what is stored.
    for (const stored of [first, second]) {
      expect(stored).not.toContain(SECRET.slice('whsec_'.length));
      for (const dataKey of service.dataKeys) expect(stored).not.toContain(dataKey.toString('base64url'));
    }
  });

  it('opens a secret by having the service unwrap its data key', async () => {
    const service = fakeService();
    const cipher = createSecretCipher(createKmsKeyProvider(service, 'alias/subscriptions'));
    const stored = await cipher.seal(SECRET, SUBSCRIPTION);
    expect(await cipher.open(stored, SUBSCRIPTION)).toBe(SECRET);
    expect(service.calls).toEqual(['generateDataKey alias/subscriptions', 'decrypt alias/subscriptions']);
  });

  it('opens with the service key the secret names, after the provider moves to another', async () => {
    const service = fakeService();
    const stored = await createSecretCipher(createKmsKeyProvider(service, 'alias/subscriptions')).seal(SECRET, SUBSCRIPTION);
    const moved = createSecretCipher(createKmsKeyProvider(service, 'alias/other'));
    expect(await moved.open(stored, SUBSCRIPTION)).toBe(SECRET);
    expect(service.calls.at(-1)).toBe('decrypt alias/subscriptions');
  });

  it('refuses when the service cannot unwrap the data key', async () => {
    const service = fakeService();
    const cipher = createSecretCipher(createKmsKeyProvider(service, 'alias/subscriptions'));
    const stored = await cipher.seal(SECRET, SUBSCRIPTION);
    const wrapped = Buffer.from(stored.split('.')[3], 'base64url');
    wrapped[20] ^= 1;
    await expect(cipher.open(withPart(stored, 3, wrapped.toString('base64url')), SUBSCRIPTION)).rejects.toThrow();
  });

  it('refuses a secret that was sealed without a wrapped key', async () => {
    const service = fakeService();
    const local = await environmentCipher(keyA, 'alias/subscriptions').seal(SECRET, SUBSCRIPTION);
    await expect(createSecretCipher(createKmsKeyProvider(service, 'alias/subscriptions')).open(local, SUBSCRIPTION)).rejects.toThrow(
      /no wrapped data key/
    );
    expect(service.calls).toEqual([]);
  });
});
