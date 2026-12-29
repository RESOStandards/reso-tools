import { describe, expect, it } from 'vitest';
import { parseJsonExact } from '../src/response/exact-json.js';
import { buildUri } from '../src/uri/builder.js';
import {
  NUMERIC_KEY_TYPES,
  formatKeyLiteral,
  formatKeyPredicate,
  isNumericKeyType,
  isValidKeyLiteral,
  keyListText,
  keyLiteralText,
  parseKeyFromUrl
} from '../src/uri/key.js';

// A key is written from the Edm type its property has in the server's metadata. A numeric key is
// never quoted. A string key is in single quotes, with any single quote inside it doubled.

describe('formatKeyLiteral: numeric types are written without quotes', () => {
  it.each(['Edm.Byte', 'Edm.SByte', 'Edm.Int16', 'Edm.Int32', 'Edm.Int64', 'Edm.Decimal', 'Edm.Double', 'Edm.Single'])(
    '%s is bare',
    edmType => {
      expect(formatKeyLiteral('123', edmType)).toBe('123');
      expect(formatKeyLiteral(123, edmType)).toBe('123');
      expect(isNumericKeyType(edmType)).toBe(true);
      expect(NUMERIC_KEY_TYPES).toContain(edmType);
    }
  );

  it('writes every digit of an Edm.Int64 above 2^53', () => {
    expect(formatKeyLiteral(16306586587758593n, 'Edm.Int64')).toBe('16306586587758593');
    expect(formatKeyLiteral('16306586587758593', 'Edm.Int64')).toBe('16306586587758593');
  });

  it('writes a negative integer and a decimal as they are', () => {
    expect(formatKeyLiteral(-7, 'Edm.Int32')).toBe('-7');
    expect(formatKeyLiteral('12.50', 'Edm.Decimal')).toBe('12.50');
  });

  it('writes a value that is not a number bare all the same, because the type decides the form', () => {
    expect(formatKeyLiteral('abc', 'Edm.Int64')).toBe('abc');
    expect(isValidKeyLiteral('abc', 'Edm.Int64')).toBe(false);
  });
});

describe('formatKeyLiteral: Edm.String is quoted, doubled and percent-encoded', () => {
  it('writes a string key in single quotes', () => {
    expect(formatKeyLiteral('ABC123', 'Edm.String')).toBe("'ABC123'");
  });

  it('writes a string key that looks like a number in single quotes', () => {
    expect(formatKeyLiteral('123', 'Edm.String')).toBe("'123'");
    expect(formatKeyLiteral(123, 'Edm.String')).toBe("'123'");
  });

  it('doubles a single quote inside the value', () => {
    expect(formatKeyLiteral("O'Brien", 'Edm.String')).toBe("'O''Brien'");
    expect(keyLiteralText("O'Brien", 'Edm.String')).toBe("'O''Brien'");
  });

  it('percent-encodes the value, after doubling', () => {
    expect(formatKeyLiteral("O'Brien Way/2#1", 'Edm.String')).toBe("'O''Brien%20Way%2F2%231'");
  });

  it('leaves the text form unencoded, for a filter that is encoded as a whole', () => {
    expect(keyLiteralText('a b/c', 'Edm.String')).toBe("'a b/c'");
  });
});

