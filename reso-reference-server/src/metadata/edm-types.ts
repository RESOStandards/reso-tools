/**
 * The Edm type each field is served with, and exact 64-bit integers.
 *
 * A JavaScript number holds integers exactly only up to 2^53 - 1, and an `Edm.Int64` reaches 2^63 - 1. Inside the
 * server an integer is a `number` while it fits that range, exactly as before, and a `bigint` once it does not, so no
 * value is ever rounded on its way from a URL, a request body or the database to the response.
 */

import type { ResoField } from './types.js';

/** Edm integer types, with the range the OData ABNF gives each. */
const INTEGER_RANGES: Readonly<Record<string, readonly [bigint, bigint]>> = {
  'Edm.Byte': [0n, 255n],
  'Edm.SByte': [-128n, 127n],
  'Edm.Int16': [-32768n, 32767n],
  'Edm.Int32': [-2147483648n, 2147483647n],
  'Edm.Int64': [-9223372036854775808n, 9223372036854775807n]
};

/** Edm types written as a number with a fraction or an exponent. */
const FRACTIONAL_TYPES: ReadonlySet<string> = new Set(['Edm.Decimal', 'Edm.Double', 'Edm.Single']);

export const INT64_MIN = -9223372036854775808n;
export const INT64_MAX = 9223372036854775807n;

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The Edm type a field is served with: the type the `$metadata` document advertises. It follows the EDMX generator
 * (reso-common `toEdmxType`): a Data Dictionary `Edm.Decimal` or `Edm.Double` with scale 0 is a whole number and is
 * advertised as `Edm.Int64`. Keys are never enumerations, so the enumeration modes do not come into it.
 */
export const servedEdmType = (field: ResoField): string =>
  (field.type === 'Edm.Decimal' || field.type === 'Edm.Double') && (field.scale ?? 0) === 0 ? 'Edm.Int64' : field.type;

/** Whether a served type is an Edm integer type. */
export const isIntegerType = (type: string): boolean => type in INTEGER_RANGES;

/** Whether a served type is numeric: its literals are never quoted. */
export const isNumericType = (type: string): boolean => isIntegerType(type) || FRACTIONAL_TYPES.has(type);

/** The range of an Edm integer type, or undefined for any other type. */
export const integerRange = (type: string): readonly [bigint, bigint] | undefined => INTEGER_RANGES[type];

/** An exact integer as the server carries it: a number while that is exact, a bigint beyond it. */
export const narrowInteger = (value: bigint): number | bigint => (value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value);

/** Whether text is an integer in decimal digits with an optional sign, the form `BigInt` reads exactly. */
export const isIntegerText = (text: string): boolean => /^[+-]?\d+$/.test(text);

/** Integer text to an exact integer. `BigInt` reads a leading `-` and not a leading `+`, which the ABNF allows. */
export const parseIntegerText = (text: string): bigint => BigInt(text.startsWith('+') ? text.slice(1) : text);

/** Whether a field is served as `Edm.Int64` or `Edm.Decimal`, the two types `IEEE754Compatible=true` turns to strings. */
export const isIeee754StringField = (field: ResoField): boolean => {
  const type = servedEdmType(field);
  return type === 'Edm.Int64' || type === 'Edm.Decimal';
};
