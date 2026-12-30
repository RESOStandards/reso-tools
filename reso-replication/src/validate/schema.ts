/**
 * Schema validation: for each model, a MUST schema and a SHOULD schema, built from the metadata alone.
 *
 * A record is validated on its own, without its expanded navigation properties, which are records of their own and
 * validated against their own model. So every finding names one model, one field and the origin it was sampled from.
 *
 * Two builds:
 * - `transport`: a record read from a provider's Web API is held to what the provider's metadata declares. Types,
 *   ranges, formats, enumeration members, advertised fields and lengths are all MUST.
 * - `rcf`: a RESO Common Format payload is taken as it is. The Data Dictionary allows extension, so a field the
 *   metadata does not declare and a value outside an enumeration's members are accepted, and length and precision beyond
 *   the declared ones are SHOULD. A declared field is still held to its type.
 *
 * Kept from the earlier validator: annotations (any property with `@` in its name) are never findings; a field the
 * metadata does not declare is a MUST on the transport path; an `Edm.String` lookup's values MUST be values the Lookup Resource lists for
 * its LookupName, when the Lookup Resource's values are given (`stringLookupValues`), and a LookupName it lists no
 * values for accepts none; a field listed under `ignoreEnumerations` in the settings has its enumeration members
 * accepted without a finding.
 *
 * Changed from the earlier validator, each a decision to record:
 * - Integer types use their signed OData ranges (Int16 is -32768 to 32767), not 0 to 2^n - 1 with no minimum.
 * - A scale-0 decimal is bounded below as well as above.
 * - `Edm.TimeOfDay`, `Edm.Guid`, `Edm.Byte` and `Edm.SByte` are typed; before, they fell through to `object`.
 * - A complex type's properties are validated; before, a complex field accepted anything.
 * - `Edm.DateTimeOffset` and `Edm.Date` values MUST be valid date-times and dates. The earlier generator meant to check
 *   them, but compared each field's Edm type with the JSON type it maps to, which never matched, so it never did.
 */

import { integerRange } from '@reso-standards/odata-expression-parser';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { JsonRecord, JsonValue } from '../identity/record-identity.js';
import type { EngineModel, FieldDef, ModelDef } from '../model/types.js';

export type Acquisition = 'transport' | 'rcf';
export type Severity = 'error' | 'warning';

/** The kind of rule a finding broke. */
export type Rule = 'type' | 'range' | 'format' | 'enumeration' | 'length' | 'precision' | 'undeclared' | 'key' | 'shape' | 'context';

export interface SchemaOptions {
  readonly acquisition: Acquisition;
  /** Fields whose enumeration members are accepted without a finding (the settings carve-out). */
  readonly ignoreEnumerations?: (model: string, field: string) => boolean;
  /**
   * The Lookup Resource's values by LookupName. Given, every `Edm.String` lookup's values are checked against them, as
   * the earlier validator checked them against the run's merged metadata report; a LookupName missing from the map has
   * no values. Not given, the values cannot be checked and are not.
   */
  readonly stringLookupValues?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface Violation {
  readonly field: string;
  readonly severity: Severity;
  readonly rule: Rule;
  readonly message: string;
  /** The offending value, for a value finding. */
  readonly value?: JsonValue;
}

export interface ModelSchemas {
  readonly must: Record<string, unknown>;
  readonly should: Record<string, unknown>;
}

const INTEGER_JSON = 'integer';

const NO_VALUES: ReadonlySet<string> = new Set();

type JsonSchema = Record<string, unknown>;

const STRING_FORMATS: Readonly<Record<string, JsonSchema>> = {
  'Edm.DateTimeOffset': { type: 'string', format: 'date-time' },
  'Edm.Date': { type: 'string', format: 'date' },
  'Edm.TimeOfDay': { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,12})?)?$' },
  'Edm.Guid': { type: 'string', format: 'uuid' },
  'Edm.Duration': { type: 'string', pattern: '^-?P' },
  'Edm.Binary': { type: 'string' },
  'Edm.String': { type: 'string' }
};

const NUMBER_TYPES = new Set(['Edm.Double', 'Edm.Single', 'Edm.Decimal']);

