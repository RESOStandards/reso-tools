/** Small helpers for building stored records in tests. */

import { type JsonRecord, contentHash } from '../../src/identity/record-identity.js';
import type { StoredRecord } from '../../src/state/types.js';

export const OBSERVED_AT = '2026-12-29T00:00:00.000Z';

/** The id `recordKeyOf` gives a single-key record. */
export const idOf = (model: string, key: string | number): string => `${model}\u0000${JSON.stringify([key])}`;

/** A Property record keyed by ListingKey, with the given extra fields. */
export const property = (key: string | number, fields: JsonRecord = {}): StoredRecord => {
  const data: JsonRecord = { ListingKey: key, ...fields };
  return {
    id: idOf('Property', key),
    model: 'Property',
    keyValues: [key],
    recordKey: String(key),
    hash: contentHash(data),
    data,
    observedAt: OBSERVED_AT
  };
};
