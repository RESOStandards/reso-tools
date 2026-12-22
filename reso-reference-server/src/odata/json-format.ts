/**
 * JSON on the wire: exact 64-bit integers and the `IEEE754Compatible` format parameter.
 *
 * OData JSON Format 4.01, Section 3.2: "The IEEE754Compatible=true format parameter indicates that the service MUST
 * serialize Edm.Int64 and Edm.Decimal numbers (including the count, if requested) as strings." and "If not specified,
 * or specified as IEEE754Compatible=false, all numbers MUST be serialized as JSON numbers." Payloads that format
 * those values as strings "MUST specify this format parameter in the media type sent in the Content-Type header."
 *
 * Without the parameter an integer above 2^53 is still written as a JSON number, with every digit: the server
 * carries it as a bigint (edm-types.ts) and writes it with `JSON.rawJSON`.
 */

import type { Request, Response } from 'express';
import type { NavigationPropertyBinding, ResourceContext } from '../db/data-access.js';
import { isIeee754StringField, isIntegerText, narrowInteger, parseIntegerText, servedEdmType } from '../metadata/edm-types.js';
import type { ResoField } from '../metadata/types.js';

/** The media type of a response whose Edm.Int64 and Edm.Decimal values are strings. */
export const IEEE754_CONTENT_TYPE = 'application/json;IEEE754Compatible=true;charset=utf-8';

const COUNT_ANNOTATION = '@odata.count';

/** How a response body is to be written. */
export interface JsonFormat {
  readonly ieee754Compatible: boolean;
}

/** Whether a media type, or a list of them, carries `IEEE754Compatible=true`. Names and values are case-insensitive. */
const asksForIeee754 = (mediaTypes: string | undefined): boolean =>
  mediaTypes !== undefined && /;\s*IEEE754Compatible\s*=\s*"?true"?\s*(?:[;,]|$)/i.test(mediaTypes);

const single = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The format a request asks for: `$format` when given, which overrides the Accept header, otherwise Accept. */
export const responseFormat = (req: Pick<Request, 'query' | 'headers'>): JsonFormat => {
  const format = single(req.query?.$format);
  return { ieee754Compatible: asksForIeee754(format ?? single(req.headers?.accept)) };
};

/** Whether a request body is declared to carry Edm.Int64 and Edm.Decimal values as strings. */
export const requestIsIeee754 = (req: Pick<Request, 'headers'>): boolean => asksForIeee754(single(req.headers?.['content-type']));

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

const hasRawJson = (json: JSON): json is JSON & { readonly rawJSON: (text: string) => unknown } =>
  'rawJSON' in json && typeof json.rawJSON === 'function';

