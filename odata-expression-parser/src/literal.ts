/**
 * OData primitive literals by Edm type: how a value is written in a URL, and how a literal in a URL is read back.
 *
 * This is the one place these rules live. The client writes keys with them and the reference server reads keys with
 * them, so the two cannot disagree. How a key is written depends on the type its property has in `$metadata`: a
 * numeric key is never quoted, a string key is in single quotes with any single quote inside it doubled, and the other
 * types follow their literal form in the OData ABNF.
 *
 * Sources, the same in OData 4.0 (errata 03) and 4.01:
 * - URL Conventions, Section 2.1: "Percent-decode path segments, query option names, and query option values exactly
 *   once".
 * - URL Conventions, Section 2.2: "single quotes within string literals are represented as two consecutive single
 *   quotes". `People('O''Neil')` and `Categories('Smartphone%2FTablet')` are valid; `People('O%27Neil')` and
 *   `Categories('Smartphone/Tablet')` are not.
 * - ABNF: `string = SQUOTE *( SQUOTE-in-string / pchar-no-SQUOTE ) SQUOTE`, with `SQUOTE = "'" / "%27"`.
 *
 * Where the two versions differ, values are written in the form both accept: a duration with its `duration` prefix
 * (required in 4.0, optional in 4.01), and an enumeration value with its type name when one is given.
 *
 * @see https://docs.oasis-open.org/odata/odata/v4.01/os/abnf/odata-abnf-construction-rules.txt
 */

/** A value as a caller has it: text, a number, a bigint for an integer a number cannot hold exactly, or a boolean. */
export type LiteralValue = string | number | bigint | boolean;

/** How a type's literal is written: a bare number, another bare form, or text in single quotes. */
export type LiteralForm = 'number' | 'bare' | 'quoted';

/** A literal read as a type, or what is wrong with it. */
export type LiteralResult =
  | {
      readonly ok: true;
      /** The value: a quoted literal without its quotes, prefix and escapes; any other literal in canonical form. */
      readonly value: string;
    }
  | { readonly ok: false; readonly problem: 'form' | 'range' };

export const EDM_STRING = 'Edm.String';
const EDM_BINARY = 'Edm.Binary';
const EDM_BOOLEAN = 'Edm.Boolean';
const EDM_DURATION = 'Edm.Duration';

/** The Edm integer types, with the range the ABNF gives each. */
const INTEGER_RANGES: Readonly<Record<string, readonly [bigint, bigint]>> = {
  'Edm.Byte': [0n, 255n],
  'Edm.SByte': [-128n, 127n],
  'Edm.Int16': [-32768n, 32767n],
  'Edm.Int32': [-2147483648n, 2147483647n],
  'Edm.Int64': [-9223372036854775808n, 9223372036854775807n]
};

/** The Edm types written as a number that may have a fraction or an exponent. */
const FRACTIONAL_TYPES: ReadonlyArray<string> = ['Edm.Decimal', 'Edm.Double', 'Edm.Single'];

/** The Edm integer types. */
export const INTEGER_TYPES: ReadonlyArray<string> = Object.keys(INTEGER_RANGES);

/** The Edm types whose literal is a number: never quoted. */
export const NUMERIC_TYPES: ReadonlyArray<string> = [...INTEGER_TYPES, ...FRACTIONAL_TYPES];

/** The other types written without quotes, each with its literal form (ABNF `booleanValue`, `guidValue` and so on). */
const BARE_FORMS: Readonly<Record<string, RegExp>> = {
  'Edm.Boolean': /^(?:true|false)$/i,
  'Edm.Guid': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'Edm.Date': /^-?\d{4,}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  'Edm.DateTimeOffset':
    /^-?\d{4,}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,12})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i,
  'Edm.TimeOfDay': /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,12})?)?$/
};

/** ABNF `int64Value` and its siblings: an optional sign and digits. */
const INTEGER_LITERAL = /^[+-]?\d+$/;