describe('formatKeyLiteral: the other types follow their OData 4.01 literal', () => {
  it('writes Edm.Guid bare', () => {
    expect(formatKeyLiteral('197afaca-cc4f-4521-a321-8fa6d5bae17e', 'Edm.Guid')).toBe('197afaca-cc4f-4521-a321-8fa6d5bae17e');
  });

  it('writes Edm.Date bare', () => {
    expect(formatKeyLiteral('2026-12-22', 'Edm.Date')).toBe('2026-12-22');
  });

  it('writes Edm.DateTimeOffset bare and percent-encoded', () => {
    expect(formatKeyLiteral('2026-12-22T10:15:00+01:00', 'Edm.DateTimeOffset')).toBe('2026-12-22T10%3A15%3A00%2B01%3A00');
    expect(keyLiteralText('2026-12-22T10:15:00Z', 'Edm.DateTimeOffset')).toBe('2026-12-22T10:15:00Z');
  });

  it('writes Edm.Boolean bare', () => {
    expect(formatKeyLiteral(true, 'Edm.Boolean')).toBe('true');
    expect(formatKeyLiteral('false', 'Edm.Boolean')).toBe('false');
  });

  // OData 4.0 requires the duration prefix and the enumeration's type name; 4.01 allows both, so both are written.
  it('writes Edm.Duration and an enumeration in single quotes, with the prefix both OData versions read', () => {
    expect(formatKeyLiteral('P1DT12H', 'Edm.Duration')).toBe("duration'P1DT12H'");
    expect(formatKeyLiteral('Active', 'org.reso.metadata.enums.StandardStatus')).toBe("org.reso.metadata.enums.StandardStatus'Active'");
  });

  it('writes Edm.Binary with its prefix', () => {
    expect(formatKeyLiteral('T0RhdGE', 'Edm.Binary')).toBe("binary'T0RhdGE'");
  });
});

describe('formatKeyLiteral: with no type, the key is written as an Edm.String', () => {
  it('quotes the value', () => {
    expect(formatKeyLiteral('ABC123')).toBe("'ABC123'");
    expect(formatKeyLiteral('123')).toBe("'123'");
  });

  // URL Conventions 2.2: People('O%27Neil') is invalid; a single quote in a string literal is doubled.
  it('percent-encodes the value and doubles a quote', () => {
    expect(formatKeyLiteral('key with spaces')).toBe("'key%20with%20spaces'");
    expect(formatKeyLiteral("O'Brien")).toBe("'O''Brien'");
  });
});

describe('key predicates and key lists', () => {
  it('writes a predicate from the type', () => {
    expect(formatKeyPredicate('42', 'Edm.Int64')).toBe('(42)');
    expect(formatKeyPredicate('A 1', 'Edm.String')).toBe("('A%201')");
  });

  it('writes a list for the in operator from the type', () => {
    expect(keyListText(['1', '2', '3'], 'Edm.Int32')).toBe('(1,2,3)');
    expect(keyListText(['a', "b'c"], 'Edm.String')).toBe("('a','b''c')");
  });
});

describe('isValidKeyLiteral', () => {
  it('knows an integer literal', () => {
    expect(isValidKeyLiteral('16306586587758593', 'Edm.Int64')).toBe(true);
    expect(isValidKeyLiteral('-5', 'Edm.Int16')).toBe(true);
    expect(isValidKeyLiteral('1.5', 'Edm.Int64')).toBe(false);
    expect(isValidKeyLiteral('', 'Edm.Int64')).toBe(false);
  });

  it('knows a decimal and a floating point literal', () => {
    expect(isValidKeyLiteral('1.5', 'Edm.Decimal')).toBe(true);
    expect(isValidKeyLiteral('1e10', 'Edm.Double')).toBe(true);
    expect(isValidKeyLiteral('INF', 'Edm.Double')).toBe(true);
    // OData 4.01 decimalValue includes nanInfinity.
    expect(isValidKeyLiteral('INF', 'Edm.Decimal')).toBe(true);
    expect(isValidKeyLiteral('1.5.5', 'Edm.Decimal')).toBe(false);
    expect(isValidKeyLiteral('one', 'Edm.Single')).toBe(false);
  });

  it('knows a guid, a date, a timestamp and a boolean', () => {
    expect(isValidKeyLiteral('197afaca-cc4f-4521-a321-8fa6d5bae17e', 'Edm.Guid')).toBe(true);
    expect(isValidKeyLiteral('not-a-guid', 'Edm.Guid')).toBe(false);
    expect(isValidKeyLiteral('2026-12-22', 'Edm.Date')).toBe(true);
    expect(isValidKeyLiteral('2026-12-22T10:15:00Z', 'Edm.DateTimeOffset')).toBe(true);
    expect(isValidKeyLiteral('yesterday', 'Edm.DateTimeOffset')).toBe(false);
    expect(isValidKeyLiteral('true', 'Edm.Boolean')).toBe(true);
    expect(isValidKeyLiteral('yes', 'Edm.Boolean')).toBe(false);
  });

  it('takes any text for a quoted type, and for no type', () => {
    expect(isValidKeyLiteral('anything at all', 'Edm.String')).toBe(true);
    expect(isValidKeyLiteral('anything at all')).toBe(true);
  });
});

