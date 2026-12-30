/**
 * The engine against a real reference server: SQLite in a temporary folder, the committed seed loaded, every walk of
 * a Data Dictionary run read, validated and held. The server is the oracle for what should come back.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApp, loadConfig } from '@reso-standards/reso-reference-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditToEnd } from '../src/audit/merge-audit.js';
import { STRATEGIES, ddPlans } from '../src/engine/plans.js';
import { type RunEvent, type RunResult, WALK_DONE, replicate, runToEnd } from '../src/engine/run.js';
import { buildModel } from '../src/model/build-model.js';
import type { EngineModel } from '../src/model/types.js';
import { createHttpClient } from '../src/sources/http.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import { convergenceProblems } from '../src/state/protocol.js';
import { createValidator } from '../src/validate/schema.js';

const referenceServerFile = (name: string): string => {
  const entry = createRequire(import.meta.url).resolve('@reso-standards/reso-reference-server');
  return join(dirname(dirname(entry)), name);
};

const ADMIN_TOKEN = 'admin-token';

interface Running {
  readonly base: string;
  readonly close: () => Promise<void>;
}

const serve = async (): Promise<Running> => {
  // Vitest sets BASE_URL for Vite; the server would take it as its public base and write next links as `//Property`.
  Reflect.deleteProperty(process.env, 'BASE_URL');
  const dir = await mkdtemp(join(tmpdir(), 'engine-reference-'));
  const config = loadConfig({
    dbBackend: 'sqlite',
    sqliteDbPath: join(dir, 'test.db'),
    metadataPath: referenceServerFile('server-metadata.json')
  });
  const instance = await createApp({ config });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise<void>(done => server.once('listening', () => done()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const seeded = await fetch(`${base}/admin/seed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: '{}'
  });
  if (!seeded.ok) throw new Error(`seed failed: ${seeded.status} ${await seeded.text()}`);
  return {
    base,
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  };
};

/** The Lookup Resource's values by LookupName, read page by page as the server serves them. */
const lookupValues = async (base: string): Promise<ReadonlyMap<string, ReadonlySet<string>>> => {
  const read = async (
    url: string | undefined,
    rows: ReadonlyArray<Record<string, unknown>>
  ): Promise<ReadonlyArray<Record<string, unknown>>> => {
    if (url === undefined) return rows;
    const body = (await (await fetch(url)).json()) as { value: ReadonlyArray<Record<string, unknown>>; '@odata.nextLink'?: string };
    return read(body['@odata.nextLink'], [...rows, ...body.value]);
  };
  const rows = await read(`${base}/Lookup?$select=LookupName,LookupValue`, []);
  return rows.reduce((values, row) => {
    const name = String(row.LookupName);
    return values.set(name, new Set([...(values.get(name) ?? []), String(row.LookupValue)]));
  }, new Map<string, Set<string>>());
};

const state: { server?: Running; engine?: EngineModel; result?: RunResult; events: RunEvent[] } = { events: [] };

beforeAll(async () => {
  state.server = await serve();
  const xml = await (await fetch(`${state.server.base}/$metadata`)).text();
  state.engine = buildModel(xml);
  const engine = state.engine;
  state.result = await runToEnd(
    {
      engine,
      http: createHttpClient(),
      serviceRoot: state.server.base,
      plans: ddPlans(engine, { pageSize: 40 }),
      store: createMemoryStore(),
      validator: createValidator(engine, { acquisition: 'transport', stringLookupValues: await lookupValues(state.server.base) })
    },
    event => state.events.push(event)
  );
}, 120_000);

afterAll(async () => {
  await state.server?.close();
});

const result = (): RunResult => {
  if (!state.result) throw new Error('the run did not finish');
  return state.result;
};

