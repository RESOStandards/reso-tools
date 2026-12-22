import { describe, expect, it } from 'vitest';
import type { ODataRequester } from '../../src/test-runner/requester.js';
import type { EntityType, ODataResponse } from '../../src/test-runner/types.js';
import { assertScalarComparison, assertScalarCompoundOr } from '../../src/web-api-core/assertions.js';
import { integerNotSentinelFor, integerStats, numericStats, resolveTestParams } from '../../src/web-api-core/sampling.js';
import { scenariosForVersion } from '../../src/web-api-core/scenarios.js';
import type { StandardMap } from '../../src/web-api-core/standard-map.js';
import { type ScalarFilterScenario, runScalarFilterScenario } from '../../src/web-api-core/test-runner.js';

/**
 * The integer filter checks on an Edm.Int64 field whose values are above 2^53.
 *
 * A JavaScript number holds integers exactly only up to 2^53. Above it, values next to each other round to the
 * same number: 9007199254740993 reads as 9007199254740992. The checks sample a value, send it in a filter and
 * compare what comes back, so each of those steps has to use the value the server sent.
 *
 * The server here is correct. It holds its values as integers of any size, reads the filter's literal digit for
 * digit, and writes every digit in its answer.
 */

const SERVER = 'http://x';
const RESOURCE = 'EntityEvent';
const FIELD = 'EntityEventSequence';
const FIRST = 9007199254740993n;
const COUNT = 8;
const VALUES: ReadonlyArray<bigint> = Array.from({ length: COUNT }, (_, i) => FIRST + BigInt(i));

const standardMap: StandardMap = {
  isStandardField: () => true,
  isStandardValue: () => false,
  standardValues: () => new Set<string>(),
  standardValuesForField: () => undefined,
  isClosedEnumField: () => false
};

const entityType: EntityType = {
  name: RESOURCE,
  keyProperties: [FIELD],
  properties: [
    { name: FIELD, type: 'Edm.Int64' },
    { name: 'ResourceName', type: 'Edm.String' }
  ]
};

const OPS: Readonly<Record<string, (a: bigint, b: bigint) => boolean>> = {
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  gt: (a, b) => a > b,
  ge: (a, b) => a >= b,
  lt: (a, b) => a < b,
  le: (a, b) => a <= b
};

/** One comparison of the field, `EntityEventSequence gt 123`, as a test of a value. */
const comparison = (text: string): ((value: bigint) => boolean) => {
  const match = text.trim().match(new RegExp(`^${FIELD} (eq|ne|gt|ge|lt|le) (-?\\d+)$`));
  if (!match) throw new Error(`the test server does not read the filter: ${text}`);
  const literal = BigInt(match[2]);
  return value => OPS[match[1]](value, literal);
};

/** The filters the integer scenarios send: one comparison, two joined by `and` or `or`, or `not(...)`. */
const matcher = (filter: string): ((value: bigint) => boolean) => {
  const negated = filter.match(/^not\s*\((.*)\)$/);
  if (negated) {
    const inner = matcher(negated[1]);
    return value => !inner(value);
  }
  if (filter.includes(' and ')) {
    const parts = filter.split(' and ').map(comparison);
    return value => parts.every(part => part(value));
  }
  if (filter.includes(' or ')) {
    const parts = filter.split(' or ').map(comparison);
    return value => parts.some(part => part(value));
  }
  return comparison(filter);
};

/** A response as the client builds one: the text the server sent, and that text read by JSON.parse. */
const answer = (text: string): ODataResponse => ({
  status: 200,
  headers: { 'odata-version': '4.01' },
  body: JSON.parse(text),
  rawBody: text
});

const server = (): { readonly requester: ODataRequester; readonly filters: string[] } => {
  const filters: string[] = [];
  return {
    filters,
    requester: {
      request: async ({ url }) => {
        const filter = new URL(url).searchParams.get('$filter');
        if (filter !== null) filters.push(filter);
        const rows = filter === null ? VALUES : VALUES.filter(matcher(filter));
        return answer(`{"value":[${rows.map(v => `{"${FIELD}":${v},"ResourceName":"Property"}`).join(',')}]}`);
      }
    }
  };
};

const integerScenarios = scenariosForVersion('2.1.0').filter(
  (s): s is ScalarFilterScenario => s.category === 'filter' && s.dataType === 'integer'
);

describe('a number cannot tell these values apart, which is what the checks must not depend on', () => {
  it('rounds values next to each other to the same number', () => {
    expect(Number(FIRST)).toBe(Number(FIRST - 1n));
    expect(new Set(VALUES.map(Number)).size).toBeLessThan(VALUES.length);
  });
});

describe('sampling an Int64 field above 2^53', () => {
  it('keeps every digit of the values a filter will send', async () => {
    const params = await resolveTestParams(SERVER, RESOURCE, entityType, 'tok', [], standardMap, undefined, server().requester);

    expect(params.integerField).toBe(FIELD);
    expect(params.integerValueMin).toBe(String(FIRST));
    expect(params.integerValueMax).toBe(String(FIRST + BigInt(COUNT - 1)));
    expect(params.integerValueLow).toBe(String(VALUES[Math.floor(COUNT / 2)]));
    // Eight values next to each other are eight values, not the five numbers they round to.
    expect(params.integerDistinctCount).toBe(COUNT);
    expect(params.integerNotSentinel).toBe(-1);
    // The parameters go into a report as JSON, which cannot hold a bigint.
    expect(() => JSON.stringify(params)).not.toThrow();
  });
});

