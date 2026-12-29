/**
 * Integers a JavaScript number cannot hold exactly, in Web API Core's integer checks.
 *
 * An Edm.Int64 above 2^53 is rounded when it is read into a number: `9007199254740993` becomes
 * `9007199254740992`. A filter built from the rounded value asks the server about a value it never sent,
 * and a returned value compared as a number can look as if it does not satisfy a filter it does satisfy.
 *
 * So a sampled integer outside the safe range is carried as its digits in a string, which is what the
 * filter sends and what a report can hold as JSON, and is compared as an integer of any size. An integer
 * within the safe range is a number, read and compared exactly as before.
 */

/** A sampled integer: a number, or its exact digits as text when a number cannot hold it. */
export type CoreInteger = number | string;

const INTEGER_TEXT = /^-?\d+$/;
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** A value as an exact integer: a bigint, a number that is an integer, or text that is all digits. */
export const exactInteger = (value: unknown): bigint | undefined => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : undefined;
  return typeof value === 'string' && INTEGER_TEXT.test(value) ? BigInt(value) : undefined;
};

const isSafe = (value: bigint): boolean => value >= MIN_SAFE && value <= MAX_SAFE;

/** True when the value is an integer a number cannot hold exactly. */
export const isUnsafeInteger = (value: unknown): boolean => {
  const exact = exactInteger(value);
  return exact !== undefined && !isSafe(exact);
};

/** An exact integer as a sampled value: a number within the safe range, else its digits. */
export const toCoreInteger = (value: bigint): CoreInteger => (isSafe(value) ? Number(value) : value.toString());

/** Orders two exact integers: negative, zero or positive. */
export const compareExact = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A value for the text of an assertion: JSON as before, except that an integer a number cannot hold is written
 * as its digits, whether it is a bigint (which JSON cannot write) or the digits in a string.
 */
export const showValue = (value: unknown): string =>
  typeof value === 'bigint' || (typeof value === 'string' && isUnsafeInteger(value)) ? String(value) : JSON.stringify(value);
