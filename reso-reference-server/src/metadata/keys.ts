/**
 * Keys in URLs, read and written by the key property's Edm type.
 *
 * "How the key is referenced depends on its type" (Web API Core, Section 2.5.3). The type is the one the server's own
 * `$metadata` document advertises for the key property. A numeric key is never quoted: `EntityEvent(123)`. A string
 * key is a string literal: single quotes, with a single quote inside it doubled, as in `Member('O''Brien')`. The
 * literal forms are those of the OData 4.01 ABNF.
 */

import { integerRange, isIntegerText, isIntegerType, isNumericType, narrowInteger, parseIntegerText, servedEdmType } from './edm-types.js';
import type { ResoField } from './types.js';

const EDM_STRING = 'Edm.String';

/** What a key is read against: the key property's name and the fields that carry its type. */
export interface KeyedResource {
  readonly resource: string;
  readonly keyField: string;
  readonly fields: ReadonlyArray<ResoField>;
}

/** A key read from a URL, or why it could not be. */
export type KeyResult =
  | {
      readonly ok: true;
      /** The key's value: a string key without its quotes and escapes, any other key in canonical form. */
      readonly value: string;
    }
  | { readonly ok: false; readonly reason: string };

/** The served Edm type of a resource's key property. A key the metadata does not describe is read as a string. */
export const keyTypeOf = (ctx: Pick<KeyedResource, 'keyField' | 'fields'>): string => {
  const field = ctx.fields.find(candidate => candidate.fieldName === ctx.keyField);
  return field === undefined ? EDM_STRING : servedEdmType(field);
};

/** Bare literal forms of the non-numeric primitive types (OData 4.01 ABNF), without anchors. */
const BARE_LITERALS: Readonly<Record<string, RegExp>> = {
  'Edm.Boolean': /^(?:true|false)$/i,
  'Edm.Guid': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'Edm.Date': /^-?\d{4,}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  'Edm.DateTimeOffset':
    /^-?\d{4,}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,12})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i,
  'Edm.TimeOfDay': /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,12})?)?$/,
  'Edm.Duration': /^(?:duration')?[+-]?P(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?'?$/i
};

/** `decimalValue` and the `Edm.Double`/`Edm.Single` forms: digits, an optional fraction and exponent, or NaN/INF. */
const FRACTIONAL_LITERAL = /^(?:[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?|NaN|-?INF)$/i;

/** A string literal: single quotes around text in which every single quote is doubled. */
const STRING_LITERAL = /^'((?:[^']|'')*)'$/;

const article = (type: string): string => (/^[AEIO]/i.test(type) ? 'an' : 'a');

/** What a key of this type looks like, for the message that goes with a 400. */
const expectedForm = (ctx: KeyedResource, type: string): string => {
  const what = `The key of ${ctx.resource} is ${ctx.keyField}, ${article(type)} ${type}`;
  if (isNumericType(type)) return `${what}: write it as a number without quotes, as in ${ctx.resource}(123).`;
  if (type in BARE_LITERALS) return `${what}: write it as ${article(type)} ${type} literal without quotes.`;
  return `${what}: write it in single quotes, with any single quote inside it doubled, as in ${ctx.resource}('abc').`;
};

/** Read one literal as the key's type. */
const parseKeyLiteral = (literal: string, ctx: KeyedResource, type: string): KeyResult => {
  const refuse = (): KeyResult => ({ ok: false, reason: `Invalid key ${literal}. ${expectedForm(ctx, type)}` });

  if (isIntegerType(type)) {
    if (!isIntegerText(literal)) return refuse();
    const value = parseIntegerText(literal);
    const [min, max] = integerRange(type) ?? [value, value];
    return value < min || value > max
      ? { ok: false, reason: `Invalid key ${literal}: out of range for ${type}. ${expectedForm(ctx, type)}` }
      : { ok: true, value: value.toString() };
  }

  if (isNumericType(type)) {
    return FRACTIONAL_LITERAL.test(literal) ? { ok: true, value: literal.replace(/^\+/, '') } : refuse();
  }

  const bare = BARE_LITERALS[type];
  if (bare !== undefined) return bare.test(literal) ? { ok: true, value: literal } : refuse();

  // Edm.String, and any type with no bare form here (an enumeration, for one): a quoted literal.
  const quoted = STRING_LITERAL.exec(literal);
  return quoted === null ? refuse() : { ok: true, value: quoted[1].replace(/''/g, "'") };
};

/**
 * Read the key predicate of a URL path: what is between the parentheses of `/Resource(...)`, percent-encoded as it
 * arrived. Accepts the canonical form `Resource(literal)` and the named form `Resource(KeyField=literal)`.
 */
export const parseKeyPredicate = (encodedPredicate: string, ctx: KeyedResource): KeyResult => {
  const type = keyTypeOf(ctx);
  const decoded = ((): string | undefined => {
    try {
      return decodeURIComponent(encodedPredicate);
    } catch {
      return undefined;
    }
  })();
  if (decoded === undefined) return { ok: false, reason: `Malformed percent-encoding in the key. ${expectedForm(ctx, type)}` };
  if (decoded.length === 0) return { ok: false, reason: `Missing resource key in URL. ${expectedForm(ctx, type)}` };

  const named = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(decoded);
  if (named === null) return parseKeyLiteral(decoded, ctx, type);
  return named[1] === ctx.keyField
    ? parseKeyLiteral(named[2], ctx, type)
    : { ok: false, reason: `${named[1]} is not the key of ${ctx.resource}. ${expectedForm(ctx, type)}` };
};

/** The key predicate of a request path such as `/Property('abc')` or `/Property('abc')/Media`, still encoded. */
export const keyPredicateOf = (path: string): string | undefined => /^\/[^/(]+\(([^/]*)\)(?:\/[^/]*)?$/.exec(path)?.[1];

/** A key as a literal of its type: numbers and the other bare types as they are, anything else quoted. */
export const formatKeyLiteral = (value: string, type: string): string =>
  isNumericType(type) || type in BARE_LITERALS ? value : `'${value.replace(/'/g, "''")}'`;

/** `Resource(key)` as it is written in a link, the literal formed by the key's type. */
export const keyedPath = (resource: string, value: string, type: string): string => `${resource}(${formatKeyLiteral(value, type)})`;

/**
 * A key as the value a database compares the key property to: an exact integer for an integer key, a number for
 * another numeric key, a boolean for a boolean key, and the text itself for everything else.
 */
export const keyQueryValue = (value: string, type: string): unknown => {
  if (isIntegerType(type) && isIntegerText(value)) return narrowInteger(parseIntegerText(value));
  if (isNumericType(type)) return Number(value.replace(/^(-?)INF$/i, '$1Infinity'));
  if (type === 'Edm.Boolean') return value.toLowerCase() === 'true';
  return value;
};
