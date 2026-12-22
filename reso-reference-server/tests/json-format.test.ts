/**
 * JSON on the wire (odata/json-format.ts): integers above 2^53 written and read exactly, and the `IEEE754Compatible`
 * format parameter of OData JSON Format 4.01, Section 3.2.
 */

import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import type { NavigationPropertyBinding } from '../src/db/data-access.js';
import type { ResoField } from '../src/metadata/types.js';
import {
  exactIntegerReviver,
  exactJson,
  formatCollection,
  formatRecord,
  ieee754Record,
  readRequestRecord,
  requestIsIeee754,
  responseFormat
} from '../src/odata/json-format.js';

const field = (fieldName: string, type: string, more: Partial<ResoField> = {}): ResoField => ({
  resourceName: 'Thing',
  fieldName,
  type,
  annotations: [],
  ...more
});

const childFields = [field('Count', 'Edm.Int64'), field('Label', 'Edm.String')];
const binding: NavigationPropertyBinding = {
  name: 'Children',
  targetResource: 'Child',
  targetKeyField: 'ChildKey',
  targetFields: childFields,
  foreignKey: { strategy: 'direct' },
  isCollection: true
};
const shape = {
  fields: [
    field('Sequence', 'Edm.Int64'),
    field('Price', 'Edm.Decimal', { scale: 2 }),
    field('Whole', 'Edm.Decimal', { scale: 0 }),
    field('Ratio', 'Edm.Double', { scale: 2 }),
    field('Small', 'Edm.Int32'),
    field('Name', 'Edm.String'),
    field('Totals', 'Edm.Int64', { isCollection: true })
  ],
  navigationBindings: [binding]
};

const request = (query: Record<string, unknown>, headers: Record<string, string>): Pick<Request, 'query' | 'headers'> =>
  ({ query, headers }) as Pick<Request, 'query' | 'headers'>;

describe('which format a request asks for', () => {
  it('is IEEE754Compatible only when the Accept header says true', () => {
    expect(responseFormat(request({}, {})).ieee754Compatible).toBe(false);
    expect(responseFormat(request({}, { accept: 'application/json' })).ieee754Compatible).toBe(false);
    expect(responseFormat(request({}, { accept: 'application/json;IEEE754Compatible=false' })).ieee754Compatible).toBe(false);
    expect(responseFormat(request({}, { accept: 'application/json;IEEE754Compatible=true' })).ieee754Compatible).toBe(true);
    expect(
      responseFormat(request({}, { accept: 'application/json;odata.metadata=minimal;IEEE754Compatible=true' })).ieee754Compatible
    ).toBe(true);
    expect(responseFormat(request({}, { accept: 'application/json; ieee754compatible=TRUE; charset=utf-8' })).ieee754Compatible).toBe(true);
    expect(responseFormat(request({}, { accept: 'application/json;IEEE754Compatible=true, */*;q=0.1' })).ieee754Compatible).toBe(true);
    expect(responseFormat(request({}, { accept: 'application/json;IEEE754Compatible=trueish' })).ieee754Compatible).toBe(false);
  });

  it('takes $format over the Accept header', () => {
    const on = 'application/json;IEEE754Compatible=true';
    expect(responseFormat(request({ $format: on }, {})).ieee754Compatible).toBe(true);
    expect(responseFormat(request({ $format: 'application/json' }, { accept: on })).ieee754Compatible).toBe(false);
    expect(responseFormat(request({ $format: on }, { accept: 'application/json' })).ieee754Compatible).toBe(true);
  });

  it('reads the same parameter from the Content-Type of a request body', () => {
    expect(requestIsIeee754(request({}, { 'content-type': 'application/json' }))).toBe(false);
    expect(requestIsIeee754(request({}, { 'content-type': 'application/json;IEEE754Compatible=true' }))).toBe(true);
    expect(requestIsIeee754(request({}, { 'content-type': 'application/json;IEEE754Compatible=true;charset=utf-8' }))).toBe(true);
  });
});

