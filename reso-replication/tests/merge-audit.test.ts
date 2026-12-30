/**
 * The merge audit, after a completed run: it finds the records added and removed since, by counts over key ranges and
 * a key comparison only where the counts differ, and it never removes a record the server still serves.
 *
 * Counts see a change in one direction (only additions, or only removals, in a range). An addition and a removal in one
 * range cancel; a catch-up walk first leaves only removals, and comparing every key sees both.
 *
 * Offline: a fake server answers the walk and the audit from rows the test changes between them.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type AuditEvent, auditToEnd } from '../src/audit/merge-audit.js';
import { STRATEGIES, ddPlans } from '../src/engine/plans.js';
import { runToEnd } from '../src/engine/run.js';
import type { JsonRecord } from '../src/identity/record-identity.js';
import { buildModel } from '../src/model/build-model.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import { convergenceProblems } from '../src/state/protocol.js';
import type { StateStore } from '../src/state/types.js';
import { type Collation, DICTIONARY, type FakeServer, fakeServer } from './support/fake-odata.js';

const ROOT = 'http://server.test';
const engine = buildModel(readFileSync(new URL('./fixtures/small-metadata.xml', import.meta.url), 'utf8'));

const row = (key: string, index: number, price = 100_000): JsonRecord => ({
  ListingKey: key,
  ListPrice: price,
  ModificationTimestamp: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString()
});

const pad = (index: number): string => String(index).padStart(4, '0');
/** 200 rows, keyed k0000 to k0199. */
const ROWS: ReadonlyArray<JsonRecord> = Array.from({ length: 200 }, (_, index) => row(`k${pad(index)}`, index));

const without = (rows: ReadonlyArray<JsonRecord>, ...keys: ReadonlyArray<string>): ReadonlyArray<JsonRecord> =>
  rows.filter(item => !keys.includes(String(item.ListingKey)));

const replicated = async (
  rows: ReadonlyArray<JsonRecord>,
  options: {
    readonly collate?: Collation;
    readonly counts?: boolean;
    readonly filter?: string;
    readonly failWhen?: (url: string) => boolean;
  } = {}
): Promise<{ readonly server: FakeServer; readonly store: StateStore; readonly catchUp: () => Promise<void> }> => {
  const server = fakeServer({ resource: 'Property', rows, ...options });
  const store = createMemoryStore();
  const plans = ddPlans(engine, {
    strategies: [STRATEGIES.timestampDesc],
    models: ['Property'],
    expand: 'none',
    pageSize: 50,
    limit: 10_000,
    ...(options.filter ? { filter: options.filter } : {})
  });
  const walkAll = async (): Promise<void> => {
    const run = await runToEnd({ engine, http: server, serviceRoot: ROOT, plans, store, serverCounts: false });
    expect(run.status).toBe('complete');
  };
  await walkAll();
  // A catch-up walk: the same walks again from the start. Records already held write nothing.
  const catchUp = async (): Promise<void> => {
    await store.commit(plans.map(plan => ({ op: 'clearCheckpoint', walk: plan.name }) as const));
    await walkAll();
  };
  return { server, store, catchUp };
};

const heldKeys = (store: StateStore): ReadonlyArray<string> =>
  store
    .recordsIn('Property')
    .map(record => record.recordKey)
    .sort();
const servedKeys = (server: FakeServer): ReadonlyArray<string> =>
  server
    .rows()
    .map(item => String(item.ListingKey))
    .sort();

const audit = async (
  server: FakeServer,
  store: StateStore,
  options: { readonly method?: 'counts' | 'keys'; readonly filter?: string; readonly leafSize?: number } = {}
) => {
  const before = server.requests.length;
  const events: AuditEvent[] = [];
  const result = await auditToEnd(
    { engine, http: server, serviceRoot: ROOT, store, model: 'Property', leafSize: 16, lookupSize: 5, pageSize: 50, ...options },
    event => events.push(event)
  );
  const listed = events.reduce((sum, event) => sum + (event.type === 'leaf' ? event.listed : 0), 0);
  return { result, events, listed, requests: server.requests.length - before };
};

/** Counts over ranges, which a test of the counting asks for: a string key compares every key by default. */
const COUNTS = { method: 'counts' } as const;

const auditEvents = (store: StateStore) => store.eventsAfter(0).filter(event => event.origin === 'audit');