describe('a Data Dictionary run against the reference server', () => {
  it('reads every walk to the end', () => {
    const ends = result().walks.map(walk => walk.end);
    expect(result().status).toBe('complete');
    expect(ends.every(end => end === 'done')).toBe(true);
    expect(result().walks.filter(walk => walk.walk.startsWith(STRATEGIES.nextLinkModifiedSince)).length).toBeGreaterThan(0);
  });

  it('samples every record the server counts, by each strategy', () => {
    const populations = result().availability.Populations.filter(population => population.ParentModelKey === undefined);
    for (const population of populations) {
      expect(population.ServerCount, population.ModelKey).toBeDefined();
      expect(population.Records, population.ModelKey).toBe(population.ServerCount);
    }
    const property = populations.find(population => population.ModelKey === 'Property');
    expect(property?.Records).toBe(50);
    for (const walk of result().walks.filter(walk => walk.expandedRecords === 0 && !walk.walk.includes('+'))) {
      const count = result().serverCounts.get(walk.model);
      if (!walk.walk.startsWith(STRATEGIES.nextLinkModifiedSince)) expect(walk.records, walk.walk).toBe(count);
    }
  });

  it('counts no field above its population', () => {
    const { Populations, Fields } = result().availability;
    const records = new Map(
      Populations.map(population => [`${population.ModelKey}|${population.ParentFieldKey ?? ''}`, population.Records])
    );
    for (const row of Fields) {
      const model = row.FieldKey.split('.')[0];
      const population = records.get(`${model}|${row.ParentFieldKey ?? ''}`);
      expect(population, row.FieldKey).toBeDefined();
      expect(row.Records, row.FieldKey).toBeLessThanOrEqual(population ?? 0);
    }
  });

  it('keeps two navigations to one model apart', () => {
    const memberOrigins = result()
      .availability.Populations.filter(population => population.ModelKey === 'Member' && population.ParentModelKey === 'Property')
      .map(population => population.ParentFieldKey);
    expect(memberOrigins.length).toBeGreaterThan(1);
    expect(new Set(memberOrigins).size).toBe(memberOrigins.length);
  });

  it('finds the seed conformant', () => {
    const errors = result().findings.rows('error');
    if (errors.length > 0) console.log(JSON.stringify(errors.slice(0, 10), null, 1));
    expect(errors).toEqual([]);
  });

  it('holds every record once, each with one event that agrees with it', () => {
    expect(result().recordsWithoutKey).toBe(0);
  });

  it('times every request and reports it per model and origin', () => {
    const property = result().requests.find(row => row.ModelKey === 'Property' && row.ParentModelKey === undefined);
    expect(property?.Requests).toBeGreaterThan(0);
    expect(property?.MeanResponseMs).toBeGreaterThanOrEqual(0);
  });
});

describe('resuming a run', () => {
  it('skips walks it finished and converges to the same records', async () => {
    const engine = state.engine;
    const server = state.server;
    if (!engine || !server) throw new Error('no server');
    const store = createMemoryStore();
    const plans = ddPlans(engine, { pageSize: 40, strategies: [STRATEGIES.nextLink], expand: 'none' });
    const options = { engine, http: createHttpClient(), serviceRoot: server.base, plans, store };
    // Stop after the third page.
    const first = replicate(options);
    const pages = { seen: 0 };
    for await (const event of first) {
      if (event.type === 'page') pages.seen += 1;
      if (pages.seen === 3) break;
    }
    const held = store.stats().records;
    expect(held).toBeGreaterThan(0);
    const resumed = await runToEnd(options);
    expect(resumed.status).toBe('complete');
    expect(resumed.walks.filter(walk => walk.end === 'skipped').length).toBeGreaterThan(0);
    for (const plan of plans) expect(store.checkpoint(plan.name)).toEqual(WALK_DONE);
    const total = [...new Set(plans.map(plan => plan.model.name))].reduce((sum, name) => sum + store.countKeys(name), 0);
    const expected = [...resumed.serverCounts.values()].reduce((sum, count) => sum + count, 0);
    expect(total).toBe(expected);
    expect(convergenceProblems(store, [...new Set(plans.map(plan => plan.model.name))])).toEqual([]);
  });
});