describe('without the parameter, every number is a JSON number', () => {
  it('writes a bigint with every digit', () => {
    const body = { Sequence: 16306586587758593n, value: [{ Count: 9223372036854775807n }, { Count: 2 }] };
    expect(JSON.stringify(exactJson(body))).toBe('{"Sequence":16306586587758593,"value":[{"Count":9223372036854775807},{"Count":2}]}');
  });

  it('returns a body with no bigint as the same object, dates and all', () => {
    const body = { when: new Date(0), list: [1, 'a', null], nested: { n: 1.5 } };
    expect(exactJson(body)).toBe(body);
  });

  it('leaves the records as they are', () => {
    const record = { Sequence: 16306586587758593n, Price: 12.5, Name: 'a' };
    expect(formatRecord(record, shape, { ieee754Compatible: false })).toEqual(record);
    const body = { '@odata.count': 3, value: [record] };
    expect(formatCollection(body, shape, { ieee754Compatible: false })).toEqual(body);
  });
});

describe('IEEE754Compatible=true', () => {
  it('writes Edm.Int64 and Edm.Decimal as strings and leaves every other type alone', () => {
    const record = {
      Sequence: 16306586587758593n,
      Price: 12.5,
      Whole: 7,
      Ratio: 0.25,
      Small: 3,
      Name: 'a',
      Totals: [1, 16306586587758593n]
    };
    expect(ieee754Record(record, shape)).toEqual({
      Sequence: '16306586587758593',
      Price: '12.5',
      // A Data Dictionary Decimal with scale 0 is served as Edm.Int64.
      Whole: '7',
      Ratio: 0.25,
      Small: 3,
      Name: 'a',
      Totals: ['1', '16306586587758593']
    });
  });

  it('leaves null as null', () => {
    expect(ieee754Record({ Sequence: null, Price: null }, shape)).toEqual({ Sequence: null, Price: null });
  });

  it('reaches expanded records and their count', () => {
    const record = { Sequence: 1, Children: [{ Count: 5, Label: 'x' }], 'Children@odata.count': 1 };
    expect(ieee754Record(record, shape)).toEqual({ Sequence: '1', Children: [{ Count: '5', Label: 'x' }], 'Children@odata.count': '1' });
  });

  it('writes the count of a collection as a string', () => {
    const body = { '@odata.context': 'c', '@odata.count': 3683, value: [{ Sequence: 2 }] };
    expect(formatCollection(body, shape, { ieee754Compatible: true })).toEqual({
      '@odata.context': 'c',
      '@odata.count': '3683',
      value: [{ Sequence: '2' }]
    });
  });
});

describe('request bodies', () => {
  const parse = (text: string): unknown => JSON.parse(text, exactIntegerReviver);

  it('keeps an integer above 2^53 exact when the body is parsed', () => {
    expect(parse('{"Sequence":16306586587758593,"Small":3,"Price":12.5,"Big":1e400,"Name":"16306586587758593"}')).toEqual({
      Sequence: 16306586587758593n,
      Small: 3,
      Price: 12.5,
      Big: Number.POSITIVE_INFINITY,
      Name: '16306586587758593'
    });
    expect(parse('[9007199254740991,9007199254740992,-9007199254740993]')).toEqual([
      9007199254740991,
      9007199254740992n,
      -9007199254740993n
    ]);
  });

  it('reads strings as numbers in Edm.Int64 and Edm.Decimal fields when the Content-Type carries the parameter', () => {
    const body = { Sequence: '16306586587758593', Price: '12.50', Whole: '7', Small: '3', Name: '42', Ratio: '0.25' };
    expect(readRequestRecord(body, shape.fields, true).record).toEqual({
      Sequence: 16306586587758593n,
      Price: 12.5,
      Whole: 7,
      // Not one of the two types: left for the validator to refuse.
      Small: '3',
      Name: '42',
      Ratio: '0.25'
    });
  });

  it('leaves what is not a number for the validator to refuse', () => {
    expect(readRequestRecord({ Sequence: 'abc', Price: '' }, shape.fields, true).record).toEqual({ Sequence: 'abc', Price: '' });
  });

  it('leaves strings alone without the parameter', () => {
    const body = { Sequence: '16306586587758593', Price: '12.50' };
    expect(readRequestRecord(body, shape.fields, false).record).toEqual(body);
  });

  it('gives the validator a number for each bigint and stores the bigint', () => {
    const read = readRequestRecord({ Sequence: 16306586587758593n, Small: 3 }, shape.fields, false);
    expect(read.record.Sequence).toBe(16306586587758593n);
    expect(read.forValidation.Sequence).toBe(16306586587758592);
    expect(read.forValidation.Small).toBe(3);
  });
});
