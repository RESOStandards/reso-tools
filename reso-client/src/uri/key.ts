/**
 * OData key literals: how a key value is written in a key predicate (`Resource(<key>)`) or a
 * key list (`Key in (<key>,<key>)`), and how a key is read back from an entity URL.
 *
 * How a key is written depends on the Edm type its property has in the server's `$metadata`. A
 * numeric key is never quoted. A string key is in single quotes, with any single quote inside it
 * doubled. The other primitive types follow their literal form in the OData 4.01 ABNF.
 *
 * @see https://docs.oasis-open.org/odata/odata/v4.01/os/abnf/odata-abnf-construction-rules.txt
 */

/** A key value as a caller has it: text, a number, or a bigint for an integer a number cannot hold exactly. */
export type KeyValue = string | number | bigint | boolean;

const EDM_BINARY = 'Edm.Binary';
const EDM_BOOLEAN = 'Edm.Boolean';
const EDM_DATE = 'Edm.Date';
const EDM_DATE_TIME_OFFSET = 'Edm.DateTimeOffset';
const EDM_TIME_OF_DAY = 'Edm.TimeOfDay';
const EDM_GUID = 'Edm.Guid';
const EDM_DECIMAL = 'Edm.Decimal';

const INTEGER_KEY_TYPES: ReadonlyArray<string> = ['Edm.Byte', 'Edm.SByte', 'Edm.Int16', 'Edm.Int32', 'Edm.Int64'];
const FLOATING_KEY_TYPES: ReadonlyArray<string> = ['Edm.Double', 'Edm.Single'];

/** The Edm types whose key literal is a number: written without quotes. */
export const NUMERIC_KEY_TYPES: ReadonlyArray<string> = [...INTEGER_KEY_TYPES, EDM_DECIMAL, ...FLOATING_KEY_TYPES];

/** The other Edm types whose literal is written without quotes. */
const OTHER_BARE_KEY_TYPES: ReadonlyArray<string> = [EDM_BOOLEAN, EDM_DATE, EDM_DATE_TIME_OFFSET, EDM_TIME_OF_DAY, EDM_GUID];

const BINARY_PREFIX = 'binary';
const QUOTE = "'";
const DOUBLED_QUOTE = "''";

const INTEGER_LITERAL = /^[+-]?\d+$/;
const DECIMAL_LITERAL = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const NOT_A_NUMBER_LITERALS: ReadonlyArray<string> = ['NaN', 'INF', '-INF'];
const BOOLEAN_LITERAL = /^(true|false)$/i;
const DATE_LITERAL = /^-?\d{4,}-\d{2}-\d{2}$/;
const DATE_TIME_OFFSET_LITERAL = /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,12})?)?(Z|[+-]\d{2}:\d{2})$/i;
const TIME_OF_DAY_LITERAL = /^\d{2}:\d{2}(:\d{2}(\.\d{1,12})?)?$/;
const GUID_LITERAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when keys of this Edm type are written as a bare number. */
export const isNumericKeyType = (edmType: string | undefined): boolean => edmType !== undefined && NUMERIC_KEY_TYPES.includes(edmType);

/** A literal split into what is written as it is and what goes inside quotes. */
interface LiteralParts {
  readonly prefix: string;
  readonly text: string;
  readonly quoted: boolean;
}

const literalParts = (value: KeyValue, edmType: string | undefined): LiteralParts => {
  const text = String(value);
  // No type: the form every key had before types were passed, kept for callers that have no metadata.
  if (edmType === undefined) return { prefix: '', text, quoted: true };
  if (NUMERIC_KEY_TYPES.includes(edmType) || OTHER_BARE_KEY_TYPES.includes(edmType)) return { prefix: '', text, quoted: false };
  const escaped = text.replaceAll(QUOTE, DOUBLED_QUOTE);
  // Edm.String, Edm.Duration, an enumeration and any type not listed above: a quoted literal.
  return { prefix: edmType === EDM_BINARY ? BINARY_PREFIX : '', text: escaped, quoted: true };
};

