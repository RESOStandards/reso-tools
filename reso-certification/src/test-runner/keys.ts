/**
 * Keys in requests and responses: the type a key has in the server's metadata, the exact value a
 * response carried, and the text that names one record.
 *
 * A key is written from its Edm type in `$metadata`: a numeric key without quotes, a string key in
 * single quotes. The formatter lives in @reso-standards/reso-client; this module is what the
 * certification runners need around it.
 */

import { type KeyValue, isValidKeyLiteral, keyLiteralText, parseJsonExact } from '@reso-standards/reso-client';
import type { EntityType, ODataResponse } from './types.js';

/** Sixteen digits in a row: the shortest an integer above 2^53 can be. */
const LONG_DIGIT_RUN = /\d{16}/;

/**
 * The Edm type of an entity type's key property, from the metadata. Undefined when it declares no key, or when the
 * key's type is not an Edm primitive type (an enumeration or a type definition): such a key is written as a string,
 * as it was before key types were read, rather than with a type name in front of its quotes.
 */
export const keyTypeOf = (entityType: EntityType | undefined): string | undefined => {
  const keyField = entityType?.keyProperties[0];
  const type = keyField === undefined ? undefined : entityType?.properties.find(p => p.name === keyField)?.type;
  return type?.startsWith('Edm.') ? type : undefined;
};

/**
 * A response's body with every large integer exact: read again from the text the server sent, so
 * an Edm.Int64 above 2^53 is a bigint with all its digits instead of a rounded number.
 *
 * Only for reading a key or a sequence. The checks that validate a record keep reading
 * `response.body`, so what they see does not change. When there is no text to read again, or it
 * is not JSON, or it holds no integer that long, this is `response.body` itself.
 */
export const exactBody = (response: ODataResponse): unknown => {
  const text = response.rawBody;
  if (typeof text !== 'string' || text.trim() === '') return response.body;
  // An integer outside the safe range has at least 16 digits. Text with no such run of digits has nothing to
  // keep exact, and the body already parsed is returned as it is.
  if (!LONG_DIGIT_RUN.test(text)) return response.body;
  try {
    return parseJsonExact(text);
  } catch {
    return response.body;
  }
};

/** The records of a collection response, with every large integer exact. Empty when the body is not a collection. */
export const exactRecords = (response: ODataResponse): ReadonlyArray<Readonly<Record<string, unknown>>> => {
  const body = exactBody(response);
  const value = typeof body === 'object' && body !== null ? (body as { readonly value?: unknown }).value : undefined;
  return Array.isArray(value)
    ? value.filter((r): r is Readonly<Record<string, unknown>> => typeof r === 'object' && r !== null && !Array.isArray(r))
    : [];
};

/** One record by its key, as the request names it and as a person reads it: `Property('A1')`, `EntityEvent(42)`. */
export const describeEntity = (resource: string, key: KeyValue, keyType: string | undefined): string =>
  `${resource}(${keyLiteralText(key, keyType)})`;

/**
 * What is wrong with a key value for the type its key has in the metadata, or undefined when
 * nothing is. The request is written as the metadata says either way, so this is for the text of
 * the assertion that reports the request.
 */
export const keyLiteralProblem = (keyField: string, key: KeyValue, keyType: string | undefined): string | undefined =>
  keyType === undefined || isValidKeyLiteral(key, keyType)
    ? undefined
    : `${keyField} is ${keyType} in the metadata and the value ${JSON.stringify(String(key))} is not a valid ${keyType} literal; the request wrote it as the metadata declares the key`;