/** The MUST and SHOULD rules for one element of a field (the field itself, or one item of a collection). */
const elementRules = (
  engine: EngineModel,
  model: ModelDef,
  field: FieldDef,
  options: SchemaOptions
): { readonly must: JsonSchema; readonly should: JsonSchema } => {
  const advisory = options.acquisition === 'rcf';
  const lengthRule: JsonSchema = field.maxLength !== undefined && field.type === 'Edm.String' ? { maxLength: field.maxLength } : {};
  const range = integerRange(field.type);
  if (field.enumeration?.kind === 'enumType') {
    const declared = engine.enumerations.get(field.enumeration.typeName);
    const accepted = advisory || options.ignoreEnumerations?.(model.name, field.name) === true || declared === undefined;
    return {
      must: accepted
        ? { type: 'string' }
        : { type: 'string', resoMembers: { members: declared.members.map(member => member.name), flags: declared.isFlags } },
      should: {}
    };
  }
  if (field.enumeration?.kind === 'lookupName') {
    const values =
      options.stringLookupValues === undefined ? undefined : (options.stringLookupValues.get(field.enumeration.lookupName) ?? NO_VALUES);
    const checked = !advisory && values !== undefined && options.ignoreEnumerations?.(model.name, field.name) !== true;
    return {
      must: {
        type: 'string',
        ...(advisory ? {} : lengthRule),
        ...(checked ? { resoMembers: { members: [...values], flags: false } } : {})
      },
      should: advisory ? lengthRule : {}
    };
  }
  if (range) return { must: { type: INTEGER_JSON, minimum: Number(range[0]), maximum: Number(range[1]) }, should: {} };
  if (field.type === 'Edm.Boolean') return { must: { type: 'boolean' }, should: {} };
  if (NUMBER_TYPES.has(field.type)) {
    if (field.type === 'Edm.Decimal' && field.scale === 0 && field.precision !== undefined) {
      const bound = 10 ** field.precision - 1;
      const precision = { minimum: -bound, maximum: bound };
      return advisory
        ? { must: { type: 'number' }, should: { multipleOf: 1, ...precision } }
        : { must: { type: INTEGER_JSON, ...precision }, should: {} };
    }
    return { must: { type: 'number' }, should: {} };
  }
  const stringType = STRING_FORMATS[field.type];
  if (stringType) return { must: { ...stringType, ...(advisory ? {} : lengthRule) }, should: advisory ? lengthRule : {} };
  if (field.typeKind === 'structured' && field.structuredModel)
    return { must: { type: 'object', $ref: `#/definitions/${field.structuredModel}` }, should: {} };
  // Geography and geometry values, streams and undeclared types: an object or anything; the metadata findings carry
  // an undeclared type.
  return { must: field.type.startsWith('Edm.Geo') ? { type: 'object' } : {}, should: {} };
};

const nullable = (schema: JsonSchema, field: FieldDef): JsonSchema => {
  if (!field.nullable || schema.type === undefined) return schema;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return { ...schema, type: [...types, 'null'] };
};

const fieldSchemas = (
  engine: EngineModel,
  model: ModelDef,
  field: FieldDef,
  options: SchemaOptions
): { readonly must: JsonSchema; readonly should: JsonSchema } => {
  const { must, should } = elementRules(engine, model, field, options);
  if (field.isCollection) {
    return {
      must: nullable({ type: 'array', items: must }, field),
      should: Object.keys(should).length > 0 ? { items: should } : {}
    };
  }
  return { must: nullable(must, field), should };
};

/** A model's properties. No `type`: a definition is referenced from a field that says whether null is allowed. */
const objectSchema = (
  properties: Readonly<Record<string, JsonSchema>>,
  navigations: ReadonlyArray<string>,
  closed: boolean
): JsonSchema => ({
  properties: { ...properties, ...Object.fromEntries(navigations.map(name => [name, true])) },
  patternProperties: { '@': true },
  ...(closed ? { additionalProperties: false } : {})
});

/** The MUST and SHOULD schemas for every model, with each model's definitions beside it for `$ref`. */
export const buildSchemas = (engine: EngineModel, options: SchemaOptions): ReadonlyMap<string, ModelSchemas> => {
  const perModel = [...engine.models.values()].map(model => {
    const fields = model.fieldOrder.map(name => model.fields.get(name)).filter((field): field is FieldDef => field !== undefined);
    const rules = fields.map(field => [field.name, fieldSchemas(engine, model, field, options)] as const);
    return {
      name: model.name,
      must: objectSchema(
        Object.fromEntries(rules.map(([name, rule]) => [name, rule.must])),
        model.navigationOrder,
        options.acquisition !== 'rcf'
      ),
      should: objectSchema(
        Object.fromEntries(rules.filter(([, rule]) => Object.keys(rule.should).length > 0).map(([name, rule]) => [name, rule.should])),
        model.navigationOrder,
        false
      )
    };
  });
  const definitions = Object.fromEntries(perModel.map(model => [model.name, model.must]));
  return new Map(
    perModel.map(model => [
      model.name,
      {
        must: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', ...model.must, definitions },
        should: { type: 'object', ...model.should }
      }
    ])
  );
};

/** The type of a value as the earlier validator named it, so messages read the same. */
export const typeName = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'decimal';
  return typeof value;
};

const valueAt = (record: JsonRecord, path: string): JsonValue | undefined =>
  path
    .split('/')
    .slice(1)
    .reduce<JsonValue | undefined>((value, segment) => {
      if (Array.isArray(value)) return value[Number(segment)];
      if (value !== null && typeof value === 'object') return (value as JsonRecord)[segment];
      return undefined;
    }, record);

