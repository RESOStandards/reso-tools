/**
 * Which record this is, and which state of it.
 *
 * Identity is the record's key: the model's key properties in `<Key>` order, with the values as served. State is the
 * full SHA-256 of the record's canonical JSON. A record is the same record across visits when its key is the same, and
 * unchanged when its hash is the same.
 *
 * A hash describes the record as this client sees it, not the record itself: clients with different access can see
 * different fields of one record and so hash it differently. A state store keeps the hashes for one view (see
 * `ViewFingerprint`) and never compares them across views.
 */

import { createHash } from 'node:crypto';
import { type LiteralValue, formatLiteral } from '@reso-standards/odata-expression-parser';
import type { ModelDef } from '../model/types.js';

/** A JSON value as parsed. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [name: string]: JsonValue };

/** A record as served: a JSON object. */
export type JsonRecord = { readonly [name: string]: JsonValue };

/**
 * The same value with every object's properties in one order (by UTF-16 code unit) at every depth. A JSON object is an
 * unordered set of names and values, so a server may write one record's properties in another order on another visit
 * and it is still the same record. Arrays keep their order, which is data.
 */
export const inCanonicalOrder = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) return value.map(inCanonicalOrder);
  if (value === null || typeof value !== 'object') return value;
  const record = value as JsonRecord;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map(name => [name, inCanonicalOrder(record[name])])
  );
};

/** Canonical JSON text: the same data always gives the same text. */
export const canonicalJson = (value: JsonValue): string => JSON.stringify(inCanonicalOrder(value));

/** The full SHA-256, hex, of canonical JSON. */
export const sha256OfJson = (value: JsonValue): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * An instance annotation or control information property, such as `@odata.etag`, `@odata.id` or
 * `ListPrice@Core.Description`. These describe the response, not the record, and may change between two visits to
 * the same state.
 */
export const isAnnotationProperty = (name: string): boolean => name.includes('@');

/** Which properties a content hash leaves out. */
export interface HashOptions {
  /** Properties to leave out of the hash. Defaults to every annotation and control information property. */
  readonly excludeProperty?: (name: string) => boolean;
}

/** The record without the properties the hash leaves out, at the top level. */
export const hashedProperties = (record: JsonRecord, options: HashOptions = {}): JsonRecord => {
  const exclude = options.excludeProperty ?? isAnnotationProperty;
  return Object.fromEntries(Object.entries(record).filter(([name]) => !exclude(name)));
};

/** The record's content hash: SHA-256 of its canonical JSON, without the excluded properties. */
export const contentHash = (record: JsonRecord, options: HashOptions = {}): string => sha256OfJson(hashedProperties(record, options));

/** A record's key. */
export interface RecordKey {
  /** The model the key belongs to. */
  readonly model: string;
  /** The key values in `<Key>` order, as served. */
  readonly values: ReadonlyArray<LiteralValue>;
  /**
   * The key as `ResourceRecordKey` carries it: the value itself for a single key, `Name=literal,...` for a composite
   * key, each literal written for its Edm type (a number bare, a string quoted).
   */
  readonly recordKey: string;
  /** An exact internal identity: the model and the typed values, so `1` and `'1'` never collide. */
  readonly id: string;
}

/** Why a record has no key. */
export interface MissingKey {
  readonly model: string;
  /** The key properties the record does not carry, or carries as null. */
  readonly missing: ReadonlyArray<string>;
}

const isLiteralValue = (value: JsonValue | undefined): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * The record's key, or what is missing. A record without its key properties gets no substitute identity: the caller
 * reports it.
 */
export const recordKeyOf = (model: ModelDef, record: JsonRecord): RecordKey | MissingKey => {
  if (model.keyFields.length === 0) return { model: model.name, missing: [] };
  const missing = model.keyFields.filter(name => !isLiteralValue(record[name]));
  if (missing.length > 0) return { model: model.name, missing };
  const values = model.keyFields.map(name => record[name] as LiteralValue);
  const typeOf = (name: string): string => model.fields.get(name)?.type ?? 'Edm.String';
  const recordKey =
    values.length === 1
      ? String(values[0])
      : model.keyFields.map((name, index) => `${name}=${formatLiteral(values[index], typeOf(name))}`).join(',');
  return { model: model.name, values, recordKey, id: `${model.name}\u0000${JSON.stringify(values)}` };
};

/** True when `recordKeyOf` found a key. */
export const hasKey = (key: RecordKey | MissingKey): key is RecordKey => 'id' in key;

/**
 * What a client can see of a source: the source, a label for the credential (never the credential itself) and the
 * fields it selects. Hashes are comparable only within one view.
 */
export interface ViewDescription {
  readonly source: string;
  readonly credentialLabel?: string;
  /** The model the view is of. */
  readonly model: string;
  /** The properties the view can return: `$select`, or every field the metadata declares for the model. */
  readonly fields: ReadonlyArray<string>;
}

/** A short, stable fingerprint of a view. */
export type ViewFingerprint = string;

/** The view's fingerprint: the SHA-256 of its canonical description, with the field list sorted. */
export const viewFingerprint = (view: ViewDescription): ViewFingerprint =>
  sha256OfJson({
    source: view.source,
    credentialLabel: view.credentialLabel ?? null,
    model: view.model,
    fields: [...view.fields].sort()
  });
