/**
 * Keys read and written by the key property's Edm type (metadata/keys.ts): "Numeric keys should never use quotes",
 * a string key is a string literal with any single quote doubled, and the type comes from the metadata.
 */

import { describe, expect, it } from 'vitest';
import { servedEdmType } from '../src/metadata/edm-types.js';
import {
  type KeyResult,
  formatKeyLiteral,
  keyPredicateOf,
  keyQueryValue,
  keyTypeOf,
  keyedPath,
  parseKeyPredicate
} from '../src/metadata/keys.js';
import { generateOpenApiSpec } from '../src/metadata/openapi-generator.js';
import type { ResoField } from '../src/metadata/types.js';
import { TYPED_KEY_METADATA } from './helpers/typed-key-server.js';

const field = (fieldName: string, type: string, scale?: number): ResoField => ({
  resourceName: 'Thing',
  fieldName,
  type,
  annotations: [],
  ...(scale !== undefined ? { scale } : {})
});

const keyed = (type: string, scale?: number) => ({ resource: 'Thing', keyField: 'ThingKey', fields: [field('ThingKey', type, scale)] });

const read = (type: string, predicate: string, scale?: number): KeyResult => parseKeyPredicate(predicate, keyed(type, scale));
const ok = (value: string): KeyResult => ({ ok: true, value });
const refused = (result: KeyResult): boolean => !result.ok;

describe('the key type comes from the metadata', () => {
  it('is the served type of the key property', () => {
    expect(keyTypeOf(keyed('Edm.Int64'))).toBe('Edm.Int64');
    expect(keyTypeOf(keyed('Edm.String'))).toBe('Edm.String');
  });

  it('follows the EDMX generator: a Decimal or Double with scale 0 is served as Edm.Int64', () => {
    expect(servedEdmType(field('N', 'Edm.Decimal', 0))).toBe('Edm.Int64');
    expect(servedEdmType(field('N', 'Edm.Decimal'))).toBe('Edm.Int64');
    expect(servedEdmType(field('N', 'Edm.Double', 0))).toBe('Edm.Int64');
    expect(servedEdmType(field('N', 'Edm.Decimal', 2))).toBe('Edm.Decimal');
    expect(servedEdmType(field('N', 'Edm.Double', 2))).toBe('Edm.Double');
    expect(keyTypeOf(keyed('Edm.Decimal', 0))).toBe('Edm.Int64');
  });

  it('is a string when the metadata does not describe the key property', () => {
    expect(keyTypeOf({ keyField: 'ThingKey', fields: [] })).toBe('Edm.String');
  });
});

describe('numeric keys are never quoted', () => {
  const integers = ['Edm.Byte', 'Edm.SByte', 'Edm.Int16', 'Edm.Int32', 'Edm.Int64'];
  const fractional: ReadonlyArray<readonly [string, number]> = [
    ['Edm.Decimal', 2],
    ['Edm.Double', 2],
    ['Edm.Single', 2]
  ];

  it.each(integers)('%s: a bare number is accepted', type => {
    expect(read(type, '123')).toEqual(ok('123'));
  });

  it.each(integers)('%s: a quoted number is refused', type => {
    const result = read(type, "'123'");
    expect(refused(result)).toBe(true);
    expect(result.ok ? '' : result.reason).toContain('without quotes');
    expect(result.ok ? '' : result.reason).toContain(type);
  });

  it.each(fractional)('%s: a bare number is accepted and a quoted one refused', (type, scale) => {
    expect(read(type, '12.5', scale)).toEqual(ok('12.5'));
    expect(read(type, '-3', scale)).toEqual(ok('-3'));
    expect(read(type, '1e3', scale)).toEqual(ok('1e3'));
    expect(refused(read(type, "'12.5'", scale))).toBe(true);
    expect(refused(read(type, '12.', scale))).toBe(true);
    expect(refused(read(type, 'abc', scale))).toBe(true);
  });

  it('keeps every digit of an Edm.Int64 above 2^53', () => {
    expect(read('Edm.Int64', '16306586587758593')).toEqual(ok('16306586587758593'));
    expect(read('Edm.Int64', '9223372036854775807')).toEqual(ok('9223372036854775807'));
    expect(read('Edm.Int64', '-9223372036854775808')).toEqual(ok('-9223372036854775808'));
  });

  it('writes the value in canonical form: no plus sign and no leading zeros', () => {
    expect(read('Edm.Int64', '+0042')).toEqual(ok('42'));
    expect(read('Edm.Int32', '-007')).toEqual(ok('-7'));
  });

  it('refuses a value outside the range of the type', () => {
    expect(refused(read('Edm.Int64', '9223372036854775808'))).toBe(true);
    expect(refused(read('Edm.Int32', '2147483648'))).toBe(true);
    expect(read('Edm.Int32', '2147483647')).toEqual(ok('2147483647'));
    expect(refused(read('Edm.Int16', '32768'))).toBe(true);
    expect(refused(read('Edm.Byte', '256'))).toBe(true);
    expect(refused(read('Edm.Byte', '-1'))).toBe(true);
    expect(refused(read('Edm.SByte', '128'))).toBe(true);
    expect(read('Edm.SByte', '-128')).toEqual(ok('-128'));
  });

  it('refuses what is not an integer for an integer type', () => {
    for (const text of ['abc', '1.5', '1e3', '12abc', '0x10', ' 12', '--1', "''"]) {
      expect(refused(read('Edm.Int64', encodeURIComponent(text)))).toBe(true);
    }
  });
});

