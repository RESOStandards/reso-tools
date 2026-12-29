import { describe, expect, it } from 'vitest';
import {
  encodeLiteral,
  formatKeyPredicate,
  formatLiteral,
  formatLiteralList,
  integerRange,
  isIntegerType,
  isNumericType,
  isValidLiteral,
  keyFromEntityUrl,
  literalForm,
  parseKeyPredicate,
  parseLiteral
} from '../src/index.js';

const INT64_ABOVE_2_53 = '9007199254740993';

describe('literalForm', () => {
  it('writes every Edm number without quotes', () => {
    for (const type of ['Edm.Byte', 'Edm.SByte', 'Edm.Int16', 'Edm.Int32', 'Edm.Int64', 'Edm.Decimal', 'Edm.Double', 'Edm.Single']) {
      expect(literalForm(type)).toBe('number');
    }
  });

  it('writes the other ABNF bare forms without quotes', () => {
    for (const type of ['Edm.Boolean', 'Edm.Guid', 'Edm.Date', 'Edm.DateTimeOffset', 'Edm.TimeOfDay']) {
      expect(literalForm(type)).toBe('bare');
    }
  });

  it('quotes strings, durations, binaries and enumerations', () => {
    for (const type of ['Edm.String', 'Edm.Duration', 'Edm.Binary', 'org.reso.metadata.enums.StandardStatus']) {
      expect(literalForm(type)).toBe('quoted');
    }
  });

  it('does not take a name from the object prototype as a type', () => {
    expect(isIntegerType('toString')).toBe(false);
    expect(isNumericType('constructor')).toBe(false);
    expect(literalForm('hasOwnProperty')).toBe('quoted');
    expect(integerRange('valueOf')).toBeUndefined();
  });
});

describe('formatLiteral and encodeLiteral', () => {
  it('writes a numeric key bare, at any size', () => {
    expect(formatLiteral(123, 'Edm.Int64')).toBe('123');
    expect(formatLiteral(BigInt(INT64_ABOVE_2_53), 'Edm.Int64')).toBe(INT64_ABOVE_2_53);
    expect(formatLiteral(INT64_ABOVE_2_53, 'Edm.Int64')).toBe(INT64_ABOVE_2_53);
    expect(formatKeyPredicate(42, 'Edm.Int64')).toBe('(42)');
  });

  // URL Conventions 2.2, Example 3 (valid): People('O''Neil'), Categories('Smartphone%2FTablet')
  it('doubles a single quote and percent-encodes a slash, as the spec examples do', () => {
    expect(formatKeyPredicate("O'Neil", 'Edm.String')).toBe("('O''Neil')");
    expect(formatKeyPredicate('Smartphone/Tablet', 'Edm.String')).toBe("('Smartphone%2FTablet')");
  });

  it('encodes the characters that would end the path or the URL', () => {
    expect(encodeLiteral('a#b?c%d e', 'Edm.String')).toBe("'a%23b%3Fc%25d%20e'");
  });

  it('leaves a string unencoded for an expression that is encoded as a whole', () => {
    expect(formatLiteral("O'Neil/1", 'Edm.String')).toBe("'O''Neil/1'");
  });

  it('writes the prefixed forms both OData 4.0 and 4.01 accept', () => {
    expect(formatLiteral('P1DT2H', 'Edm.Duration')).toBe("duration'P1DT2H'");
    expect(formatLiteral('AQID', 'Edm.Binary')).toBe("binary'AQID'");
    expect(formatLiteral('Active', 'org.reso.metadata.enums.StandardStatus')).toBe("org.reso.metadata.enums.StandardStatus'Active'");
  });

  it('writes a boolean in lower case and a date-time with its offset encoded', () => {
    expect(formatLiteral(true, 'Edm.Boolean')).toBe('true');
    expect(formatLiteral('TRUE', 'Edm.Boolean')).toBe('true');
    expect(encodeLiteral('2026-12-29T10:00:00+08:00', 'Edm.DateTimeOffset')).toBe('2026-12-29T10%3A00%3A00%2B08%3A00');
  });

  it('writes a key list for the in operator', () => {
    expect(formatLiteralList([1, 2, BigInt(INT64_ABOVE_2_53)], 'Edm.Int64')).toBe(`(1,2,${INT64_ABOVE_2_53})`);
    expect(formatLiteralList(['a', "b'c"], 'Edm.String')).toBe("('a','b''c')");
  });
});