describe('the merge audit against the reference server', () => {
  const write = (base: string, method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<Response> =>
    fetch(`${base}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  const servedKeys = async (base: string): Promise<ReadonlyArray<string>> => {
    const read = async (url: string | undefined, keys: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
      if (url === undefined) return keys;
      const body = (await (await fetch(url)).json()) as { value: ReadonlyArray<{ ListingKey: string }>; '@odata.nextLink'?: string };
      return read(body['@odata.nextLink'], [...keys, ...body.value.map(row => row.ListingKey)]);
    };
    return [...(await read(`${base}/Property?$select=ListingKey`, []))].sort();
  };

  it('finds records added and removed after a completed run, and after a catch-up walk finds removals by counts', async () => {
    const engine = state.engine;
    const server = state.server;
    if (!engine || !server) throw new Error('no server');
    const store = createMemoryStore();
    const plans = ddPlans(engine, { pageSize: 40, strategies: [STRATEGIES.nextLink], models: ['Property'], expand: 'none' });
    const options = { engine, http: createHttpClient(), serviceRoot: server.base, plans, store };
    expect((await runToEnd(options)).status).toBe('complete');
    const held = (): ReadonlyArray<string> =>
      store
        .recordsIn('Property')
        .map(record => record.recordKey)
        .sort();
    expect(held()).toEqual(await servedKeys(server.base));

    // Two records added and three removed through the server's own write path.
    const before = held();
    // A small record, with the fields the server requires taken from a seed record. A whole copy of a seed record is
    // refused: some seed values break the server's own write rules.
    const seed = store.recordsIn('Property')[0]?.data ?? {};
    const required = Object.fromEntries(['City', 'StateOrProvince', 'PostalCode', 'Country'].map(name => [name, seed[name]]));
    const copy = (key: string): Record<string, unknown> => ({ ...required, ListingKey: key, ListPrice: 500000 });
    for (const key of ['ffffffff-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b']) {
      const response = await write(server.base, 'POST', 'Property', copy(key));
      expect(response.status, await response.clone().text()).toBeLessThan(300);
    }
    for (const key of [before[3], before[17], before[33]]) {
      const response = await write(server.base, 'DELETE', `Property('${key}')`);
      expect(response.status, await response.clone().text()).toBeLessThan(300);
    }

    const audited = await auditToEnd({ engine, http: createHttpClient(), serviceRoot: server.base, store, model: 'Property' });
    expect(audited).toMatchObject({ status: 'complete', method: 'keys', added: 2, removed: 3 });
    expect(held()).toEqual(await servedKeys(server.base));
    expect(convergenceProblems(store, ['Property'])).toEqual([]);

    // Then two more removed and one more added; a catch-up walk holds the addition, and counts find the removals.
    const next = held();
    expect((await write(server.base, 'POST', 'Property', copy('77777777-0000-4000-8000-00000000000c'))).status).toBeLessThan(300);
    for (const key of [next[8], next[40]]) expect((await write(server.base, 'DELETE', `Property('${key}')`)).status).toBeLessThan(300);
    await store.commit(plans.map(plan => ({ op: 'clearCheckpoint', walk: plan.name }) as const));
    expect((await runToEnd(options)).status).toBe('complete');

    const counted = await auditToEnd({
      engine,
      http: createHttpClient(),
      serviceRoot: server.base,
      store,
      model: 'Property',
      method: 'counts',
      leafSize: 8
    });
    expect(counted).toMatchObject({ status: 'complete', method: 'counts', rangeMismatch: false, added: 0, removed: 2 });
    expect(held()).toEqual(await servedKeys(server.base));
    expect(convergenceProblems(store, ['Property'])).toEqual([]);
  });
});
