/**
 * JSON parsing that keeps large integers exact.
 *
 * `JSON.parse` reads every number into a JavaScript number, which holds integers exactly only up
 * to 2^53. An Edm.Int64 above that is rounded: `16306586587758593` is read as
 * `16306586587758592`. A value used as a key, or compared with another, has to be the value the
 * server sent.
 */

/** What a reviver is told about the value it is given: its text in the document, for a primitive. */
interface ReviverContext {
  readonly source?: string;
}

const INTEGER_SOURCE = /^-?\d+$/;

const exactInteger = (_key: string, value: unknown, context?: ReviverContext): unknown =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  !Number.isSafeInteger(value) &&
  context?.source !== undefined &&
  INTEGER_SOURCE.test(context.source)
    ? BigInt(context.source)
    : value;

/**
 * Parses JSON as `JSON.parse` does, except that an integer outside the range a number holds
 * exactly comes back as a bigint with every digit the document had. Every other value is what
 * `JSON.parse` returns. `String()` of either form gives the digits.
 *
 * It reads the number's source text, which the runtime gives a reviver (Node.js 22 and later).
 * On a runtime that does not, the values are the rounded numbers `JSON.parse` returns.
 *
 * @throws SyntaxError when the text is not JSON, as `JSON.parse` does.
 */
export const parseJsonExact = (text: string): unknown => JSON.parse(text, exactInteger);