describe('parseLiteral', () => {
  it('reads an Int64 above 2^53 exactly', () => {
    expect(parseLiteral(INT64_ABOVE_2_53, 'Edm.Int64')).toEqual({ ok: true, value: INT64_ABOVE_2_53 });
    expect(parseLiteral('+7', 'Edm.Int32')).toEqual({ ok: true, value: '7' });
  });

  it('refuses a quoted numeric key and an integer out of range', () => {
    expect(parseLiteral(`'${INT64_ABOVE_2_53}'`, 'Edm.Int64')).toEqual({ ok: false, problem: 'form' });
    expect(parseLiteral('9223372036854775808', 'Edm.Int64')).toEqual({ ok: false, problem: 'range' });
    expect(parseLiteral('256', 'Edm.Byte')).toEqual({ ok: false, problem: 'range' });
  });

  it('reads the fractional forms, NaN and INF', () => {
    expect(parseLiteral('1.5e3', 'Edm.Double')).toEqual({ ok: true, value: '1.5e3' });
    expect(parseLiteral('-INF', 'Edm.Single')).toEqual({ ok: true, value: '-INF' });
    expect(parseLiteral('1.5', 'Edm.Int32')).toEqual({ ok: false, problem: 'form' });
  });

  it('reads a string, undoing the doubled quotes', () => {
    expect(parseLiteral("'O''Neil'", 'Edm.String')).toEqual({ ok: true, value: "O'Neil" });
    expect(parseLiteral('abc', 'Edm.String')).toEqual({ ok: false, problem: 'form' });
  });

  // URL Conventions 2.2, Example 4 (invalid): People('O%27Neil'), once decoded, is 'O'Neil'
  it('refuses a single quote that is not doubled, encoded or not', () => {
    expect(parseLiteral("'O'Neil'", 'Edm.String')).toEqual({ ok: false, problem: 'form' });
  });

  it('reads a duration with or without its prefix, and a binary only with its prefix', () => {
    expect(parseLiteral("duration'P1D'", 'Edm.Duration')).toEqual({ ok: true, value: 'P1D' });
    expect(parseLiteral("'P1D'", 'Edm.Duration')).toEqual({ ok: true, value: 'P1D' });
    expect(parseLiteral("binary'AQID'", 'Edm.Binary')).toEqual({ ok: true, value: 'AQID' });
    expect(parseLiteral("'AQID'", 'Edm.Binary')).toEqual({ ok: false, problem: 'form' });
  });

  it('refuses a prefix on a string and a foreign type name on an enumeration', () => {
    expect(parseLiteral("duration'P1D'", 'Edm.String')).toEqual({ ok: false, problem: 'form' });
    expect(parseLiteral("other.Type'Active'", 'ns.Status')).toEqual({ ok: false, problem: 'form' });
    expect(parseLiteral("ns.Status'Active'", 'ns.Status')).toEqual({ ok: true, value: 'Active' });
  });

  it('reads every value it writes', () => {
    const cases: ReadonlyArray<readonly [string | number | bigint | boolean, string]> = [
      [BigInt(INT64_ABOVE_2_53), 'Edm.Int64'],
      ["it's/a#key?", 'Edm.String'],
      [true, 'Edm.Boolean'],
      ['2026-12-29', 'Edm.Date'],
      ['P1D', 'Edm.Duration'],
      ['01234567-89ab-cdef-0123-456789abcdef', 'Edm.Guid']
    ];
    for (const [value, type] of cases) {
      expect(isValidLiteral(value, type)).toBe(true);
      const read = parseLiteral(formatLiteral(value, type), type);
      expect(read).toEqual({ ok: true, value: String(value) });
    }
  });
});

describe('parseKeyPredicate', () => {
  it('decodes exactly once, then reads the literal as the key type', () => {
    expect(parseKeyPredicate('%27Smartphone%2FTablet%27', 'Key', 'Edm.String')).toEqual({ ok: true, value: 'Smartphone/Tablet' });
    expect(parseKeyPredicate('%27O%27%27Neil%27', 'Key', 'Edm.String')).toEqual({ ok: true, value: "O'Neil" });
    expect(parseKeyPredicate('%27O%27Neil%27', 'Key', 'Edm.String')).toEqual({ ok: false, problem: 'form', literal: "'O'Neil'" });
    expect(parseKeyPredicate('Seq=1.5', 'Seq', 'Edm.Int64')).toEqual({ ok: false, problem: 'form', literal: '1.5' });
    expect(parseKeyPredicate('9223372036854775808', 'Seq', 'Edm.Int64')).toEqual({
      ok: false,
      problem: 'range',
      literal: '9223372036854775808'
    });
  });

  it('reads the named form and refuses a name that is not the key', () => {
    expect(parseKeyPredicate(`EntityEventSequence=${INT64_ABOVE_2_53}`, 'EntityEventSequence', 'Edm.Int64')).toEqual({
      ok: true,
      value: INT64_ABOVE_2_53
    });
    expect(parseKeyPredicate('Other=1', 'EntityEventSequence', 'Edm.Int64')).toEqual({ ok: false, problem: 'name', name: 'Other' });
  });

  it('names malformed encoding and an empty key', () => {
    expect(parseKeyPredicate('%E0%A4%A', 'Key', 'Edm.String')).toEqual({ ok: false, problem: 'encoding' });
    expect(parseKeyPredicate('', 'Key', 'Edm.String')).toEqual({ ok: false, problem: 'empty' });
  });
});

describe('keyFromEntityUrl', () => {
  it('reads the quoted and the bare form whatever the type', () => {
    expect(keyFromEntityUrl("https://h/Property('O''Neil')")).toBe("O'Neil");
    expect(keyFromEntityUrl(`https://h/EntityEvent(${INT64_ABOVE_2_53})?x=1`)).toBe(INT64_ABOVE_2_53);
    expect(keyFromEntityUrl('https://h/Property')).toBeUndefined();
  });
});
