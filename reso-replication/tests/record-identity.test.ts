import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type RecordKey,
  canonicalJson,
  contentHash,
  hasKey,
  inCanonicalOrder,
  recordKeyOf,
  viewFingerprint
} from '../src/identity/record-identity.js';
import { buildModel, requireModel } from '../src/model/build-model.js';
import type { ModelDef } from '../src/model/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const model = buildModel(readFileSync(join(here, 'fixtures/small-metadata.xml'), 'utf8'));
const property = requireModel(model, 'Property');
const entityEvent = requireModel(model, 'EntityEvent');

describe('canonical JSON', () => {
  it('orders properties at every depth and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(inCanonicalOrder([2, 1])).toEqual([2, 1]);
  });
});

describe('content hash', () => {
  it('is the full 64-character SHA-256', () => {
    expect(contentHash({ ListingKey: 'a' })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the same for the same data in another property order', () => {
    expect(contentHash({ ListingKey: 'a', ListPrice: 1 })).toBe(contentHash({ ListPrice: 1, ListingKey: 'a' }));
  });

  it('changes when a value changes, including false and 0 against null', () => {
    const base = contentHash({ ListingKey: 'a', Flag: null });
    expect(contentHash({ ListingKey: 'a', Flag: false })).not.toBe(base);
    expect(contentHash({ ListingKey: 'a', Flag: 0 })).not.toBe(base);
  });

  it('leaves out annotations and control information by default', () => {
    const plain = contentHash({ ListingKey: 'a' });
    expect(contentHash({ ListingKey: 'a', '@odata.etag': 'W/"1"', 'ListingKey@Core.Description': 'x' })).toBe(plain);
  });

  it('takes a caller rule for what to leave out', () => {
    const withoutMedia = (name: string) => name === 'MediaURL';
    expect(contentHash({ MediaKey: 'm', MediaURL: 'https://a?sig=1' }, { excludeProperty: withoutMedia })).toBe(
      contentHash({ MediaKey: 'm', MediaURL: 'https://a?sig=2' }, { excludeProperty: withoutMedia })
    );
  });
});

describe('record key', () => {
  const keyOf = (m: ModelDef, record: Record<string, unknown>): RecordKey => {
    const key = recordKeyOf(m, record as never);
    if (!hasKey(key)) throw new Error(`no key: ${key.missing.join(',')}`);
    return key;
  };

  it('is the key value for a single string key', () => {
    expect(keyOf(property, { ListingKey: 'abc', ListPrice: 1 })).toMatchObject({ model: 'Property', values: ['abc'], recordKey: 'abc' });
  });

  it('keeps a numeric key as a number and never collides with the same digits as text', () => {
    const numeric = keyOf(entityEvent, { EntityEventSequence: 42 });
    expect(numeric.values).toEqual([42]);
    expect(numeric.recordKey).toBe('42');
    expect(numeric.id).not.toBe(keyOf(entityEvent, { EntityEventSequence: '42' }).id);
  });

  it('reports the missing key properties instead of inventing an identity', () => {
    expect(recordKeyOf(property, { ListPrice: 1 })).toEqual({ model: 'Property', missing: ['ListingKey'] });
    expect(recordKeyOf(property, { ListingKey: null })).toEqual({ model: 'Property', missing: ['ListingKey'] });
  });

  it('writes a composite key as name=literal pairs, each for its type', () => {
    const composite: ModelDef = {
      ...property,
      keyFields: ['ListingKey', 'BedroomsTotal']
    };
    expect(keyOf(composite, { ListingKey: "O'Neil", BedroomsTotal: 3 }).recordKey).toBe("ListingKey='O''Neil',BedroomsTotal=3");
  });
});

describe('view fingerprint', () => {
  const view = { source: 'https://example.test/odata', credentialLabel: 'idx', model: 'Property', fields: ['ListPrice', 'ListingKey'] };

  it('does not depend on field order', () => {
    expect(viewFingerprint(view)).toBe(viewFingerprint({ ...view, fields: ['ListingKey', 'ListPrice'] }));
  });

  it('changes when the credential or the fields change', () => {
    expect(viewFingerprint({ ...view, credentialLabel: 'back-office' })).not.toBe(viewFingerprint(view));
    expect(viewFingerprint({ ...view, fields: ['ListingKey'] })).not.toBe(viewFingerprint(view));
  });
});
