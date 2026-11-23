import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newReplicationState } from '../helpers/replication-state.js';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { scorePayload, consolidateResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/utils.js'));

/**
 * The standard deviation of the response sizes must not depend on the order the responses arrive in.
 *
 * The sizes are whole numbers of bytes. Summing floating-point squares of (size - mean) in arrival order gave a
 * figure whose last digits moved with the order (`99.2708125023465` against `99.27081250234649` on the phase 2
 * exploration of 2026-11-16), so two runs of one server could publish different numbers for the same pages.
 */

interface State {
  readonly getResourceAvailabilityMap: () => unknown;
  readonly getResponses: () => ReadonlyArray<unknown>;
}
interface Stats {
  readonly stdDevResponseBytes: number;
  readonly averageResponseBytes: number;
  readonly medianResponseBytes: number;
  readonly stdDevResponseTimeMs: number;
}
interface Consolidated {
  readonly resources: ReadonlyArray<
    Stats & { readonly resourceName: string; readonly expansions?: ReadonlyArray<Stats & { readonly resourceName: string }> }
  >;
}

const MEDIA = { fieldName: 'Media', modelName: 'Media' };

/** Response sizes like a real run's: a few hundred pages near one size, no two alike. */
const SIZES: ReadonlyArray<number> = Array.from({ length: 300 }, (_, i) => 1_731_342 + ((i * 7919) % 104_729) - (i % 13) * 997);

interface Page {
  readonly key: string;
  readonly responseBytes: number;
  readonly expanded: boolean;
}

const PAGES: ReadonlyArray<Page> = SIZES.map((responseBytes, i) => ({ key: `L${i}`, responseBytes, expanded: i % 2 === 1 }));

const statsOf = (pages: ReadonlyArray<Page>) => {
  const state = newReplicationState<State>();
  for (const { key, responseBytes, expanded } of pages) {
    scorePayload({
      requestUri: 'https://example.org/Property',
      jsonData: { value: [{ ListingKey: key, ...(expanded ? { Media: [{ MediaKey: `M-${key}` }] } : {}) }] },
      resourceName: 'Property',
      // A fractional time, which no run records today (times are whole milliseconds): the path that cannot be exact.
      responseTimeMs: responseBytes / 7919,
      responseBytes,
      expansionInfo: expanded ? [MEDIA] : undefined,
      replicationStateServiceInstance: state
    });
  }
  const { resources } = consolidateResults({
    resourceAvailabilityMap: state.getResourceAvailabilityMap(),
    responses: state.getResponses()
  }) as Consolidated;
  const property = resources.find(({ resourceName }) => resourceName === 'Property');
  const media = property?.expansions?.find(({ resourceName }) => resourceName === 'Media');
  return {
    resource: { stdDev: property?.stdDevResponseBytes, mean: property?.averageResponseBytes, median: property?.medianResponseBytes },
    timeStdDev: property?.stdDevResponseTimeMs,
    expansion: { stdDev: media?.stdDevResponseBytes, mean: media?.averageResponseBytes, median: media?.medianResponseBytes }
  };
};

describe('the response-size standard deviation does not depend on arrival order', () => {
  it('is the same figure, to the last digit, in every order of the same responses', () => {
    const results = SEEDS.map(seed => statsOf(shuffled(PAGES, seed)));
    expect(distinctResults(results.map(({ resource }) => resource.stdDev)), 'resource rows').toBe(1);
    expect(distinctResults(results.map(({ expansion }) => expansion.stdDev)), 'expansion rows').toBe(1);
    // The mean and the median of the sizes never depended on the order: they are here so a change that moves them shows.
    expect(distinctResults(results.map(({ resource, expansion }) => ({ resource, expansion })))).toBe(1);
  });

  it('is the same in every order for numbers that are not whole, which cannot be summed exactly', () => {
    expect(distinctResults(SEEDS.map(seed => statsOf(shuffled(PAGES, seed)).timeStdDev))).toBe(1);
  });

  it('is exact where the answer is a whole number', () => {
    const sizes = [2, 4, 4, 4, 5, 5, 7, 9];
    const pages = sizes.map((responseBytes, i) => ({ key: `L${i}`, responseBytes, expanded: false }));
    expect(statsOf(pages).resource.stdDev).toBe(2);
  });

  it('agrees with the figure it replaces to within rounding', () => {
    const own = PAGES.filter(({ expanded }) => !expanded).map(({ responseBytes }) => responseBytes);
    const mean = own.reduce((a, b) => a + b, 0) / own.length;
    const summedInOrder = Math.sqrt(own.map(x => (x - mean) ** 2).reduce((a, b) => a + b, 0) / own.length);
    expect(Math.abs((statsOf(PAGES).resource.stdDev ?? 0) - summedInOrder) / summedInOrder).toBeLessThan(1e-12);
  });

  it('reports 0 for a single response', () => {
    expect(statsOf([{ key: 'L0', responseBytes: 5000, expanded: false }]).resource.stdDev).toBe(0);
  });
});
