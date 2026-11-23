/**
 * Seeded orderings for tests that feed the same input in several arrival orders. Seeded, so a failing order can be
 * replayed by its seed; never Math.random.
 */

/** mulberry32: a small seeded generator of numbers in [0, 1). */
const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    const a = Math.imul(state ^ (state >>> 15), state | 1);
    const b = a ^ (a + Math.imul(a ^ (a >>> 7), a | 61));
    return ((b ^ (b >>> 14)) >>> 0) / 4294967296;
  };
};

/** A copy of `items` in the order the seed gives (Fisher-Yates). The input is not changed. */
export const shuffled = <T>(items: ReadonlyArray<T>, seed: number): T[] => {
  const next = mulberry32(seed);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

/** The seeds a test runs: enough orders that an order-dependent writer shows itself. */
export const SEEDS: ReadonlyArray<number> = Array.from({ length: 24 }, (_, i) => i + 1);

/** How many different results the orders produced, as serialized text: 1 means the order did not matter. */
export const distinctResults = (results: ReadonlyArray<unknown>): number => new Set(results.map(result => JSON.stringify(result))).size;