describe('string keys are quoted', () => {
  it('accepts a quoted value', () => {
    expect(read('Edm.String', "'abc'")).toEqual(ok('abc'));
    expect(read('Edm.String', "'123'")).toEqual(ok('123'));
    expect(read('Edm.String', "''")).toEqual(ok(''));
  });

  it('refuses a bare value, a number included', () => {
    for (const text of ['abc', '123', '12.5', "abc'", "'abc"]) {
      const result = read('Edm.String', text);
      expect(refused(result)).toBe(true);
      expect(result.ok ? '' : result.reason).toContain('single quotes');
    }
  });

  it("reads a doubled single quote as one: 'O''Brien' is O'Brien", () => {
    expect(read('Edm.String', "'O''Brien'")).toEqual(ok("O'Brien"));
    expect(read('Edm.String', "''''")).toEqual(ok("'"));
    expect(read('Edm.String', "'a''''b'")).toEqual(ok("a''b"));
  });

  it('refuses a single quote that is not doubled', () => {
    expect(refused(read('Edm.String', "'O'Brien'"))).toBe(true);
    expect(refused(read('Edm.String', "'''"))).toBe(true);
  });

  it('decodes percent-encoding before it reads the literal', () => {
    expect(read('Edm.String', '%27a%20b%27')).toEqual(ok('a b'));
    expect(read('Edm.String', "'a%2Fb'")).toEqual(ok('a/b'));
    expect(read('Edm.String', "'O%27%27Brien'")).toEqual(ok("O'Brien"));
    expect(refused(read('Edm.String', "'%ZZ'"))).toBe(true);
  });
});

describe('the other primitive types follow the OData ABNF', () => {
  it('Edm.Guid, Edm.Boolean, Edm.Date and Edm.DateTimeOffset are bare', () => {
    expect(read('Edm.Guid', '01234567-89ab-cdef-0123-456789abcdef')).toEqual(ok('01234567-89ab-cdef-0123-456789abcdef'));
    expect(refused(read('Edm.Guid', "'01234567-89ab-cdef-0123-456789abcdef'"))).toBe(true);
    expect(refused(read('Edm.Guid', '0123'))).toBe(true);
    expect(read('Edm.Boolean', 'true')).toEqual(ok('true'));
    expect(refused(read('Edm.Boolean', "'true'"))).toBe(true);
    expect(read('Edm.Date', '2026-12-22')).toEqual(ok('2026-12-22'));
    expect(refused(read('Edm.Date', '2026-13-01'))).toBe(true);
    expect(read('Edm.DateTimeOffset', '2026-12-22T10:00:00Z')).toEqual(ok('2026-12-22T10:00:00Z'));
    expect(refused(read('Edm.DateTimeOffset', "'2026-12-22T10:00:00Z'"))).toBe(true);
  });

  it('a type with no bare form, such as an enumeration, is quoted', () => {
    expect(read('org.reso.metadata.enums.Color', "'Red'")).toEqual(ok('Red'));
    expect(refused(read('org.reso.metadata.enums.Color', 'Red'))).toBe(true);
  });

  // The literal rules the client writes with: OData 4.01 lets an enumeration value carry its type name and a duration
  // its prefix, and a binary literal always carries its prefix.
  it('an enumeration value may carry its own type name, and no other', () => {
    expect(read('org.reso.metadata.enums.Color', "org.reso.metadata.enums.Color'Red'")).toEqual(ok('Red'));
    expect(refused(read('org.reso.metadata.enums.Color', "org.reso.metadata.enums.Shape'Red'"))).toBe(true);
  });

  it('a duration is quoted, with or without its prefix, never bare', () => {
    expect(read('Edm.Duration', "duration'P1D'")).toEqual(ok('P1D'));
    expect(read('Edm.Duration', "'P1D'")).toEqual(ok('P1D'));
    expect(refused(read('Edm.Duration', 'P1D'))).toBe(true);
  });

  it('a binary key carries its prefix', () => {
    expect(read('Edm.Binary', "binary'AQID'")).toEqual(ok('AQID'));
    expect(refused(read('Edm.Binary', "'AQID'"))).toBe(true);
  });

  it('a key property typed with a name from the object prototype is read as a quoted literal', () => {
    expect(read('toString', "'abc'")).toEqual(ok('abc'));
    expect(refused(read('toString', '123'))).toBe(true);
  });

  it('is written the way it is read', () => {
    expect(formatKeyLiteral('P1D', 'Edm.Duration')).toBe("duration'P1D'");
    expect(formatKeyLiteral('Red', 'org.reso.metadata.enums.Color')).toBe("org.reso.metadata.enums.Color'Red'");
    expect(formatKeyLiteral("O'Brien", 'Edm.String')).toBe("'O''Brien'");
  });
});