/** ABNF `decimalValue` (4.01, which 4.0's `doubleValue` matches): digits, a fraction, an exponent, or NaN and INF. */
const FRACTIONAL_LITERAL = /^(?:[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?|NaN|-?INF)$/i;

/** ABNF `durationValue`. */
const DURATION_VALUE = /^[+-]?P(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/i;

/** ABNF `binaryValue`: base64url, padding optional. */
const BINARY_VALUE = /^[A-Za-z0-9_-]*={0,2}$/;

/** A quoted literal with an optional prefix before the quotes: `'abc'`, `duration'P1D'`, `binary'AQ'`, `ns.Type'Value'`. */
const QUOTED_LITERAL = /^([A-Za-z_][A-Za-z0-9_.]*)?'((?:[^']|'')*)'$/s;

const QUOTE = "'";
const DOUBLED_QUOTE = "''";

/** Whether a type is an Edm integer type. */
export const isIntegerType = (type: string | undefined): boolean => type !== undefined && Object.hasOwn(INTEGER_RANGES, type);

/** Whether a type's literal is a number, never quoted. */
export const isNumericType = (type: string | undefined): boolean =>
  type !== undefined && (isIntegerType(type) || FRACTIONAL_TYPES.includes(type));

/** The range of an Edm integer type, or undefined for any other type. */
export const integerRange = (type: string): readonly [bigint, bigint] | undefined =>
  Object.hasOwn(INTEGER_RANGES, type) ? INTEGER_RANGES[type] : undefined;

/** How literals of a type are written. A type not listed here (Edm.String, an enumeration) is quoted. */
export const literalForm = (type: string): LiteralForm => {
  if (isNumericType(type)) return 'number';
  return Object.hasOwn(BARE_FORMS, type) ? 'bare' : 'quoted';
};

/** The prefix a quoted literal of this type is written with: `binary` and `duration` (ABNF), or an enumeration's type. */
const quotedPrefix = (type: string): string => {
  if (type === EDM_BINARY) return 'binary';
  if (type === EDM_DURATION) return 'duration';
  // An enumeration is quoted under its qualified type name; Edm.String and other Edm types take no prefix.
  return type.startsWith('Edm.') ? '' : type;
};

const written = (value: LiteralValue, type: string, encode: (text: string) => string): string => {
  const text = String(value);
  if (literalForm(type) !== 'quoted') return encode(type === EDM_BOOLEAN ? text.toLowerCase() : text);
  return `${quotedPrefix(type)}${QUOTE}${encode(text.replaceAll(QUOTE, DOUBLED_QUOTE))}${QUOTE}`;
};

/**
 * A value as an OData literal of its type, not percent-encoded: `123`, `'O''Neil'`, `true`, `duration'P1D'`. For an
 * expression encoded as a whole, such as a `$filter`, and for text a person reads.
 *
 * The type decides the form, never the value: a value that is not a valid literal of a numeric type is still written
 * bare, and a request built from it is refused by the server. {@link isValidLiteral} says whether it is valid.
 */
export const formatLiteral = (value: LiteralValue, type: string): string => written(value, type, text => text);

/**
 * A value as an OData literal of its type, percent-encoded for a URL path: what goes between the parentheses of a key
 * predicate. The quotes stay as they are; the text inside is encoded, so a `/`, `#`, `?` or `%` in a key cannot end the
 * path segment or the URL.
 */
export const encodeLiteral = (value: LiteralValue, type: string): string => written(value, type, encodeURIComponent);

/** A key predicate for a single key, percent-encoded: `(123)` or `('ABC')`. */
export const formatKeyPredicate = (value: LiteralValue, type: string): string => `(${encodeLiteral(value, type)})`;

/** A list of values for the `in` operator, not percent-encoded: `(1,2,3)` or `('a','b')`. */
export const formatLiteralList = (values: ReadonlyArray<LiteralValue>, type: string): string =>
  `(${values.map(value => formatLiteral(value, type)).join(',')})`;

const readInteger = (literal: string, type: string): LiteralResult => {
  if (!INTEGER_LITERAL.test(literal)) return { ok: false, problem: 'form' };
  // BigInt reads a leading '-' and not a leading '+', which the ABNF allows.
  const value = BigInt(literal.startsWith('+') ? literal.slice(1) : literal);
  const [min, max] = INTEGER_RANGES[type];
  return value < min || value > max ? { ok: false, problem: 'range' } : { ok: true, value: value.toString() };
};