/** The field a finding belongs to: the first segment of the path, or the property that was not declared. */
const fieldOf = (error: ErrorObject): string => {
  const first = error.instancePath.split('/')[1];
  if (first !== undefined && first !== '') return decodeURIComponent(first.replace(/~1/g, '/').replace(/~0/g, '~'));
  return typeof error.params.additionalProperty === 'string' ? error.params.additionalProperty : '';
};

const describe = (error: ErrorObject, severity: Severity, record: JsonRecord): Violation | undefined => {
  const field = fieldOf(error);
  const value = valueAt(record, error.instancePath);
  switch (error.keyword) {
    case 'additionalProperties': {
      const property = String(error.params.additionalProperty ?? '');
      const nested = error.instancePath !== '';
      return {
        field: nested ? field : property,
        severity,
        rule: 'undeclared',
        message: nested ? `MUST not carry ${property}, which its type does not declare` : 'Fields MUST be advertised in the metadata'
      };
    }
    case 'type': {
      const expected = Array.isArray(error.params.type) ? error.params.type.join(' or ') : String(error.params.type);
      return { field, severity, rule: 'type', message: `MUST be ${expected} but found ${typeName(value)}`, value: value ?? null };
    }
    case 'multipleOf':
      return { field, severity, rule: 'precision', message: 'SHOULD have no decimal places (declared scale 0)', value: value ?? null };
    case 'minimum':
    case 'maximum': {
      const isPrecision = severity === 'warning';
      return {
        field,
        severity,
        rule: isPrecision ? 'precision' : 'range',
        message: isPrecision
          ? `SHOULD not exceed the declared precision (${error.keyword} ${error.params.limit})`
          : `MUST be within the type's range (${error.keyword} ${error.params.limit})`,
        value: value ?? null
      };
    }
    case 'maxLength':
      return {
        field,
        severity,
        rule: 'length',
        message:
          severity === 'error'
            ? `MUST have a maximum advertised length of ${error.params.limit} characters`
            : `SHOULD have a maximum suggested length of ${error.params.limit} characters`
      };
    case 'format':
    case 'pattern':
      return {
        field,
        severity,
        rule: 'format',
        message: `MUST be a valid ${error.keyword === 'format' ? error.params.format : 'value of its type'}`,
        value: value ?? null
      };
    case 'resoMembers':
      return {
        field,
        severity,
        rule: 'enumeration',
        message: 'MUST be advertised in the metadata',
        value: (error.params.member as JsonValue) ?? value ?? null
      };
    default:
      return { field, severity, rule: 'shape', message: error.message ?? error.keyword, value: value ?? null };
  }
};

export interface RecordValidator {
  /** Every violation in one record of a model, without its expanded navigation properties. */
  readonly validate: (model: string, record: JsonRecord) => ReadonlyArray<Violation>;
  readonly schemas: ReadonlyMap<string, ModelSchemas>;
}

// ajv-formats is CommonJS; under Node's ESM loader its default export arrives as the module object.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv) => Ajv;

interface MembersRule {
  readonly members: ReadonlyArray<string>;
  readonly flags: boolean;
}

/** The custom keyword for enumeration members: names each value outside them. A flags value lists members by comma. */
// ajv reads the errors from a mutable array on the function itself.
const checkMembers: ((schema: MembersRule, data: string) => boolean) & { errors?: Partial<ErrorObject>[] } = Object.assign(
  (schema: MembersRule, data: string): boolean => {
    const allowed = new Set(schema.members);
    const values = schema.flags ? data.split(',').map(part => part.trim()) : [data];
    const outside = values.filter(value => !allowed.has(value));
    checkMembers.errors = outside.map(member => ({
      keyword: 'resoMembers',
      params: { member },
      message: 'MUST be advertised in the metadata'
    }));
    return outside.length === 0;
  },
  { errors: undefined }
);

/** Compiles every model's schemas once. */
export const createValidator = (engine: EngineModel, options: SchemaOptions): RecordValidator => {
  const schemas = buildSchemas(engine, options);
  // strictTypes off: a SHOULD rule such as maxLength stands without a type, so it applies to strings and passes null.
  const ajv = new Ajv({ allErrors: true, strict: true, strictTypes: false, allowUnionTypes: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: 'resoMembers', type: 'string', schemaType: 'object', errors: true, validate: checkMembers });
  const compiled = new Map<string, { readonly must: ValidateFunction; readonly should: ValidateFunction }>(
    [...schemas.entries()].map(([name, pair]) => [name, { must: ajv.compile(pair.must), should: ajv.compile(pair.should) }])
  );
  return {
    schemas,
    validate: (model, record) => {
      const pair = compiled.get(model);
      if (!pair) return [{ field: '', severity: 'error', rule: 'shape', message: `The metadata does not declare ${model}` }];
      const run = (check: ValidateFunction, severity: Severity): ReadonlyArray<Violation> =>
        check(record)
          ? []
          : (check.errors ?? [])
              .map(error => describe(error, severity, record))
              .filter((violation): violation is Violation => violation !== undefined);
      return [...run(pair.must, 'error'), ...run(pair.should, 'warning')];
    }
  };
};