describe('the merge audit', () => {
  it('finds every record removed after a completed run, without listing every key', async () => {
    const { server, store } = await replicated(ROWS);
    server.setRows(without(ROWS, 'k0013', 'k0101', 'k0177'));

    const { result, listed, requests } = await audit(server, store, COUNTS);

    expect(result).toMatchObject({ status: 'complete', method: 'counts', rangeMismatch: false, added: 0, removed: 3, kept: 0 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
    expect(convergenceProblems(store, ['Property'])).toEqual([]);
    expect(auditEvents(store).map(event => `${event.kind} ${event.recordKey}`)).toEqual(['delete k0013', 'delete k0101', 'delete k0177']);
    // The audit counts the requests it makes, and reads far fewer keys than the store holds.
    expect(result.requests).toBe(requests);
    expect(listed).toBeLessThan(ROWS.length / 2);
    expect(requests).toBeLessThan(40);
  });

  it('fetches every record added after a completed run', async () => {
    const { server, store } = await replicated(ROWS);
    server.setRows([...ROWS, row('k0075a', 300), row('k0199z', 301), row('k1000', 302)]);

    const { result, listed } = await audit(server, store, COUNTS);

    expect(result).toMatchObject({ status: 'complete', added: 3, removed: 0 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
    expect(convergenceProblems(store, ['Property'])).toEqual([]);
    expect(auditEvents(store).map(event => `${event.kind} ${event.recordKey}`)).toEqual(['upsert k0075a', 'upsert k0199z', 'upsert k1000']);
    expect(listed).toBeLessThan(ROWS.length / 2);
  });

  it('after a catch-up walk, finds every removal, even in ranges where records were added', async () => {
    const { server, store, catchUp } = await replicated(ROWS);
    // k0050 and k0075a share a range, as do k0151 and k0199z: counts alone would see neither pair.
    server.setRows([...without(ROWS, 'k0050', 'k0151'), row('k0075a', 300), row('k0199z', 301), row('k1000', 302)]);
    await catchUp();

    const { result } = await audit(server, store, COUNTS);

    expect(result).toMatchObject({ status: 'complete', method: 'counts', added: 0, removed: 2 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
    expect(convergenceProblems(store, ['Property'])).toEqual([]);
  });

  it('makes one request when nothing changed, and finds nothing the second time', async () => {
    const { server, store } = await replicated(ROWS);
    const first = await audit(server, store, COUNTS);
    expect(first.result).toMatchObject({ status: 'complete', ranges: 1, leaves: 0, added: 0, removed: 0 });
    expect(first.requests).toBe(1);

    server.setRows(without(ROWS, 'k0010'));
    const second = await audit(server, store, COUNTS);
    const third = await audit(server, store, COUNTS);
    expect(second.result).toMatchObject({ added: 0, removed: 1 });
    expect(third.result).toMatchObject({ added: 0, removed: 0 });
    expect(third.requests).toBe(1);
  });

  it('compares every key when the server orders keys differently, and removes only what is gone', async () => {
    // Mixed case: the client orders `K…` before `k…` (code units); the server interleaves them (a dictionary order),
    // so the two sides put many keys in different ranges.
    const mixed = Array.from({ length: 200 }, (_, index) => row(`${index % 2 === 0 ? 'k' : 'K'}${pad(index)}`, index));
    const { server, store } = await replicated(mixed, { collate: DICTIONARY });
    server.setRows(without(mixed, 'K0101', 'k0150'));

    const { result, events } = await audit(server, store, COUNTS);

    expect(result).toMatchObject({ status: 'complete', method: 'keys', rangeMismatch: true, added: 0, removed: 2 });
    expect(events.some(event => event.type === 'range-mismatch')).toBe(true);
    expect(heldKeys(store)).toEqual(servedKeys(server));
    expect(
      auditEvents(store)
        .map(event => event.recordKey)
        .sort()
    ).toEqual(['K0101', 'k0150']);
  });

  it('finds a removal that another key order hides from the counts', async () => {
    // The client sorts K10 first; the server sorts it between k10 and k11. With k15 gone, the half of the key space
    // that held k15 gains K10 on the server's side, its counts balance, and no listing holds both cases.
    const rows = [...Array.from({ length: 20 }, (_, index) => row(`k${String(index).padStart(2, '0')}`, index)), row('K10', 20)];
    const { server, store } = await replicated(rows, { collate: DICTIONARY });
    server.setRows(without(rows, 'k15'));

    const { result } = await audit(server, store, { method: 'counts', leafSize: 4 });

    expect(result).toMatchObject({ status: 'complete', method: 'keys', rangeMismatch: true, added: 0, removed: 1 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
  });

  it('keeps a held record that a listing leaves out but a lookup by key finds', async () => {
    const { server, store } = await replicated(ROWS);
    // A listing that lags behind the records (a search index, a replica): it leaves out k0060, which still exists.
    const lagging: FakeServer = {
      ...server,
      getJson: async (url, headers) => {
        const response = await server.getJson(url, headers);
        if (!decodeURIComponent(url).includes('$orderby=ListingKey asc')) return response;
        const body = response.body as { readonly value: ReadonlyArray<JsonRecord> };
        return { ...response, body: { ...body, value: body.value.filter(item => item.ListingKey !== 'k0060') } };
      }
    };
    server.setRows(without(ROWS, 'k0050'));

    const { result } = await audit(lagging, store);

    expect(result).toMatchObject({ status: 'complete', removed: 1, kept: 1 });
    expect(heldKeys(store)).toContain('k0060');
    expect(heldKeys(store)).not.toContain('k0050');
  });

  it('removes nothing a server still serves when it cuts lookups short without a next link', async () => {
    const { server, store } = await replicated(ROWS);
    const hidden = new Set(Array.from({ length: 10 }, (_, index) => `k${pad(60 + index)}`));
    // The listing leaves ten records out, and a lookup of several keys answers with at most two records and no next
    // link: only a lookup of one key alone is answered in full.
    const short: FakeServer = {
      ...server,
      getJson: async (url, headers) => {
        const response = await server.getJson(url, headers);
        const decoded = decodeURIComponent(url);
        const body = response.body as { readonly value: ReadonlyArray<JsonRecord> };
        if (decoded.includes('$orderby=ListingKey asc'))
          return { ...response, body: { ...body, value: body.value.filter(item => !hidden.has(String(item.ListingKey))) } };
        if (decoded.includes(' or ')) return { ...response, body: { ...body, value: body.value.slice(0, 2) } };
        return response;
      }
    };
    server.setRows(without(ROWS, 'k0050'));

    const { result } = await audit(short, store);

    expect(result).toMatchObject({ status: 'complete', removed: 1, kept: 10 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
  });

  it('compares every key when the server does not answer $count', async () => {
    const { server, store } = await replicated(ROWS, { counts: false });
    server.setRows([...without(ROWS, 'k0007'), row('k0007a', 300)]);

    const { result, listed } = await audit(server, store, COUNTS);

    expect(result).toMatchObject({ status: 'complete', leaves: 1, added: 1, removed: 1 });
    expect(listed).toBe(ROWS.length);
    expect(heldKeys(store)).toEqual(servedKeys(server));
  });

  it('removes nothing when a lookup by key fails', async () => {
    const lookups = (url: string): boolean => {
      const decoded = decodeURIComponent(url);
      return decoded.includes('$select=ListingKey') && decoded.includes(' eq ');
    };
    const { server, store } = await replicated(ROWS, { failWhen: lookups });
    server.setRows(without(ROWS, 'k0050'));

    const { result } = await audit(server, store);

    expect(result.status).toBe('failed');
    expect(result.removed).toBe(0);
    expect(heldKeys(store)).toContain('k0050');
    expect(auditEvents(store)).toEqual([]);
  });

  it('misses an add and a remove that cancel in one range, which comparing every key sees', async () => {
    const { server, store } = await replicated(ROWS);
    server.setRows([...without(ROWS, 'k0100'), row('k0100a', 300)]);

    const counted = await audit(server, store, COUNTS);
    expect(counted.result).toMatchObject({ status: 'complete', method: 'counts', added: 0, removed: 0 });

    const everyKey = await audit(server, store, { method: 'keys' });
    expect(everyKey.result).toMatchObject({ status: 'complete', method: 'keys', added: 1, removed: 1 });
    expect(heldKeys(store)).toEqual(servedKeys(server));
  });

  it('removes a held record the replication filter no longer matches', async () => {
    const filter = 'ListPrice gt 50000';
    const { server, store } = await replicated(ROWS, { filter });
    server.setRows(ROWS.map((item, index) => (item.ListingKey === 'k0123' ? row('k0123', index, 10) : item)));

    const { result } = await audit(server, store, { filter });

    expect(result).toMatchObject({ status: 'complete', added: 0, removed: 1 });
    expect(heldKeys(store)).not.toContain('k0123');
  });

  it('compares every key by default for a string key, and counts by default for a numeric one', async () => {
    const { server, store } = await replicated(ROWS);
    const strings = await audit(server, store);
    expect(strings.result).toMatchObject({ status: 'complete', method: 'keys', added: 0, removed: 0 });
    expect(strings.listed).toBe(ROWS.length);

    const events = Array.from(
      { length: 100 },
      (_, index): JsonRecord => ({
        EntityEventSequence: index + 1,
        ResourceName: 'Property',
        ResourceRecordKey: `k${pad(index)}`
      })
    );
    const eventServer = fakeServer({ resource: 'EntityEvent', rows: events });
    const eventStore = createMemoryStore();
    const plans = ddPlans(engine, { strategies: [STRATEGIES.nextLink], models: ['EntityEvent'], expand: 'none', pageSize: 1000 });
    expect((await runToEnd({ engine, http: eventServer, serviceRoot: ROOT, plans, store: eventStore, serverCounts: false })).status).toBe(
      'complete'
    );
    eventServer.setRows(events.filter(item => item.EntityEventSequence !== 7 && item.EntityEventSequence !== 64));

    const numbers = await auditToEnd({
      engine,
      http: eventServer,
      serviceRoot: ROOT,
      store: eventStore,
      model: 'EntityEvent',
      leafSize: 16
    });

    expect(numbers).toMatchObject({ status: 'complete', method: 'counts', rangeMismatch: false, added: 0, removed: 2 });
    expect(eventStore.countKeys('EntityEvent')).toBe(98);
  });

  it('says when a model cannot be audited', async () => {
    const store = createMemoryStore();
    const server = fakeServer({ resource: 'Property', rows: [] });
    const result = await auditToEnd({ engine, http: server, serviceRoot: ROOT, store, model: 'Nope' });
    expect(result).toMatchObject({ status: 'not-auditable', requests: 0 });
    expect(server.requests).toEqual([]);
  });
});
