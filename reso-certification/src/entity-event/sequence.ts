/**
 * EntityEventSequence values, kept exact.
 *
 * EntityEventSequence is Edm.Int64. A JavaScript number holds integers exactly only up to 2^53, so
 * a larger sequence is carried as a bigint with every digit the server sent, and sequences are
 * compared as integers of any size. A filter built from a rounded sequence would ask the server
 * about a value it never sent, and two sequences next to each other could compare as equal.
 */

import type { EntityEventSequenceValue } from './types.js';

const INTEGER_TEXT = /^-?\d+$/;

/** A bigint as a number when a number holds it exactly, else the bigint. */
const narrowed = (value: bigint): EntityEventSequenceValue =>
  value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;

/**
 * An EntityEventSequence as a response gave it. A large integer the exact parse kept is kept; an
 * integer sent as text keeps every digit; anything else is read as a number, as it always was, so
 * a value that is not a number at all is NaN and fails the structure check.
 */
export const toSequence = (value: unknown): EntityEventSequenceValue => {
  if (typeof value === 'bigint') return narrowed(value);
  if (typeof value === 'string' && INTEGER_TEXT.test(value)) return narrowed(BigInt(value));
  return Number(value);
};

/** True when the value is a sequence the checks can order: an integer of any size, or a finite number. */
export const isSequence = (value: unknown): value is EntityEventSequenceValue =>
  typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value));

const asInteger = (value: EntityEventSequenceValue): bigint | undefined =>
  typeof value === 'bigint' ? value : Number.isInteger(value) ? BigInt(value) : undefined;

/**
 * Orders two sequences: negative when `a` is lower, positive when it is higher, zero when they are
 * equal. Integers are compared as integers of any size, never as numbers. A value that is not an
 * integer has no exact form, and is compared as the number it is (NaN orders against nothing).
 */
export const compareSequences = (a: EntityEventSequenceValue, b: EntityEventSequenceValue): number => {
  const x = asInteger(a);
  const y = asInteger(b);
  if (x !== undefined && y !== undefined) return x < y ? -1 : x > y ? 1 : 0;
  return Math.sign(Number(a) - Number(b));
};

/** The lowest of the sequences. Undefined for none. */
export const minSequence = (sequences: ReadonlyArray<EntityEventSequenceValue>): EntityEventSequenceValue | undefined =>
  sequences.reduce<EntityEventSequenceValue | undefined>(
    (lowest, s) => (lowest === undefined || compareSequences(s, lowest) < 0 ? s : lowest),
    undefined
  );

/** The highest of the sequences. Undefined for none. */
export const maxSequence = (sequences: ReadonlyArray<EntityEventSequenceValue>): EntityEventSequenceValue | undefined =>
  sequences.reduce<EntityEventSequenceValue | undefined>(
    (highest, s) => (highest === undefined || compareSequences(s, highest) > 0 ? s : highest),
    undefined
  );

/**
 * A sequence for a report that is written as JSON: the number when a number holds it exactly, else
 * its digits as text, because JSON has no way to write a bigint.
 */
export const reportSequence = (value: EntityEventSequenceValue): number | string => (typeof value === 'bigint' ? value.toString() : value);