describe('the integer filter scenarios on a correct server', () => {
  it('covers eq, ne, gt, ge, lt, le, and, or and not()', () => {
    expect(integerScenarios.map(s => s.name)).toEqual(
      expect.arrayContaining([
        'Integer: and',
        'Integer: or',
        'Integer: not()',
        'Integer: eq',
        'Integer: ne',
        'Integer: gt',
        'Integer: ge',
        'Integer: lt',
        'Integer: le'
      ])
    );
  });

  it.each(integerScenarios.map(s => [s.name, s] as const))('%s does not fail', async (_name, scenario) => {
    const mock = server();
    const params = await resolveTestParams(SERVER, RESOURCE, entityType, 'tok', [], standardMap, undefined, mock.requester);

    const result = await runScalarFilterScenario(SERVER, RESOURCE, scenario, params, 'tok', 0, mock.requester);

    // No literal the checks sent was a rounded value: every one is a value the server has, or a fixed bound.
    const literals = mock.filters.flatMap(f => f.match(/-?\d+/g) ?? []).filter(n => n.length >= 16);
    expect(literals.filter(n => !VALUES.includes(BigInt(n)))).toEqual([]);
    expect(result.assertions.filter(a => !a.passed).map(a => a.message)).toEqual([]);
    // `and` pairs the sampled value with a fixed upper bound of 2147483647, which no value here is under: the
    // server correctly returns nothing, and that is reported as skipped. Every other scenario passes on records.
    expect(result.passed ? 'passed' : result.skipped ? 'skipped' : 'failed').toBe(scenario.name === 'Integer: and' ? 'skipped' : 'passed');
  });

  it('gt and or pass with records, the two that a rounded value failed', async () => {
    const mock = server();
    const params = await resolveTestParams(SERVER, RESOURCE, entityType, 'tok', [], standardMap, undefined, mock.requester);
    const run = (name: string) =>
      runScalarFilterScenario(SERVER, RESOURCE, integerScenarios.find(s => s.name === name)!, params, 'tok', 0, mock.requester);

    const gt = await run('Integer: gt');
    expect(gt.passed).toBe(true);
    expect(gt.assertions.map(a => a.message)).toContain(`All ${COUNT - 1} records satisfy ${FIELD} gt ${FIRST}`);
    expect((await run('Integer: or')).passed).toBe(true);
    expect((await run('Integer: eq')).passed).toBe(true);
    expect((await run('Integer: ne')).passed).toBe(true);
  });
});

describe('comparing integers exactly', () => {
  const rows = (...values: ReadonlyArray<unknown>): ReadonlyArray<Record<string, unknown>> => values.map(v => ({ [FIELD]: v }));

  it('tells a value from the one below it above 2^53', () => {
    expect(assertScalarComparison(rows(FIRST), FIELD, 'gt', String(FIRST - 1n), 'integer').passed).toBe(true);
    expect(assertScalarComparison(rows(FIRST), FIELD, 'gt', String(FIRST), 'integer').passed).toBe(false);
    expect(assertScalarComparison(rows(FIRST), FIELD, 'ne', String(FIRST - 1n), 'integer').passed).toBe(true);
    expect(assertScalarComparison(rows(FIRST), FIELD, 'eq', String(FIRST - 1n), 'integer').passed).toBe(false);
    expect(assertScalarComparison(rows(FIRST + 1n), FIELD, 'le', String(FIRST), 'integer').passed).toBe(false);
  });

  it('writes a value above 2^53 into the message digit for digit', () => {
    const failed = assertScalarComparison(rows(FIRST), FIELD, 'gt', String(FIRST), 'integer');
    expect(failed.message).toContain(`${FIELD}=${FIRST} does not satisfy gt ${FIRST}`);
  });

  it('compares each record against either side of an or', () => {
    expect(assertScalarCompoundOr(rows(FIRST + 1n), FIELD, 'gt', String(FIRST), 'lt', 2147483647, 'integer').passed).toBe(true);
    expect(assertScalarCompoundOr(rows(FIRST), FIELD, 'gt', String(FIRST), 'lt', 2147483647, 'integer').passed).toBe(false);
  });

  it('leaves values within the safe range exactly as they were', () => {
    expect(assertScalarComparison(rows(5, 6, '7'), FIELD, 'gt', 4, 'integer')).toEqual({
      passed: true,
      message: `All 3 records satisfy ${FIELD} gt 4`
    });
    expect(assertScalarComparison(rows(5, 3), FIELD, 'gt', 4, 'integer').message).toBe(
      `1/2 records failed: Record 1: ${FIELD}=3 does not satisfy gt 4`
    );
    // A value that is not an integer is still compared as a number.
    expect(assertScalarComparison(rows(4.5), FIELD, 'gt', 4, 'integer').passed).toBe(true);
  });
});

describe('integer statistics', () => {
  it('are the numeric statistics, unchanged, within the safe range', () => {
    const values = [5, 1, 3, 3, 2, 4, '100', '100.00', null];
    expect(integerStats(values)).toEqual(numericStats(values));
    expect(integerNotSentinelFor([-5, -2, 3])).toBe(-6);
    expect(integerNotSentinelFor([3, 1])).toBe(-1);
  });

  it('are exact above 2^53', () => {
    const stats = integerStats([String(FIRST + 1n), String(FIRST), 7]);
    expect(stats).toEqual({ min: 7, median: String(FIRST), max: String(FIRST + 1n), distinct: 3 });
  });

  it('put the not() sentinel below an exact floor', () => {
    expect(integerNotSentinelFor([String(FIRST), String(FIRST + 1n)])).toBe(-1);
    expect(integerNotSentinelFor([String(-FIRST), 3])).toBe(String(-FIRST - 1n));
  });
});
