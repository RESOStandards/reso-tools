/**
 * OData key literals: how a key value is written in a key predicate (`Resource(<key>)`) or a
 * key list (`Key in (<key>,<key>)`), and how a key is read back from an entity URL.
 *
 * The rules are the expression parser's literal rules, which the reference server reads keys
 * with too, so a key this package writes is one the server reads. How a key is written depends on
 * the Edm type its property has in the server's `$metadata`: a numeric key is never quoted, a
 * string key is in single quotes with any single quote inside it doubled, and the other primitive
 * types follow their literal form in the OData ABNF.
 *
 * A function here that is given no type writes the key as an Edm.String. The entity functions
 * (`readEntity`, `updateEntity`, `replaceEntity`, `deleteEntity`) never fall back to that: they
 * read the key's type from `$metadata`.
 */

import {
  EDM_STRING,
  type LiteralValue,
  NUMERIC_TYPES,
  encodeLiteral,
  formatLiteral,
  formatLiteralList,
  isNumericType,
  isValidLiteral,
  keyFromEntityUrl
} from '@reso-standards/odata-expression-parser';

/** A key value as a caller has it: text, a number, a bigint for an integer a number cannot hold exactly, or a boolean. */
export type KeyValue = LiteralValue;

/** The Edm types whose key literal is a number: written without quotes. */
export const NUMERIC_KEY_TYPES: ReadonlyArray<string> = NUMERIC_TYPES;

/** True when keys of this Edm type are written as a bare number. */
export const isNumericKeyType = (edmType: string | undefined): boolean => isNumericType(edmType);

/**
 * A key value as an OData literal, percent-encoded for a URL path: what goes between the
 * parentheses of a key predicate. `123` for a numeric type, `'O''Brien'` for Edm.String,
 * `duration'P1D'` for Edm.Duration, bare for Edm.Guid, Edm.Date, Edm.DateTimeOffset,
 * Edm.TimeOfDay and Edm.Boolean. With no type, an Edm.String.
 *
 * The type decides the form, never the value: a value that is not a valid literal of a numeric
 * type is still written bare. Use {@link isValidKeyLiteral} to report it.
 */
export const formatKeyLiteral = (value: KeyValue, edmType: string = EDM_STRING): string => encodeLiteral(value, edmType);

/**
 * A key value as an OData literal, not percent-encoded: for an expression that is encoded as a
 * whole (a `$filter`), and for text a person reads. With no type, an Edm.String.
 */
export const keyLiteralText = (value: KeyValue, edmType: string = EDM_STRING): string => formatLiteral(value, edmType);

/** A key predicate for a single key, percent-encoded: `(123)` or `('ABC')`. With no type, an Edm.String. */
export const formatKeyPredicate = (value: KeyValue, edmType: string = EDM_STRING): string => `(${formatKeyLiteral(value, edmType)})`;

/** A key list for the `in` operator, not percent-encoded: `(1,2,3)` or `('a','b')`. With no type, Edm.String. */
export const keyListText = (values: ReadonlyArray<KeyValue>, edmType: string = EDM_STRING): string => formatLiteralList(values, edmType);

/**
 * Whether a value is a valid literal of the Edm type, including the range of an integer type. A
 * string takes any text, and so does a value with no type.
 */
export const isValidKeyLiteral = (value: KeyValue, edmType?: string): boolean => edmType === undefined || isValidLiteral(value, edmType);

/**
 * The single key an entity URL names, as its value: `ABC` from `.../Property('ABC')`, `123` from
 * `.../EntityEvent(123)`. Both the quoted and the bare form are read, whatever the key's type,
 * because the URL is one a server wrote. Undefined when the path does not end in a single key.
 */
export const parseKeyFromUrl = (url: string): string | undefined => keyFromEntityUrl(url);