describe('buildUri: the key follows its type', () => {
  const base = 'http://localhost:8080';

  it('writes a numeric key without quotes', () => {
    expect(buildUri(base, 'EntityEvent').key('16306586587758593', 'Edm.Int64').build()).toBe(
      'http://localhost:8080/EntityEvent(16306586587758593)'
    );
    expect(buildUri(base, 'EntityEvent').key(1, 'Edm.Int64').build()).toBe('http://localhost:8080/EntityEvent(1)');
  });

  it('writes a string key in quotes, doubled and encoded', () => {
    expect(buildUri(base, 'Property').key("O'Brien Way", 'Edm.String').build()).toBe("http://localhost:8080/Property('O''Brien%20Way')");
  });

  it('writes a key with no type in quotes, as before', () => {
    expect(buildUri(base, 'Property').key('ABC123').build()).toBe("http://localhost:8080/Property('ABC123')");
  });

  it('writes each part of a compound key from its own type', () => {
    const url = buildUri(base, 'Thing')
      .compoundKey({ Id: '7', Code: "a'b", Other: 'x y' }, { Id: 'Edm.Int32', Code: 'Edm.String' })
      .build();
    expect(url).toBe("http://localhost:8080/Thing(Id=7,Code='a''b',Other='x%20y')");
  });
});

describe('parseKeyFromUrl: a key a server wrote, quoted or bare', () => {
  it('reads a quoted key', () => {
    expect(parseKeyFromUrl("http://localhost/Property('ABC123')")).toBe('ABC123');
  });

  it('reads a bare key', () => {
    expect(parseKeyFromUrl('https://api.example.test/EntityEvent(16306586587758593)')).toBe('16306586587758593');
  });

  it('undoubles quotes and decodes', () => {
    expect(parseKeyFromUrl("http://localhost/Property('O''Brien%20Way')")).toBe("O'Brien Way");
  });

  it('reads the key of a path, without its query', () => {
    expect(parseKeyFromUrl('/Property(42)?$select=ListingKey')).toBe('42');
  });

  it('gives nothing for a collection URL, a compound key or a malformed escape', () => {
    expect(parseKeyFromUrl('http://localhost/Property')).toBeUndefined();
    expect(parseKeyFromUrl('http://localhost/Thing(Id=7,Code=8)')).toBeUndefined();
    expect(parseKeyFromUrl("http://localhost/Property('%E0')")).toBeUndefined();
  });
});

describe('parseJsonExact: integers above 2^53 keep every digit', () => {
  it('rounds with JSON.parse, which is why this exists', () => {
    expect(String((JSON.parse('{"n":16306586587758593}') as { n: number }).n)).toBe('16306586587758592');
  });

  it('keeps an integer a number cannot hold as a bigint', () => {
    const parsed = parseJsonExact('{"value":[{"EntityEventSequence":16306586587758593},{"EntityEventSequence":-9007199254740993}]}') as {
      value: ReadonlyArray<{ EntityEventSequence: unknown }>;
    };
    expect(parsed.value[0].EntityEventSequence).toBe(16306586587758593n);
    expect(String(parsed.value[0].EntityEventSequence)).toBe('16306586587758593');
    expect(parsed.value[1].EntityEventSequence).toBe(-9007199254740993n);
  });

  it('leaves every other value as JSON.parse reads it', () => {
    const text = '{"a":1,"b":9007199254740991,"c":1.5,"d":"16306586587758593","e":null,"f":[true,2],"g":1e30,"h":12345678901234567890.5}';
    expect(parseJsonExact(text)).toEqual(JSON.parse(text));
  });

  it('throws on text that is not JSON, as JSON.parse does', () => {
    expect(() => parseJsonExact('<html>')).toThrow(SyntaxError);
  });
});
