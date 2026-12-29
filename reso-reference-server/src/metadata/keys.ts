/**
 * Keys in URLs, read and written by the key property's Edm type.
 *
 * "How the key is referenced depends on its type" (Web API Core, Section 2.5.3). The type is the one the server's own
 * `$metadata` document advertises for the key property. A numeric key is never quoted: `EntityEvent(123)`. A string
 * key is a string literal: single quotes, with a single quote inside it doubled, as in `Member('O''Brien')`. The
 * literal forms are those of the OData ABNF, and the rules are the expression parser's, which the client writes keys
 * with, so the two cannot disagree.
 */

import { formatLiteral, literalForm, parseKeyPredicate as readKeyPredicate } from '@reso-standards/odata-expression-parser';
import { isIntegerText, isIntegerType, isNumericType, narrowInteger, parseIntegerText, servedEdmType } from './edm-types.js';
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

const article = (type: string): string => (/^[AEIO]/i.test(type) ? 'an' : 'a');

/** What a key of this type looks like, for the message that goes with a 400. */
const expectedForm = (ctx: KeyedResource, type: string): string => {
  const what = `The key of ${ctx.resource} is ${ctx.keyField}, ${article(type)} ${type}`;
  const form = literalForm(type);
  if (form === 'number') return `${what}: write it as a number without quotes, as in ${ctx.resource}(123).`;
  if (form === 'bare') return `${what}: write it as ${article(type)} ${type} literal without quotes.`;
  return `${what}: write it in single quotes, with any single quote inside it doubled, as in ${ctx.resource}('abc').`;
};

/**
 * Read the key predicate of a URL path: what is between the parentheses of `/Resource(...)`, percent-encoded as it
 * arrived. Accepts the canonical form `Resource(literal)` and the named form `Resource(KeyField=literal)`. The literal
 * rules are the expression parser's, the same rules the client writes keys with.
 */
export const parseKeyPredicate = (encodedPredicate: string, ctx: KeyedResource): KeyResult => {
  const type = keyTypeOf(ctx);
  const read = readKeyPredicate(encodedPredicate, ctx.keyField, type);
  if (read.ok) return read;
  const expected = expectedForm(ctx, type);
  switch (read.problem) {
    case 'encoding':
      return { ok: false, reason: `Malformed percent-encoding in the key. ${expected}` };
    case 'empty':
      return { ok: false, reason: `Missing resource key in URL. ${expected}` };
    case 'name':
      return { ok: false, reason: `${read.name} is not the key of ${ctx.resource}. ${expected}` };
    case 'range':
      return { ok: false, reason: `Invalid key ${read.literal}: out of range for ${type}. ${expected}` };
    case 'form':
      return { ok: false, reason: `Invalid key ${read.literal}. ${expected}` };
  }
};

/** The key predicate of a request path such as `/Property('abc')` or `/Property('abc')/Media`, still encoded. */
export const keyPredicateOf = (path: string): string | undefined => /^\/[^/(]+\(([^/]*)\)(?:\/[^/]*)?$/.exec(path)?.[1];

/** A key as a literal of its type, not percent-encoded: numbers and the other bare types as they are, anything else quoted. */
export const formatKeyLiteral = (value: string, type: string): string => formatLiteral(value, type);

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
