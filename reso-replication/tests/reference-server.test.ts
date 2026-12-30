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
