import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildModel } from '../src/model/build-model.js';
import { type Violation, createValidator } from '../src/validate/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const engine = buildModel(readFileSync(join(here, 'fixtures/small-metadata.xml'), 'utf8'));

const lookupValues = new Map([
  ['City', new Set(['Springfield', 'Shelbyville'])],
  ['Cooling', new Set(['Central Air'])]
]);
const transport = createValidator(engine, { acquisition: 'transport', stringLookupValues: lookupValues });
const rcf = createValidator(engine, { acquisition: 'rcf', stringLookupValues: lookupValues });
const unchecked = createValidator(engine, { acquisition: 'transport' });

const fieldsOf = (violations: ReadonlyArray<Violation>): ReadonlyArray<string> =>
  violations.map(violation => `${violation.field}:${violation.rule}:${violation.severity}`);

describe('transport validation', () => {
  it('passes a record that holds to its metadata, annotations and nulls included', () => {
    const record = {
      ListingKey: 'A1',
      '@odata.etag': 'W/"1"',
      ListPrice: 350000.5,
      BedroomsTotal: 3,
      StandardStatus: 'Active',
      Appliances: ['Dishwasher'],
      Cooling: ['Central Air'],
      City: 'Springfield',
      PublicRemarks: null,
      Features: 'Pool,Spa',
      Location: { Latitude: 1.5, Longitude: -2 },
      ModificationTimestamp: '2026-12-29T00:00:00Z'
    };
    expect(transport.validate('Property', record)).toEqual([]);
  });

  it('names a wrong type, an integer out of range and a bad timestamp', () => {
    const violations = transport.validate('Property', {
      ListingKey: 'A1',
      ListPrice: '1',
      BedroomsTotal: 2 ** 31,
      ModificationTimestamp: 'yesterday'
    });
    expect(fieldsOf(violations)).toEqual(['ListPrice:type:error', 'BedroomsTotal:range:error', 'ModificationTimestamp:format:error']);
  });

  it('holds an enumeration to its members, a flags value member by member, and a collection item by item', () => {
    const violations = transport.validate('Property', {
      ListingKey: 'A1',
      StandardStatus: 'Sold',
      Features: 'Pool,Sauna',
      Appliances: ['Dishwasher', 'Oven']
    });
    expect(violations.map(violation => [violation.field, violation.value])).toEqual([
      ['StandardStatus', 'Sold'],
      ['Appliances', 'Oven'],
      ['Features', 'Sauna']
    ]);
    expect(violations.every(violation => violation.message === 'MUST be advertised in the metadata')).toBe(true);
  });

  it('holds a string lookup to the values the Lookup Resource lists, and one it lists none for accepts none', () => {
    const violations = transport.validate('Property', { ListingKey: 'A1', City: 'Capital City', Cooling: ['Central Air', 'Swamp'] });
    expect(violations.map(violation => [violation.field, violation.rule, violation.value])).toEqual([
      ['Cooling', 'enumeration', 'Swamp'],
      ['City', 'enumeration', 'Capital City']
    ]);
    const withoutCity = createValidator(engine, {
      acquisition: 'transport',
      stringLookupValues: new Map([['Cooling', new Set(['Central Air'])]])
    });
    expect(fieldsOf(withoutCity.validate('Property', { ListingKey: 'A1', City: 'Springfield' }))).toEqual(['City:enumeration:error']);
  });

  it('cannot check a string lookup when the Lookup Resource values are not given', () => {
    expect(unchecked.validate('Property', { ListingKey: 'A1', City: 'Anywhere' })).toEqual([]);
  });

  it('accepts the members of a field the settings ignore', () => {
    const ignoring = createValidator(engine, {
      acquisition: 'transport',
      stringLookupValues: lookupValues,
      ignoreEnumerations: (model, field) => model === 'Property' && field === 'City'
    });
    expect(ignoring.validate('Property', { ListingKey: 'A1', City: 'Anywhere' })).toEqual([]);
  });

  it('holds a string to its advertised length as a MUST', () => {
    expect(fieldsOf(transport.validate('Property', { ListingKey: 'A1', PublicRemarks: 'x'.repeat(4001) }))).toEqual([
      'PublicRemarks:length:error'
    ]);
  });

  it('names a field the metadata does not declare', () => {
    const violations = transport.validate('Property', { ListingKey: 'A1', VendorField: 1 });
    expect(violations).toEqual([
      { field: 'VendorField', severity: 'error', rule: 'undeclared', message: 'Fields MUST be advertised in the metadata' }
    ]);
  });

  it('validates a complex value against its type', () => {
    expect(fieldsOf(transport.validate('Property', { ListingKey: 'A1', Location: { Latitude: 'north' } }))).toEqual([
      'Location:type:error'
    ]);
  });

  it('refuses null in a field that is not nullable', () => {
    expect(fieldsOf(transport.validate('Property', { ListingKey: null }))).toEqual(['ListingKey:type:error']);
  });
});

describe('RCF validation', () => {
  it('takes enumeration values as they are and makes length a SHOULD', () => {
    const violations = rcf.validate('Property', {
      ListingKey: 'A1',
      StandardStatus: 'Sold',
      City: 'Capital City',
      PublicRemarks: 'x'.repeat(4001)
    });
    expect(fieldsOf(violations)).toEqual(['PublicRemarks:length:warning']);
  });

  it('still holds types as a MUST', () => {
    expect(fieldsOf(rcf.validate('Property', { ListingKey: 'A1', BedroomsTotal: 'three' }))).toEqual(['BedroomsTotal:type:error']);
  });
});