const readQuoted = (literal: string, type: string): LiteralResult => {
  const match = QUOTED_LITERAL.exec(literal);
  if (match === null) return { ok: false, problem: 'form' };
  const [, prefix, inner] = match;
  const value = inner.replaceAll(DOUBLED_QUOTE, QUOTE);
  if (type === EDM_BINARY) return prefix === 'binary' && BINARY_VALUE.test(value) ? { ok: true, value } : { ok: false, problem: 'form' };
  if (type === EDM_DURATION) {
    return (prefix === undefined || prefix === 'duration') && DURATION_VALUE.test(value)
      ? { ok: true, value }
      : { ok: false, problem: 'form' };
  }
  // An enumeration may carry its qualified type name; nothing else carries a prefix.
  if (prefix !== undefined && (type.startsWith('Edm.') || prefix !== type)) return { ok: false, problem: 'form' };
  return { ok: true, value };
};

/**
 * Read a literal as a type. The literal must already be percent-decoded, exactly once, as URL Conventions 2.1 says.
 * An integer is checked against its type's range and returned in canonical form, exactly, at any size.
 */
export const parseLiteral = (literal: string, type: string): LiteralResult => {
  if (isIntegerType(type)) return readInteger(literal, type);
  if (isNumericType(type))
    return FRACTIONAL_LITERAL.test(literal) ? { ok: true, value: literal.replace(/^\+/, '') } : { ok: false, problem: 'form' };
  const bare = Object.hasOwn(BARE_FORMS, type) ? BARE_FORMS[type] : undefined;
  if (bare !== undefined) return bare.test(literal) ? { ok: true, value: literal } : { ok: false, problem: 'form' };
  return readQuoted(literal, type);
};

/** Whether a value, written as a literal of its type, reads back as one. Any text is a valid string. */
export const isValidLiteral = (value: LiteralValue, type: string): boolean => parseLiteral(formatLiteral(value, type), type).ok;

/** A key predicate read against the key property's name and type, or what is wrong with it. */
export type KeyPredicateResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly problem: 'encoding' | 'empty' | 'form' | 'range' | 'name';
      /** For `name`: the name the predicate gave, which is not the key's. */
      readonly name?: string;
      /** For `form` and `range`: the literal, decoded, that is not a valid key. */
      readonly literal?: string;
    };

const decodeOnce = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/**
 * Read a key predicate: what is between the parentheses of `Resource(...)`, percent-encoded as it arrived. Accepts the
 * canonical form `Resource(literal)` and the named form `Resource(KeyField=literal)`.
 */
export const parseKeyPredicate = (encodedPredicate: string, keyField: string, type: string): KeyPredicateResult => {
  const decoded = decodeOnce(encodedPredicate);
  if (decoded === undefined) return { ok: false, problem: 'encoding' };
  if (decoded.length === 0) return { ok: false, problem: 'empty' };
  const named = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(decoded);
  if (named !== null && named[1] !== keyField) return { ok: false, problem: 'name', name: named[1] };
  const literal = named === null ? decoded : named[2];
  const read = parseLiteral(literal, type);
  return read.ok ? read : { ...read, literal };
};

/** The key at the end of an entity URL's path: quoted, with doubled quotes inside, or bare. */
const ENTITY_URL_KEY = /\((?:'((?:[^']|'')*)'|([^()',=]+))\)$/;

/**
 * The single key an entity URL names, as its value: `ABC` from `.../Property('ABC')`, `123` from `.../EntityEvent(123)`.
 * Both the quoted and the bare form are read, whatever the key's type, because the URL is one a server wrote (a
 * `Location` header, an `@odata.id`). Undefined when the path does not end in a single key.
 */
export const keyFromEntityUrl = (url: string): string | undefined => {
  const [path] = url.trim().split(/[?#]/);
  const text = decodeOnce(path);
  if (text === undefined) return undefined;
  const match = text.match(ENTITY_URL_KEY);
  if (!match) return undefined;
  const key = match[1]?.replaceAll(DOUBLED_QUOTE, QUOTE) ?? match[2];
  return key === '' ? undefined : key;
};