describe('the key predicate', () => {
  it('may name the key property', () => {
    expect(read('Edm.Int64', 'ThingKey=123')).toEqual(ok('123'));
    expect(read('Edm.String', "ThingKey='abc'")).toEqual(ok('abc'));
    expect(refused(read('Edm.Int64', "ThingKey='123'"))).toBe(true);
    expect(refused(read('Edm.Int64', 'OtherKey=123'))).toBe(true);
  });

  it('is refused when empty', () => {
    expect(refused(read('Edm.Int64', ''))).toBe(true);
    expect(refused(read('Edm.String', ''))).toBe(true);
  });

  it('is found in a record path and a navigation property path', () => {
    expect(keyPredicateOf('/EntityEvent(123)')).toBe('123');
    expect(keyPredicateOf("/Property('abc')")).toBe("'abc'");
    expect(keyPredicateOf("/Property('abc')/Media")).toBe("'abc'");
    expect(keyPredicateOf("/Property('a)b')/Media")).toBe("'a)b'");
    expect(keyPredicateOf('/Property')).toBeUndefined();
  });
});

describe('writing a key', () => {
  it('is bare for a numeric key and quoted, with single quotes doubled, for a string key', () => {
    expect(formatKeyLiteral('16306586587758593', 'Edm.Int64')).toBe('16306586587758593');
    expect(formatKeyLiteral('12.5', 'Edm.Decimal')).toBe('12.5');
    expect(formatKeyLiteral('abc', 'Edm.String')).toBe("'abc'");
    expect(formatKeyLiteral("O'Brien", 'Edm.String')).toBe("'O''Brien'");
    expect(formatKeyLiteral('123', 'Edm.String')).toBe("'123'");
    expect(keyedPath('EntityEvent', '16306586587758593', 'Edm.Int64')).toBe('EntityEvent(16306586587758593)');
    expect(keyedPath('Property', "O'Brien", 'Edm.String')).toBe("Property('O''Brien')");
  });

  it('round-trips through reading', () => {
    for (const [type, value] of [
      ['Edm.Int64', '16306586587758593'],
      ['Edm.String', "it's a 'key'"],
      ['Edm.String', '123'],
      ['Edm.Guid', '01234567-89ab-cdef-0123-456789abcdef']
    ] as const) {
      expect(read(type, encodeURIComponent(formatKeyLiteral(value, type)))).toEqual(ok(value));
    }
  });
});

describe('the value a database compares the key with', () => {
  it('is an exact integer for an integer key: a number while that is exact, a bigint beyond it', () => {
    expect(keyQueryValue('123', 'Edm.Int64')).toBe(123);
    expect(keyQueryValue('9007199254740991', 'Edm.Int64')).toBe(9007199254740991);
    expect(keyQueryValue('9007199254740992', 'Edm.Int64')).toBe(9007199254740992n);
    expect(keyQueryValue('16306586587758593', 'Edm.Int64')).toBe(16306586587758593n);
  });

  it('is the text for a string key, digits included', () => {
    expect(keyQueryValue('123', 'Edm.String')).toBe('123');
    expect(keyQueryValue('12.5', 'Edm.Decimal')).toBe(12.5);
    expect(keyQueryValue('true', 'Edm.Boolean')).toBe(true);
  });
});

describe('the OpenAPI document', () => {
  it('writes a numeric key bare and a string key quoted in its paths', () => {
    const spec = generateOpenApiSpec(TYPED_KEY_METADATA, ['Widget', 'Gadget', 'EntityEvent'], 'http://localhost:8080');
    const paths = spec.paths as Record<string, { readonly get?: { readonly parameters?: ReadonlyArray<Record<string, unknown>> } }>;
    expect(Object.keys(paths)).toEqual(
      expect.arrayContaining(['/Widget({WidgetKey})', "/Gadget('{GadgetKey}')", '/EntityEvent({EntityEventSequence})'])
    );
    expect(Object.keys(paths)).not.toContain("/EntityEvent('{EntityEventSequence}')");
    expect(paths['/EntityEvent({EntityEventSequence})'].get?.parameters?.[0]?.schema).toEqual({ type: 'integer', format: 'int64' });
    expect(paths["/Gadget('{GadgetKey}')"].get?.parameters?.[0]?.schema).toEqual({ type: 'string' });
  });
});
