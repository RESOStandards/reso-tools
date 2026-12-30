/**
 * A walk's position is never ahead of the records it covers.
 *
 * Each page is one batch: the page's records, their events and the walk's new position. When the batch for a page
 * fails, nothing of that page is held and the position still points at it, so a resumed run reads the page again.
 * The resumed run then holds what an uninterrupted run holds.
 *
 * Offline: a fake server answers three pages of two Property records each. Synthetic records.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STRATEGIES, ddPlans } from '../src/engine/plans.js';
import { WALK_DONE, runToEnd } from '../src/engine/run.js';
import { buildModel } from '../src/model/build-model.js';
import type { HttpClient, JsonResponse } from '../src/sources/http.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import type { StateStore, StoreOp } from '../src/state/types.js';
import { idOf } from './support/records.js';

const ROOT = 'http://server.test';
const engine = buildModel(readFileSync(new URL('./fixtures/small-metadata.xml', import.meta.url), 'utf8'));
const plans = ddPlans(engine, { strategies: [STRATEGIES.nextLink], models: ['Property'], expand: 'none', pageSize: 2 });
const WALK = plans[0]?.name ?? '';

const PAGES: ReadonlyArray<ReadonlyArray<string>> = [
  ['A', 'B'],
  ['C', 'D'],
  ['E', 'F']
];
const pageUrl = (index: number): string => (index === 0 ? `${ROOT}/Property` : `${ROOT}/Property?page=${index + 1}`);

const server: HttpClient = {
  getJson: async (url: string): Promise<JsonResponse> => {
    const index = [0, 1, 2].find(i => pageUrl(i) === url);
    if (index === undefined) throw new Error(`unexpected request ${url}`);
    const next = index + 1 < PAGES.length ? { '@odata.nextLink': pageUrl(index + 1) } : {};
    const body = { value: (PAGES[index] ?? []).map(key => ({ ListingKey: key, ListPrice: 100 })), ...next };
    return { url, status: 200, body, bytes: JSON.stringify(body).length, ms: 1 };
  }
};

/** A store whose `failOn`-th commit, of any kind, throws before applying anything. */
const failingOnce = (inner: StateStore, failOn: number): StateStore => {
  const seen = { commits: 0 };
  return {
    ...inner,
    commit: async (ops: ReadonlyArray<StoreOp>) => {
      seen.commits += 1;
      if (seen.commits === failOn) throw new Error('disk full');
      return inner.commit(ops);
    }
  };
};

/** Counts the commits an uninterrupted run makes. */
const counting = (inner: StateStore, count: { commits: number }): StateStore => ({
  ...inner,
  commit: async (ops: ReadonlyArray<StoreOp>) => {
    count.commits += 1;
    return inner.commit(ops);
  }
});

/** The pages the stored position says are done: all of them when the walk is done, else those before its page. */
const pagesDone = (store: StateStore): number => {
  const position = store.checkpoint(WALK);
  if (position === undefined) return 0;
  if (typeof position !== 'string') return PAGES.length;
  return [0, 1, 2].findIndex(i => pageUrl(i) === position);
};

const options = (store: StateStore) => ({ engine, http: server, serviceRoot: ROOT, plans, store, serverCounts: false, strict: false });
const held = (store: StateStore): ReadonlyArray<string> => PAGES.flat().filter(key => store.getRecord(idOf('Property', key)) !== undefined);
const hashes = (store: StateStore): ReadonlyArray<string | undefined> =>
  PAGES.flat().map(key => store.getRecord(idOf('Property', key))?.hash);

describe('a failed commit', () => {
  const total = (async () => {
    const count = { commits: 0 };
    await runToEnd(options(counting(createMemoryStore(), count)));
    return count.commits;
  })();

  it('at any point leaves the position no further than the records held', async () => {
    const commits = await total;
    expect(commits).toBeGreaterThanOrEqual(PAGES.length);
    for (const failOn of Array.from({ length: commits }, (_, i) => i + 1)) {
      const store = createMemoryStore();
      const result = await runToEnd(options(failingOnce(store, failOn)));
      expect(result.walks[0]?.end, `commit ${failOn}`).toBe('error');
      const done = pagesDone(store);
      expect(held(store).slice(0, done * 2), `commit ${failOn}`).toEqual(PAGES.slice(0, done).flat());
    }
  });

  it('at any point is followed by a resume that holds what an uninterrupted run holds', async () => {
    const uninterrupted = createMemoryStore();
    await runToEnd(options(uninterrupted));
    for (const failOn of Array.from({ length: await total }, (_, i) => i + 1)) {
      const store = createMemoryStore();
      await runToEnd(options(failingOnce(store, failOn)));
      const resumed = await runToEnd(options(store));
      expect(resumed.status, `commit ${failOn}`).toBe('complete');
      expect(store.checkpoint(WALK), `commit ${failOn}`).toEqual(WALK_DONE);
      expect(held(store), `commit ${failOn}`).toEqual(PAGES.flat());
      expect(hashes(store), `commit ${failOn}`).toEqual(hashes(uninterrupted));
    }
  });

  it('on the batch holding the second page leaves the position at that page, which a resume reads again', async () => {
    const store = createMemoryStore();
    const holdsC = (ops: ReadonlyArray<StoreOp>): boolean =>
      ops.some(op => op.op === 'putRecord' && op.record.id === idOf('Property', 'C'));
    const failing: StateStore = {
      ...store,
      commit: async ops => (holdsC(ops) ? Promise.reject(new Error('disk full')) : store.commit(ops))
    };
    await runToEnd(options(failing));
    expect(held(store)).toEqual(['A', 'B']);
    expect(store.checkpoint(WALK)).toBe(pageUrl(1));
  });
});
