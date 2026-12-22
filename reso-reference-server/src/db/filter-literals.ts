/**
 * The value a `$filter` literal is compared with in a database.
 *
 * The parser gives an integer literal outside the safe range of a JavaScript number its exact digits (`exact`). That
 * value is bound as a bigint, so `EntityEventSequence gt 16306586587758593` compares against that integer and not
 * against the nearest double. Every other literal is bound as it always was.
 */

import type { FilterExpression } from '@reso-standards/odata-expression-parser';
import { INT64_MAX, INT64_MIN } from '../metadata/edm-types.js';

type LiteralExpr = Extract<FilterExpression, { readonly type: 'literal' }>;

/** A literal's value, exact for an integer above 2^53. An integer no `Edm.Int64` can hold is a client error. */
export const literalValue = (expr: LiteralExpr): string | number | boolean | bigint | null => {
  if (expr.exact === undefined) return expr.value;
  const value = BigInt(expr.exact);
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new Error(`Integer literal in $filter is out of range for Edm.Int64: ${expr.exact}`);
  }
  return value;
};
