import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { updateCacheAndStats } = require(resolve(import.meta.dirname, '../../src/legacy/lib/schema/utils.js'));
const { mergeSchemaValidationResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/schema-results.js'));

/**
 * Which offending values a type-mismatch finding lists must not depend on the order the records arrive in.
 *
 * A finding lists at most 25 distinct values (`MAX_SCHEMA_VALUES_RECORDED`). It kept the first 25 it met, so once a
 * field had more, the list was a record of the arrival order: two runs over the same records could name different
 * values, with different counts beside them and a different `valuesOmitted`.
 *
 * The rule: the list is the 25 distinct values that sort first, comparing them as strings by UTF-16 code unit (the
 * order of JavaScript's `<`, which no locale changes). Each listed value carries its full count. `valuesOmitted` is
 * every occurrence of a value that is not listed.
 */

interface FieldNode {
  readonly count: number;
  readonly values?: Record<string, { readonly count: number }>;
  readonly valuesOmitted?: number;
}
interface Results {
  readonly stats: { totalErrors: number; totalWarnings: number };
  readonly errorCache: Record<string, { resources: Record<string, { count: number; fields: Record<string, FieldNode> }> }>;
}

const TYPE_MSG = 'MUST be number or null but found string';
const CAP = 25;

/** 40 distinct values; value i fails on i % 4 + 1 records, so the counts differ and a dropped count shows. */
const DISTINCT: ReadonlyArray<string> = Array.from({ length: 40 }, (_, i) => `v${String(i).padStart(2, '0')}`);
const OCCURRENCES: ReadonlyArray<string> = DISTINCT.flatMap((value, i) => Array.from({ length: (i % 4) + 1 }, () => value));
const countOf = (value: string): number => (DISTINCT.indexOf(value) % 4) + 1;

const resultsOf = (occurrences: ReadonlyArray<unknown>): Results => {
  const results: Results = { stats: { totalErrors: 0, totalWarnings: 0 }, errorCache: {} };
  for (const failedTypeValue of occurrences) {
    updateCacheAndStats({
      cache: results.errorCache,
      resourceName: 'Property',
      failedItemName: 'CeilingHeight',
      message: TYPE_MSG,
      fileName: 'page-1',
      stats: results.stats,
      isWarning: false,
      failedTypeValue
    });
  }
  return results;
};

const nodeOf = (results: Results): FieldNode => results.errorCache[TYPE_MSG].resources.Property.fields.CeilingHeight;

/** The sample as a comparable value: the listed values and their counts, sorted, with what was left out. */
const sampleOf = (node: FieldNode) => ({
  count: node.count,
  values: Object.entries(node.values ?? {})
    .map(([value, { count }]) => `${value} x${count}`)
    .sort(),
  valuesOmitted: node.valuesOmitted
});

describe('the values a type-mismatch finding lists do not depend on arrival order', () => {
  const firstByRule = [...DISTINCT].sort().slice(0, CAP);
  const EXPECTED = {
    count: OCCURRENCES.length,
    values: firstByRule.map(value => `${value} x${countOf(value)}`),
    valuesOmitted: OCCURRENCES.length - firstByRule.reduce((sum, value) => sum + countOf(value), 0)
  };

  it('lists the same values, with the same counts, in every order of the same records', () => {
    const samples = SEEDS.map(seed => sampleOf(nodeOf(resultsOf(shuffled(OCCURRENCES, seed)))));
    expect(distinctResults(samples)).toBe(1);
    expect(samples[0]).toEqual(EXPECTED);
  });

  it('lists the 25 values that sort first by code unit, each with its full count', () => {
    // Arriving last to first: the first 25 met are the 25 that sort LAST, the opposite of the rule.
    expect(sampleOf(nodeOf(resultsOf([...OCCURRENCES].reverse())))).toEqual(EXPECTED);
  });

  it('accounts for every occurrence: the listed counts and the omitted occurrences add up to the field count', () => {
    for (const seed of SEEDS) {
      const node = nodeOf(resultsOf(shuffled(OCCURRENCES, seed)));
      const listed = Object.values(node.values ?? {}).reduce((sum, { count }) => sum + count, 0);
      expect(listed + (node.valuesOmitted ?? 0)).toBe(node.count);
      expect(node.count).toBe(OCCURRENCES.length);
    }
  });

  it('compares by code unit, so an uppercase value sorts before a lowercase one and a locale cannot reorder them', () => {
    const values = [...Array.from({ length: 30 }, (_, i) => `m${String(i).padStart(2, '0')}`), 'Zebra', 'apple', ''];
    const listed = (order: ReadonlyArray<string>) => Object.keys(nodeOf(resultsOf(order)).values ?? {}).sort();
    const expected = [...values].sort().slice(0, CAP);
    expect(expected.slice(0, 3)).toEqual(['', 'Zebra', 'apple']);
    expect(listed(values)).toEqual(expected);
    expect(listed([...values].reverse())).toEqual(expected);
  });

  it('leaves a field with 25 or fewer distinct values as it was: everything listed, nothing omitted', () => {
    const few = OCCURRENCES.filter(value => DISTINCT.indexOf(value) < CAP);
    const samples = SEEDS.map(seed => sampleOf(nodeOf(resultsOf(shuffled(few, seed)))));
    expect(distinctResults(samples)).toBe(1);
    expect(samples[0].values).toHaveLength(CAP);
    expect(samples[0].valuesOmitted).toBeUndefined();
  });

  it('lists the 25 that sort first of everything the strategies saw, when they saw different records', () => {
    // Under the record limit the strategies reach different records. Each lists the 25 that sort first of what it
    // saw; the run's list is the 25 that sort first of all of them, not the (up to 75) values of the three lists.
    const occurrencesOf = (values: ReadonlyArray<string>) => OCCURRENCES.filter(value => values.includes(value));
    const sorted = [...DISTINCT].sort();
    const a = resultsOf(occurrencesOf(sorted.slice(0, 30)));
    const b = resultsOf(occurrencesOf(sorted.slice(15, 40)));
    const c = resultsOf(occurrencesOf(sorted.slice(5, 12)));
    const merge = mergeSchemaValidationResults;
    const samples = [merge(merge(a, b), c), merge(a, merge(b, c)), merge(merge(c, b), a), merge(b, merge(a, c))].map(results =>
      sampleOf(nodeOf(results))
    );
    expect(distinctResults(samples)).toBe(1);
    expect(samples[0].values).toEqual(firstByRule.map(value => `${value} x${countOf(value)}`));
    const merged = nodeOf(merge(merge(a, b), c));
    const listed = Object.values(merged.values ?? {}).reduce((sum, { count }) => sum + count, 0);
    expect(listed + (merged.valuesOmitted ?? 0)).toBe(merged.count);
    // the field's count stays the largest one strategy gave it: the merge never sums across strategies
    expect(merged.count).toBe(Math.max(nodeOf(a).count, nodeOf(b).count, nodeOf(c).count, listed));
  });

  it('gives the same merged sample whichever order two strategies saw the records in, and whichever is merged first', () => {
    const merged = SEEDS.map(seed => {
      const a = resultsOf(shuffled(OCCURRENCES, seed));
      const b = resultsOf(shuffled(OCCURRENCES, seed + 100));
      return [sampleOf(nodeOf(mergeSchemaValidationResults(a, b))), sampleOf(nodeOf(mergeSchemaValidationResults(b, a)))];
    });
    expect(distinctResults(merged.flat())).toBe(1);
    expect(merged[0][0]).toEqual(EXPECTED);
  });
});