const join = (parts: LiteralParts, encode: (text: string) => string): string =>
  parts.quoted ? `${parts.prefix}${QUOTE}${encode(parts.text)}${QUOTE}` : encode(parts.text);

/**
 * A key value as an OData literal, percent-encoded for a URL path: what goes between the
 * parentheses of a key predicate.
 *
 * With `edmType`, the literal follows the type: `123` for a numeric type, `'O''Brien'` for
 * Edm.String, bare for Edm.Guid, Edm.Date, Edm.DateTimeOffset, Edm.TimeOfDay and Edm.Boolean.
 * Without it, the value is written in single quotes as it is, which is what this package did
 * before key types were passed. Pass the type from the server's `$metadata` whenever it is known.
 *
 * The type decides the form, never the value: a value that is not a valid literal of a numeric
 * type is still written bare. Use {@link isValidKeyLiteral} to report it.
 */
export const formatKeyLiteral = (value: KeyValue, edmType?: string): string => join(literalParts(value, edmType), encodeURIComponent);

/**
 * A key value as an OData literal, not percent-encoded: for an expression that is encoded as a
 * whole (a `$filter`), and for text a person reads.
 */
export const keyLiteralText = (value: KeyValue, edmType?: string): string => join(literalParts(value, edmType), text => text);

/** A key predicate for a single key, percent-encoded: `(123)` or `('ABC')`. */
export const formatKeyPredicate = (value: KeyValue, edmType?: string): string => `(${formatKeyLiteral(value, edmType)})`;

/** A key list for the `in` operator, not percent-encoded: `(1,2,3)` or `('a','b')`. */
export const keyListText = (values: ReadonlyArray<KeyValue>, edmType?: string): string =>
  `(${values.map(value => keyLiteralText(value, edmType)).join(',')})`;

/**
 * Whether a value is a valid literal of the Edm type. A type whose literal is quoted takes any
 * text, as does no type at all.
 */
export const isValidKeyLiteral = (value: KeyValue, edmType?: string): boolean => {
  const text = String(value);
  if (edmType === undefined) return true;
  if (INTEGER_KEY_TYPES.includes(edmType)) return INTEGER_LITERAL.test(text);
  if (edmType === EDM_DECIMAL) return DECIMAL_LITERAL.test(text);
  if (FLOATING_KEY_TYPES.includes(edmType)) return DECIMAL_LITERAL.test(text) || NOT_A_NUMBER_LITERALS.includes(text);
  if (edmType === EDM_BOOLEAN) return BOOLEAN_LITERAL.test(text);
  if (edmType === EDM_DATE) return DATE_LITERAL.test(text);
  if (edmType === EDM_DATE_TIME_OFFSET) return DATE_TIME_OFFSET_LITERAL.test(text);
  if (edmType === EDM_TIME_OF_DAY) return TIME_OF_DAY_LITERAL.test(text);
  if (edmType === EDM_GUID) return GUID_LITERAL.test(text);
  return true;
};

/** The key at the end of an entity URL's path: quoted, with doubled quotes inside, or bare. */
const ENTITY_URL_KEY = /\((?:'((?:[^']|'')*)'|([^()',=]+))\)$/;

const decoded = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/**
 * The single key an entity URL names, as its value: `ABC` from `.../Property('ABC')`, `123` from
 * `.../EntityEvent(123)`. Both the quoted and the bare form are read, whatever the key's type,
 * because the URL is one a server wrote. Undefined when the path does not end in a single key.
 */
export const parseKeyFromUrl = (url: string): string | undefined => {
  const [path] = url.trim().split(/[?#]/);
  const text = decoded(path);
  if (text === undefined) return undefined;
  const match = text.match(ENTITY_URL_KEY);
  if (!match) return undefined;
  const key = match[1]?.replaceAll(DOUBLED_QUOTE, QUOTE) ?? match[2];
  return key === '' ? undefined : key;
};