/** A bigint as a JSON number with every digit. `JSON.rawJSON` is in every supported runtime (Node 22 and later). */
const exactNumber = (value: bigint): unknown => {
  if (!hasRawJson(JSON)) throw new Error('JSON.rawJSON is not available: this server needs Node 22 or later.');
  return JSON.rawJSON(value.toString());
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * A response body ready for `JSON.stringify`: every bigint in it becomes an exact JSON number. Everything else is
 * left as it is, a body without a bigint is returned as the same object.
 */
export const exactJson = (value: unknown): unknown => {
  if (typeof value === 'bigint') return exactNumber(value);
  if (Array.isArray(value)) {
    const items = value.map(exactJson);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([name, item]) => [name, exactJson(item)] as const);
  return entries.some(([name, item]) => item !== value[name]) ? Object.fromEntries(entries) : value;
};

const numberToString = (value: unknown): unknown =>
  typeof value === 'number' || typeof value === 'bigint' ? value.toString() : Array.isArray(value) ? value.map(numberToString) : value;

/** What is needed to find the Edm.Int64 and Edm.Decimal values of a record, expanded records included. */
export type RecordShape = Pick<ResourceContext, 'fields' | 'navigationBindings' | 'resolveChildContext'>;

/** The shape of the records a navigation property leads to. */
export const shapeOfBinding = (binding: NavigationPropertyBinding, parent: RecordShape): RecordShape =>
  parent.resolveChildContext?.(binding.targetResource) ?? { fields: binding.targetFields, navigationBindings: [] };

/** A record with its Edm.Int64 and Edm.Decimal values as strings, through every expanded navigation property. */
export const ieee754Record = (record: Readonly<Record<string, unknown>>, shape: RecordShape): Record<string, unknown> => {
  const fields = new Map(shape.fields.map(field => [field.fieldName, field]));
  const bindings = new Map(shape.navigationBindings.map(binding => [binding.name, binding]));
  return Object.fromEntries(
    Object.entries(record).map(([name, value]) => {
      if (name.endsWith(COUNT_ANNOTATION)) return [name, numberToString(value)];
      const binding = bindings.get(name);
      if (binding !== undefined) {
        const child = shapeOfBinding(binding, shape);
        if (Array.isArray(value)) return [name, value.map(item => (isPlainObject(item) ? ieee754Record(item, child) : item))];
        return [name, isPlainObject(value) ? ieee754Record(value, child) : value];
      }
      const field = fields.get(name);
      return [name, field !== undefined && isIeee754StringField(field) ? numberToString(value) : value];
    })
  );
};

/** A collection response body in the requested format: the records under `value` and the count. */
export const formatCollection = (
  body: Readonly<Record<string, unknown>>,
  shape: RecordShape,
  format: JsonFormat
): Record<string, unknown> =>
  !format.ieee754Compatible
    ? { ...body }
    : {
        ...body,
        ...(COUNT_ANNOTATION in body ? { [COUNT_ANNOTATION]: numberToString(body[COUNT_ANNOTATION]) } : {}),
        ...(Array.isArray(body.value)
          ? { value: body.value.map((item: unknown) => (isPlainObject(item) ? ieee754Record(item, shape) : item)) }
          : {})
      };

/** A single-record response body in the requested format. */
export const formatRecord = (record: Readonly<Record<string, unknown>>, shape: RecordShape, format: JsonFormat): Record<string, unknown> =>
  format.ieee754Compatible ? ieee754Record(record, shape) : { ...record };

/**
 * Send a JSON body. With `IEEE754Compatible=true` the Content-Type says so, as the specification requires of a
 * payload that carries Edm.Int64 and Edm.Decimal values as strings; otherwise the response is what it always was.
 */
export const sendJson = (res: Response, status: number, body: unknown, format: JsonFormat = { ieee754Compatible: false }): void => {
  if (!format.ieee754Compatible) {
    res.status(status).json(exactJson(body));
    return;
  }
  res
    .status(status)
    .set('Content-Type', IEEE754_CONTENT_TYPE)
    .send(Buffer.from(JSON.stringify(exactJson(body)), 'utf8'));
};

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * A `JSON.parse` reviver that keeps integers above 2^53 exact: the number's source text is read again as a bigint.
 * Every other value is left as parsed. Given to `express.json`.
 */
export const exactIntegerReviver = (_key: string, value: unknown, context?: { readonly source?: string }): unknown =>
  typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined && isIntegerText(context.source)
    ? narrowInteger(parseIntegerText(context.source))
    : value;

/** A string that an `IEEE754Compatible=true` body may carry for a numeric field, as the number it stands for. */
const numberFromString = (value: unknown, field: ResoField): unknown => {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (servedEdmType(field) === 'Edm.Int64') return isIntegerText(text) ? narrowInteger(parseIntegerText(text)) : value;
  const parsed = text.length > 0 ? Number(text) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : value;
};

/** A request body as the server stores it and as the validator reads it. */
export interface RequestRecord {
  /** The body with exact numbers: what is stored. */
  readonly record: Record<string, unknown>;
  /** The same with each bigint as the nearest number, for the validator, which knows numbers only. */
  readonly forValidation: Record<string, unknown>;
}

/**
 * Read a request body. When its Content-Type carries `IEEE754Compatible=true`, a string in an Edm.Int64 or
 * Edm.Decimal field is read as the number it stands for. Without the parameter a string stays a string, and the
 * validator refuses it for a numeric field as it always has.
 */
export const readRequestRecord = (
  body: Readonly<Record<string, unknown>>,
  fields: ReadonlyArray<ResoField>,
  ieee754Compatible: boolean
): RequestRecord => {
  const byName = new Map(fields.map(field => [field.fieldName, field]));
  const record = Object.fromEntries(
    Object.entries(body).map(([name, value]) => {
      const field = byName.get(name);
      if (!ieee754Compatible || field === undefined || !isIeee754StringField(field)) return [name, value];
      return [name, Array.isArray(value) ? value.map(item => numberFromString(item, field)) : numberFromString(value, field)];
    })
  );
  const forValidation = Object.fromEntries(
    Object.entries(record).map(([name, value]) => [name, typeof value === 'bigint' ? Number(value) : value])
  );
  return { record, forValidation };
};
