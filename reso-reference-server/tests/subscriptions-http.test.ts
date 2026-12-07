/**
 * EntityEvent subscriptions (RCP-49) over HTTP: a real server on SQLite in a temporary folder, requests made with
 * fetch, and deliveries made to a real receiver on this machine. The receiver is reachable only because its origin
 * is configured as a test-only origin; nothing leaves the machine.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig, SubscriptionSettings } from '../src/config.js';
import { type AppInstance, type CreateAppOptions, type LocalEventTypes, createApp, loadConfig } from '../src/index.js';
import { HEADER_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP, sign } from '../src/subscriptions/signing.js';
import { METADATA_PATH, defaultSettings } from './helpers/subscription-harness.js';
import { type WebhookReceiver, startReceiver } from './helpers/webhook-receiver.js';

// Every test here starts a whole reference server, seeding its lookups and events, and on CI's slower runners one took
// 6.2 s against vitest's 5 s default (2026-12-07). A limit sized for that work, not a delay: nothing here waits on a clock.
vi.setConfig({ testTimeout: 30_000 });

interface Running {
  readonly base: string;
  readonly instance: AppInstance;
  readonly dbPath: string;
  readonly close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const serve = async (
  settings: Partial<SubscriptionSettings> = {},
  overrides: Partial<ServerConfig> = {},
  existingDb?: string,
  appOptions: Pick<CreateAppOptions, 'localEventTypes'> = {}
): Promise<Running> => {
  const dir = existingDb === undefined ? await mkdtemp(join(tmpdir(), 'ref-server-subscriptions-')) : undefined;
  const dbPath = existingDb ?? join(dir ?? '', 'test.db');
  // Vitest sets BASE_URL to "/", which the server would take as its public address. Links are derived from the request.
  const { BASE_URL: _viteBaseUrl, ...environment } = process.env;
  process.env = environment;
  const config = loadConfig({
    dbBackend: 'sqlite',
    sqliteDbPath: dbPath,
    metadataPath: METADATA_PATH,
    entityEvent: true,
    entityEventResourceRecordUrl: true,
    entityEventSubscriptions: true,
    compactionIntervalMs: 0,
    subscriptions: { ...defaultSettings, ...settings },
    ...overrides
  });
  const instance = await createApp({ config, ...appOptions }).catch(async (error: unknown) => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    throw error;
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise<void>(done => server.once('listening', () => done()));
  const running: Running = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    instance,
    dbPath,
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  };
  cleanups.push(running.close);
  return running;
};

const receiver = async (): Promise<WebhookReceiver> => {
  const started = await startReceiver();
  cleanups.push(started.close);
  return started;
};

const SUBSCRIPTIONS = '/EntityEventSubscription';
const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json', 'OData-Version': '4.01' };

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

const call = async (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...jsonHeaders, ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) })
  });
  const text = await response.text();
  const isJson = response.headers.get('content-type')?.includes('json') ?? false;
  return {
    status: response.status,
    headers: response.headers,
    body: isJson && text !== '' ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
};

const entity = (key: unknown): string => `${SUBSCRIPTIONS}('${String(key)}')`;
const targets = (answer: Answer): ReadonlyArray<string> =>
  ((answer.body.error as { readonly details: ReadonlyArray<{ readonly target: string }> }).details ?? []).map(detail => detail.target);

const addOpenHouse = async (base: string, status: string): Promise<void> => {
  const created = await call(base, 'POST', '/OpenHouse', { OpenHouseStatus: status });
  expect(created.status).toBe(201);
};

type EventRow = Readonly<Record<string, unknown>>;

/**
 * The sequence of the most recent event. A new server has already written events: seeding the Lookup Resource writes
 * one for each Lookup record. The tests count from here.
 */
const latest = async (base: string): Promise<number> => {
  const newest = await call(base, 'GET', '/EntityEvent?$orderby=EntityEventSequence desc&$top=1');
  return Number((newest.body.value as ReadonlyArray<EventRow>)[0]?.EntityEventSequence ?? 0);
};

/** The events after a sequence, oldest first. */
const eventsAfter = async (base: string, sequence: number): Promise<ReadonlyArray<EventRow>> =>
  (await call(base, 'GET', `/EntityEvent?$filter=EntityEventSequence gt ${sequence}&$orderby=EntityEventSequence`)).body
    .value as ReadonlyArray<EventRow>;

describe('what the server describes (Sections 2.2 and 2.4)', () => {
  it('declares EventTypes as a string collection with its lookup, and the EntityEventSubscription entity type', async () => {
    const { base } = await serve();
    const edmx = await (await fetch(`${base}/$metadata`)).text();

    expect(edmx).toMatch(
      /<Property Name="EventTypes" Type="Collection\(Edm\.String\)" Nullable="false"[^>]*>\s*<Annotation Term="RESO\.OData\.Metadata\.LookupName" String="EntityEventTypes"/
    );

    const type = edmx.slice(edmx.indexOf('<EntityType Name="EntityEventSubscription">'));
    const entityType = type.slice(0, type.indexOf('</EntityType>'));
    expect(entityType).toContain('<PropertyRef Name="EntityEventSubscriptionKey"/>');
    for (const [name, edm] of [
      ['EntityEventSubscriptionKey', 'Edm.String'],
      ['EntityEventFilter', 'Edm.String'],
      ['EntityEventSequence', 'Edm.Int64'],
      ['CallbackUrl', 'Edm.String'],
      ['EntityEventSource', 'Edm.String'],
      ['ActiveYN', 'Edm.Boolean'],
      ['SigningSecret', 'Edm.String'],
      ['ModificationTimestamp', 'Edm.DateTimeOffset']
    ]) {
      expect(entityType).toMatch(new RegExp(`<Property Name="${name}" Type="${edm.replace('.', '\\.')}"`));
    }
    expect(entityType).toContain('<NavigationProperty Name="EntityEvents" Type="Collection(org.reso.metadata.EntityEvent)"/>');
    // What the server keeps for itself is not described.
    expect(edmx).not.toContain('SubscriptionSecret');
    expect(edmx).not.toContain('SubscriptionOwner');
    // The proposal's draft no longer has this field: a delivery is authenticated by its signature.
    expect(edmx).not.toContain('CallbackCredentialId');
  });

  it('lists the resource in the service document and the three standard values in the Lookup Resource', async () => {
    const { base } = await serve();
    const service = await call(base, 'GET', '/');
    expect((service.body.value as ReadonlyArray<{ name: string }>).map(entry => entry.name)).toContain('EntityEventSubscription');

    const lookups = await call(base, 'GET', "/Lookup?$filter=LookupName eq 'EntityEventTypes'&$orderby=LookupValue");
    expect(
      (lookups.body.value as ReadonlyArray<Record<string, unknown>>).map(row => [
        row.LookupValue,
        row.StandardLookupValue,
        row.LegacyODataValue
      ])
    ).toEqual([
      ['Canceled', 'Canceled', 'Canceled'],
      ['Delete Compliance', 'Delete Compliance', 'DeleteCompliance'],
      ['Delete Fraud', 'Delete Fraud', 'DeleteFraud']
    ]);
  });

  it('serves neither EventTypes nor the resource unless subscriptions are turned on', async () => {
    const { base } = await serve({}, { entityEventSubscriptions: false });
    const edmx = await (await fetch(`${base}/$metadata`)).text();
    expect(edmx).not.toContain('EventTypes');
    expect(edmx).not.toContain('EntityEventSubscription');
    expect((await call(base, 'POST', SUBSCRIPTIONS, {})).status).toBe(404);
    const start = await latest(base);
    await addOpenHouse(base, 'Canceled');
    expect(Object.keys((await eventsAfter(base, start))[0])).not.toContain('EventTypes');
  });
});

describe('EventTypes over OData (Sections 2.2 and 2.3)', () => {
  it('serves EventTypes on every event and filters on it with any', async () => {
    const { base } = await serve();
    const start = await latest(base);
    await addOpenHouse(base, 'Canceled');
    await addOpenHouse(base, 'Active');
    await addOpenHouse(base, 'Canceled');

    expect((await eventsAfter(base, start)).map(event => event.EventTypes)).toEqual([['Canceled'], [], ['Canceled']]);
    // Every event has the field, and it is a collection: the events the Lookup seeding wrote have no types.
    const all = (await call(base, 'GET', '/EntityEvent?$top=500')).body.value as ReadonlyArray<EventRow>;
    expect(all.length).toBeGreaterThan(3);
    expect(all.every(event => Array.isArray(event.EventTypes))).toBe(true);

    const filter = `EntityEventSequence gt ${start + 1} and ResourceName eq 'OpenHouse' and EventTypes/any(EventType: EventType eq 'Canceled')`;
    const canceled = await call(base, 'GET', `/EntityEvent?$filter=${encodeURIComponent(filter)}`);
    expect(canceled.status).toBe(200);
    expect(canceled.body['@odata.context']).toBe(`${base}/$metadata#EntityEvent`);
    expect((canceled.body.value as ReadonlyArray<EventRow>).map(event => event.EntityEventSequence)).toEqual([start + 3]);

    // any alone: only the two canceled events, in the whole log.
    const alone = await call(
      base,
      'GET',
      `/EntityEvent?$filter=${encodeURIComponent("EventTypes/any(EventType: EventType eq 'Canceled')")}`
    );
    expect((alone.body.value as ReadonlyArray<EventRow>).map(event => event.EntityEventSequence)).toEqual([start + 1, start + 3]);
  });

  it("names a deployment's own event types beside the standard ones, and advertises them as local values", async () => {
    const SCHEDULED = 'Open House Scheduled';
    const localEventTypes: LocalEventTypes = {
      values: [SCHEDULED],
      // 'Undeclared' is not in values, so the server drops it: the log never carries a value the lookup does not list.
      classify: change => (change.action === 'create' && change.resourceName === 'OpenHouse' ? [SCHEDULED, 'Undeclared'] : [])
    };
    const { base } = await serve({}, {}, undefined, { localEventTypes });

    const lookups = await call(base, 'GET', "/Lookup?$filter=LookupName eq 'EntityEventTypes'&$orderby=LookupValue");
    expect(
      (lookups.body.value as ReadonlyArray<Record<string, unknown>>).map(row => [
        row.LookupValue,
        row.StandardLookupValue,
        row.LegacyODataValue
      ])
    ).toEqual([
      ['Canceled', 'Canceled', 'Canceled'],
      ['Delete Compliance', 'Delete Compliance', 'DeleteCompliance'],
      ['Delete Fraud', 'Delete Fraud', 'DeleteFraud'],
      [SCHEDULED, null, 'OpenHouseScheduled']
    ]);

    const start = await latest(base);
    await addOpenHouse(base, 'Canceled'); // start + 1: created canceled
    const created = await call(base, 'POST', '/OpenHouse', { OpenHouseStatus: 'Active' }); // start + 2
    expect(created.status).toBe(201);
    const cancel = await call(base, 'PATCH', `/OpenHouse('${String(created.body.OpenHouseKey)}')`, { OpenHouseStatus: 'Canceled' }); // start + 3
    expect(cancel.status).toBeLessThan(300);

    expect((await eventsAfter(base, start)).map(event => event.EventTypes)).toEqual([['Canceled', SCHEDULED], [SCHEDULED], ['Canceled']]);

    const scheduled = await call(
      base,
      'GET',
      `/EntityEvent?$filter=${encodeURIComponent(`EntityEventSequence gt ${start} and EventTypes/any(EventType: EventType eq '${SCHEDULED}')`)}`
    );
    expect((scheduled.body.value as ReadonlyArray<EventRow>).map(event => event.EntityEventSequence)).toEqual([start + 1, start + 2]);
  });

  it('refuses a local event type that is not an OData identifier in enum-type mode', async () => {
    const localEventTypes: LocalEventTypes = { values: ['Open House Scheduled'], classify: () => [] };
    await expect(serve({}, { enumMode: 'enum-type' }, undefined, { localEventTypes })).rejects.toThrow(/OData identifiers/);
  });

  it("gives a deployment's classifier the key of the record, so it can name why a record was deleted", async () => {
    const removedForCompliance = new Set<string>();
    const localEventTypes: LocalEventTypes = {
      values: [],
      classify: change =>
        change.action === 'delete' && removedForCompliance.has(`${change.resourceName}/${change.resourceRecordKey}`)
          ? ['Delete Compliance']
          : []
    };
    const { base } = await serve({}, {}, undefined, { localEventTypes });
    const keys = await Promise.all(
      ['Active', 'Active'].map(async status =>
        String((await call(base, 'POST', '/OpenHouse', { OpenHouseStatus: status })).body.OpenHouseKey)
      )
    );
    const start = await latest(base);
    removedForCompliance.add(`OpenHouse/${keys[0]}`);
    for (const key of keys) expect((await call(base, 'DELETE', `/OpenHouse('${key}')`)).status).toBe(204);

    expect((await eventsAfter(base, start)).map(event => [event.ResourceRecordKey, event.EventTypes])).toEqual([
      [keys[0], ['Delete Compliance']],
      [keys[1], []]
    ]);
  });

  it('adds the EventTypes column to a database that was set up before the field existed', async () => {
    const before = await serve({}, { entityEventSubscriptions: false });
    const start = await latest(before.base);
    await addOpenHouse(before.base, 'Canceled');
    const columns = (path: string): ReadonlyArray<string> => {
      const db = new Database(path, { readonly: true });
      const names = (db.pragma('table_info("EntityEvent")') as ReadonlyArray<{ readonly name: string }>).map(column => column.name);
      db.close();
      return names;
    };
    expect(columns(before.dbPath)).not.toContain('EventTypes');

    const after = await serve({}, {}, before.dbPath);
    expect(columns(after.dbPath)).toContain('EventTypes');
    await addOpenHouse(after.base, 'Canceled');
    // The event from before has no types: the empty collection, never null.
    expect((await eventsAfter(after.base, start)).map(event => event.EventTypes)).toEqual([[], ['Canceled']]);
  });
});

describe('Create, Update and Delete over HTTP (Section 2.5, with the responses of RCP-10)', () => {
  it('creates a pull subscription: 201 with the representation, the RCP-10 headers and a null SigningSecret', async () => {
    const { base } = await serve();
    const created = await call(
      base,
      'POST',
      SUBSCRIPTIONS,
      { EntityEventFilter: "ResourceName eq 'OpenHouse'" },
      { Prefer: 'return=representation' }
    );

    expect(created.status).toBe(201);
    const key = created.body.EntityEventSubscriptionKey as string;
    expect(created.headers.get('odata-version')).toBe('4.01');
    expect(created.headers.get('entityid')).toBe(key);
    expect(created.headers.get('location')).toBe(`${base}${entity(key)}`);
    expect(created.headers.get('preference-applied')).toBe('return=representation');
    expect(created.body).toMatchObject({
      '@odata.context': `${base}/$metadata#EntityEventSubscription/$entity`,
      '@odata.id': `${base}${entity(key)}`,
      '@odata.editLink': `${base}${entity(key)}`,
      EntityEventFilter: "ResourceName eq 'OpenHouse'",
      // Omitted in the request: the most recent event, so the subscription begins with the next one.
      EntityEventSequence: await latest(base),
      CallbackUrl: null,
      EntityEventSource: null,
      ActiveYN: true,
      SigningSecret: null
    });
    expect(String(created.body['@odata.etag'])).toMatch(/^W\//);
    expect(Number.isNaN(Date.parse(String(created.body.ModificationTimestamp)))).toBe(false);
    // Nothing the server keeps for itself is in the representation.
    expect(Object.keys(created.body).filter(name => name.startsWith('Subscription'))).toEqual([]);
  });

  it('applies return=minimal to a subscription with no secret: 204 with EntityId and Location', async () => {
    const { base } = await serve();
    const created = await call(base, 'POST', SUBSCRIPTIONS, {}, { Prefer: 'return=minimal' });
    expect(created.status).toBe(204);
    expect(created.headers.get('preference-applied')).toBe('return=minimal');
    const location = created.headers.get('location') ?? '';
    expect(location).toBe(`${base}${entity(created.headers.get('entityid'))}`);
    expect((await fetch(location)).status).toBe(200);
  });

  it('returns the representation with the secret when a secret is created, even when return=minimal is asked for', async () => {
    const hook = await receiver();
    const { base } = await serve({ testCallbackOrigins: [hook.origin] });
    const created = await call(base, 'POST', SUBSCRIPTIONS, { CallbackUrl: hook.url }, { Prefer: 'return=minimal' });
    expect(created.status).toBe(201);
    expect(created.headers.get('preference-applied')).toBe('return=representation');
    expect(String(created.body.SigningSecret)).toMatch(/^whsec_/);
    expect(created.body.ActiveYN).toBe(false);

    // Every read after that returns null for SigningSecret.
    const read = await call(base, 'GET', entity(created.body.EntityEventSubscriptionKey));
    expect(read.status).toBe(200);
    expect(read.body.SigningSecret).toBeNull();
    const listed = await call(base, 'GET', SUBSCRIPTIONS);
    expect((listed.body.value as ReadonlyArray<Record<string, unknown>>).map(row => row.SigningSecret)).toEqual([null]);
  });

  it('refuses with 400 and an RCP-10 error whose details name the field', async () => {
    const { base } = await serve();
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ EntityEventFilter: 'EntityEventSequence gt 5' }, 'EntityEventFilter'],
      [{ EntityEventFilter: 'not a filter at all' }, 'EntityEventFilter'],
      [{ SigningSecret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' }, 'SigningSecret'],
      [{ CallbackUrl: 'http://my.api.com/feeds' }, 'CallbackUrl'],
      [{ CallbackUrl: 'https://127.0.0.1/feeds' }, 'CallbackUrl'],
      [{ CallbackUrl: 'https://192.168.1.10/feeds' }, 'CallbackUrl'],
      [{ CallbackUrl: 'https://169.254.169.254/feeds' }, 'CallbackUrl'],
      [{ CallbackUrl: 'https://[::1]/feeds' }, 'CallbackUrl']
    ];
    for (const [body, target] of cases) {
      const refused = await call(base, 'POST', SUBSCRIPTIONS, body);
      expect(refused.status).toBe(400);
      const error = refused.body.error as { readonly code: string; readonly message: string; readonly target: string };
      expect(error.message.length).toBeGreaterThan(0);
      expect(error.target).toBe('Create');
      expect(targets(refused)).toEqual([target]);
    }
    expect((await call(base, 'GET', SUBSCRIPTIONS)).body.value).toEqual([]);
  });

  it('updates with PATCH, and applies return=minimal', async () => {
    const { base } = await serve();
    const created = await call(base, 'POST', SUBSCRIPTIONS, {});
    const key = created.body.EntityEventSubscriptionKey;

    const updated = await call(base, 'PATCH', entity(key), { EntityEventSequence: 110 }, { Prefer: 'return=minimal' });
    expect(updated.status).toBe(204);
    expect(updated.headers.get('entityid')).toBe(key);
    expect(updated.headers.get('preference-applied')).toBe('return=minimal');

    const represented = await call(base, 'PATCH', entity(key), { ActiveYN: false }, { Prefer: 'return=representation' });
    expect(represented.status).toBe(200);
    expect(represented.body).toMatchObject({ EntityEventSequence: 110, ActiveYN: false, SigningSecret: null });
  });

  it('deletes with 204, and then answers 404', async () => {
    const { base } = await serve();
    const key = (await call(base, 'POST', SUBSCRIPTIONS, {})).body.EntityEventSubscriptionKey;
    expect((await call(base, 'DELETE', entity(key))).status).toBe(204);
    expect((await call(base, 'GET', entity(key))).status).toBe(404);
    expect((await call(base, 'DELETE', entity(key))).status).toBe(404);
  });

  it('gives a subscription a real ETag and answers a stale If-Match with 412 (OData 8.2.4)', async () => {
    const { base } = await serve();
    const created = await call(base, 'POST', SUBSCRIPTIONS, {});
    const key = created.body.EntityEventSubscriptionKey;
    const first = String(created.body['@odata.etag']);
    expect(created.headers.get('etag')).toBe(first);

    // The same state has the same ETag in every response.
    const read = await call(base, 'GET', entity(key));
    expect(read.body['@odata.etag']).toBe(first);
    expect(read.headers.get('etag')).toBe(first);

    const updated = await call(base, 'PATCH', entity(key), { EntityEventSequence: 5 }, { 'If-Match': first });
    expect(updated.status).toBe(200);
    const second = String(updated.body['@odata.etag']);
    expect(second).not.toBe(first);

    const stale = await call(base, 'PATCH', entity(key), { EntityEventSequence: 9 }, { 'If-Match': first });
    expect(stale.status).toBe(412);
    expect(targets(stale)).toEqual(['If-Match']);
    expect((await call(base, 'GET', entity(key))).body.EntityEventSequence).toBe(5);

    expect((await call(base, 'DELETE', entity(key), undefined, { 'If-Match': first })).status).toBe(412);
    expect((await call(base, 'GET', entity(key))).status).toBe(200);
    expect((await call(base, 'DELETE', entity(key), undefined, { 'If-Match': second })).status).toBe(204);
  });

  it('refuses a subscription with a CallbackUrl when the server has no key to protect the secret, and still serves pull', async () => {
    const { secretKey: _none, ...withoutKey } = defaultSettings;
    const dir = await mkdtemp(join(tmpdir(), 'ref-server-subscriptions-'));
    const instance = await createApp({
      config: loadConfig({
        dbBackend: 'sqlite',
        sqliteDbPath: join(dir, 'test.db'),
        metadataPath: METADATA_PATH,
        entityEvent: true,
        entityEventSubscriptions: true,
        compactionIntervalMs: 0,
        subscriptions: withoutKey
      })
    });
    const server = instance.app.listen(0, '127.0.0.1');
    await new Promise<void>(done => server.once('listening', () => done()));
    cleanups.push(async () => {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
      await rm(dir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const refused = await call(base, 'POST', SUBSCRIPTIONS, { CallbackUrl: 'https://my.api.com/feeds' });
    expect(refused.status).toBe(400);
    expect(targets(refused)).toEqual(['CallbackUrl']);
    expect((await call(base, 'POST', SUBSCRIPTIONS, {})).status).toBe(201);
  });

  it('answers 404 to a second client for a subscription the first created (Section 2.4)', async () => {
    const { base } = await serve();
    const first = { Authorization: 'Bearer write-token' };
    const second = { Authorization: 'Bearer another-clients-token' };
    const key = (await call(base, 'POST', SUBSCRIPTIONS, {}, first)).body.EntityEventSubscriptionKey;

    expect((await call(base, 'GET', entity(key), undefined, second)).status).toBe(404);
    expect((await call(base, 'PATCH', entity(key), { ActiveYN: false }, second)).status).toBe(404);
    expect((await call(base, 'GET', `${entity(key)}/EntityEvents`, undefined, second)).status).toBe(404);
    expect((await call(base, 'DELETE', entity(key), undefined, second)).status).toBe(404);
    expect((await call(base, 'GET', SUBSCRIPTIONS, undefined, second)).body.value).toEqual([]);

    expect((await call(base, 'GET', entity(key), undefined, first)).body.ActiveYN).toBe(true);
    // The client that administers subscriptions sees it.
    expect((await call(base, 'GET', entity(key), undefined, { Authorization: 'Bearer admin-token' })).status).toBe(200);
  });

  it('does not write an event when a subscription is created, changed or deleted', async () => {
    const { base } = await serve();
    const start = await latest(base);
    const key = (await call(base, 'POST', SUBSCRIPTIONS, {})).body.EntityEventSubscriptionKey;
    await call(base, 'PATCH', entity(key), { EntityEventSequence: 4 });
    await call(base, 'DELETE', entity(key));
    expect(await eventsAfter(base, start)).toEqual([]);
  });
});

describe('pull over HTTP (Section 2.7)', () => {
  it('returns the events as the EntityEvent Resource does, pages with a nextLink, and answers 409 when stopped', async () => {
    const { base } = await serve();
    const filter = "ResourceName eq 'OpenHouse' and EventTypes/any(EventType: EventType eq 'Canceled')";
    const start = await latest(base);
    // Created without EntityEventSequence: it begins with the next event.
    const key = (await call(base, 'POST', SUBSCRIPTIONS, { EntityEventFilter: filter })).body.EntityEventSubscriptionKey;
    await addOpenHouse(base, 'Canceled'); // start + 1
    await addOpenHouse(base, 'Active'); // start + 2
    await addOpenHouse(base, 'Canceled'); // start + 3

    const pulled = await call(base, 'GET', `${entity(key)}/EntityEvents`);
    expect(pulled.status).toBe(200);
    expect(pulled.body['@odata.context']).toBe(`${base}/$metadata#EntityEvent`);
    const events = pulled.body.value as ReadonlyArray<Record<string, unknown>>;
    expect(events.map(event => event.EntityEventSequence)).toEqual([start + 1, start + 3]);
    expect(pulled.body['@odata.nextLink']).toBeUndefined();

    // Each record is also what the EntityEvent Resource returns to the same client.
    const direct = await call(base, 'GET', `/EntityEvent?$filter=EntityEventSequence eq ${start + 3}`);
    expect(events[1]).toEqual((direct.body.value as ReadonlyArray<Record<string, unknown>>)[0]);

    // Reading did not move the position.
    expect((await call(base, 'GET', entity(key))).body.EntityEventSequence).toBe(start);

    await call(base, 'PATCH', entity(key), { ActiveYN: false });
    const stopped = await call(base, 'GET', `${entity(key)}/EntityEvents`);
    expect(stopped.status).toBe(409);
    expect(targets(stopped)).toEqual(['ActiveYN']);
  });

  it('follows @odata.nextLink until none is returned', async () => {
    const { base } = await serve();
    const start = await latest(base);
    const key = (await call(base, 'POST', SUBSCRIPTIONS, {})).body.EntityEventSubscriptionKey;
    for (let count = 0; count < 101; count += 1) await addOpenHouse(base, 'Active');

    const first = await call(base, 'GET', `${entity(key)}/EntityEvents`);
    expect(first.body.value as ReadonlyArray<unknown>).toHaveLength(100);
    const next = String(first.body['@odata.nextLink']);
    expect(next).toBe(`${base}${entity(key)}/EntityEvents?$skip=100`);
    const second = await (await fetch(next, { headers: jsonHeaders })).json();
    expect((second as { value: ReadonlyArray<Record<string, unknown>> }).value.map(event => event.EntityEventSequence)).toEqual([
      start + 101
    ]);
    expect((second as Record<string, unknown>)['@odata.nextLink']).toBeUndefined();
  });
});

describe('push to a real endpoint (Sections 2.8, 2.9, 2.11 and 2.12)', () => {
  const pushSetup = async (
    settings: Partial<SubscriptionSettings> = {}
  ): Promise<{ readonly run: Running; readonly hook: WebhookReceiver; readonly key: string; readonly start: number }> => {
    const hook = await receiver();
    const run = await serve({ testCallbackOrigins: [hook.origin], ...settings });
    const start = await latest(run.base);
    const created = await call(run.base, 'POST', SUBSCRIPTIONS, { CallbackUrl: hook.url, EntityEventSource: 'OpenHouse Canceled' });
    hook.secrets.unshift(String(created.body.SigningSecret));
    return { run, hook, key: String(created.body.EntityEventSubscriptionKey), start };
  };
  const worker = (run: Running): NonNullable<AppInstance['subscriptions']>['worker'] => {
    if (!run.instance.subscriptions) throw new Error('subscriptions are not on');
    return run.instance.subscriptions.worker;
  };

  it('verifies the endpoint, then delivers a signed batch that the endpoint verifies over the raw body', async () => {
    const { run, hook, key, start } = await pushSetup();
    const started = await call(run.base, 'PATCH', entity(key), { ActiveYN: true });
    expect(started.status).toBe(200);
    expect(started.body.ActiveYN).toBe(true);
    expect(hook.requests.map(request => request.challenge)).toEqual([true]);
    expect(hook.requests[0].verified).toBe(true);
    expect(JSON.parse(hook.requests[0].raw)).toEqual({ '@reso.context': 'urn:reso:metadata:2.0:resource:entityevent', value: [] });

    await addOpenHouse(run.base, 'Canceled');
    await addOpenHouse(run.base, 'Active');
    expect(await worker(run).publish()).toBe(1);
    expect(await worker(run).deliver()).toEqual(['delivered']);

    const delivery = hook.requests[1];
    expect(delivery).toMatchObject({ challenge: false, verified: true, status: 200, path: '/feeds' });
    expect(delivery.headers['content-type']).toBe('application/json');
    expect(delivery.headers.entityeventsource).toBe('OpenHouse Canceled');
    expect(delivery.headers.authorization).toBeUndefined();

    // The three headers, and a signature this test computes from them and the raw body.
    const id = String(delivery.headers[HEADER_ID]);
    const timestamp = Number(delivery.headers[HEADER_TIMESTAMP]);
    expect(id).not.toContain('.');
    expect(Math.abs(timestamp - Date.now() / 1000)).toBeLessThan(300);
    expect(delivery.headers[HEADER_SIGNATURE]).toBe(sign(hook.secrets[0], id, timestamp, delivery.raw));

    const body = JSON.parse(delivery.raw) as { readonly value: ReadonlyArray<Record<string, unknown>> };
    expect(body.value.map(event => [event.EntityEventSequence, event.ResourceName, event.EventTypes])).toEqual([
      [start + 1, 'OpenHouse', ['Canceled']],
      [start + 2, 'OpenHouse', []]
    ]);
    // The event says where to read the record; the record itself is read with the consumer's own authorization.
    const record = await fetch(String(body.value[0].ResourceRecordUrl).replace('http://localhost:8080', run.base), {
      headers: jsonHeaders
    });
    expect(record.status).toBe(200);
    expect(((await record.json()) as Record<string, unknown>).OpenHouseStatus).toBe('Canceled');

    expect((await call(run.base, 'GET', entity(key))).body.EntityEventSequence).toBe(start + 2);
  });

  it('refuses to start when the endpoint does not hold the secret, and delivers nothing', async () => {
    const { run, hook, key } = await pushSetup();
    hook.secrets.splice(0, hook.secrets.length, 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    const refused = await call(run.base, 'PATCH', entity(key), { ActiveYN: true });
    expect(refused.status).toBe(400);
    expect(targets(refused)).toEqual(['CallbackUrl']);
    expect((await call(run.base, 'GET', entity(key))).body.ActiveYN).toBe(false);

    await addOpenHouse(run.base, 'Active');
    expect(await worker(run).publish()).toBe(0);
    expect(hook.requests.filter(request => !request.challenge)).toEqual([]);
  });

  it('refuses a callback on this machine that is not a configured test origin', async () => {
    const hook = await receiver();
    const run = await serve();
    const refused = await call(run.base, 'POST', SUBSCRIPTIONS, { CallbackUrl: hook.url });
    expect(refused.status).toBe(400);
    expect(targets(refused)).toEqual(['CallbackUrl']);
    expect(hook.requests).toEqual([]);
  });

  it('sends the message again when the endpoint rejects it, and stops the subscription on 410', async () => {
    const { run, hook, key, start } = await pushSetup();
    await call(run.base, 'PATCH', entity(key), { ActiveYN: true });
    await addOpenHouse(run.base, 'Active');

    hook.respondWith(503, { 'Retry-After': '120' });
    await worker(run).publish();
    expect(await worker(run).deliver()).toEqual(['retry-scheduled']);
    // Not before the Retry-After: the message is not visible, so nothing is sent.
    expect(await worker(run).deliver()).toEqual([]);
    expect(hook.requests.filter(request => !request.challenge)).toHaveLength(1);
    expect((await call(run.base, 'GET', entity(key))).body.EntityEventSequence).toBe(start);

    // A second subscription whose endpoint answers 410 is stopped.
    const created = await call(run.base, 'POST', SUBSCRIPTIONS, { CallbackUrl: `${hook.origin}/gone`, EntityEventSequence: start });
    hook.secrets.unshift(String(created.body.SigningSecret));
    const gone = String(created.body.EntityEventSubscriptionKey);
    await call(run.base, 'PATCH', entity(gone), { ActiveYN: true });
    hook.respondWith(410);
    await worker(run).publish();
    expect(await worker(run).deliver()).toEqual(['dead-lettered']);
    expect((await call(run.base, 'GET', entity(gone))).body).toMatchObject({ ActiveYN: false, EntityEventSequence: start });
  });

  it('is rejected by the endpoint when the signature does not match, as a consumer rejects it', async () => {
    const { run, hook, key } = await pushSetup({ maxAttempts: 1 });
    await call(run.base, 'PATCH', entity(key), { ActiveYN: true });
    // The endpoint loses the secret after verification: every delivery now fails its check and is answered 401.
    hook.secrets.splice(0, hook.secrets.length, 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    await addOpenHouse(run.base, 'Active');
    await worker(run).publish();
    expect(await worker(run).deliver()).toEqual(['dead-lettered']);
    expect(hook.requests[hook.requests.length - 1]).toMatchObject({ challenge: false, verified: false, status: 401 });
    expect((await call(run.base, 'GET', entity(key))).body.ActiveYN).toBe(false);
  });
});

describe('the settings', () => {
  const settingsWith =
    (overrides: Partial<ServerConfig>): (() => ServerConfig) =>
    () =>
      loadConfig({ dbBackend: 'sqlite', metadataPath: METADATA_PATH, subscriptions: defaultSettings, ...overrides });

  it('needs the EntityEvent Resource to be on', () => {
    expect(settingsWith({ entityEvent: false, entityEventSubscriptions: true })).toThrow(/ENTITY_EVENT=true/);
  });

  const on = { entityEvent: true, entityEventSubscriptions: true };

  it('refuses the development setting on a production instance', () => {
    expect(settingsWith({ ...on, productionInstance: true })).toThrow(/SUBSCRIPTION_DEVELOPMENT.*production instance/);
  });

  it('refuses test-only callback origins unless the development setting is on', () => {
    const origins = { testCallbackOrigins: ['http://127.0.0.1:9000'] };
    expect(settingsWith({ ...on, subscriptions: { ...defaultSettings, ...origins, development: false } })).toThrow(
      /needs SUBSCRIPTION_DEVELOPMENT=true/
    );
    expect(settingsWith({ ...on, subscriptions: { ...defaultSettings, ...origins } })).not.toThrow();
  });

  it.each([
    ['http://10.0.0.5:9000'],
    ['http://example.com'],
    ['https://internal.example.com:8443'],
    ['http://127.0.0.1:9000/path'],
    ['not a url']
  ])('refuses %s as a test-only callback origin: only a loopback origin is accepted', origin => {
    expect(settingsWith({ ...on, subscriptions: { ...defaultSettings, testCallbackOrigins: [origin] } })).toThrow(/only loopback origins/);
  });

  it('accepts IPv4 and IPv6 loopback origins', () => {
    const origins = ['http://127.0.0.1:9000', 'http://127.8.8.8:1', 'http://[::1]:9000'];
    expect(settingsWith({ ...on, subscriptions: { ...defaultSettings, testCallbackOrigins: origins } })).not.toThrow();
  });

  it('refuses to start with authorization off, outside a development server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ref-server-subscriptions-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const start = (development: boolean): Promise<AppInstance> =>
      createApp({
        config: loadConfig({
          dbBackend: 'sqlite',
          sqliteDbPath: join(dir, development ? 'development.db' : 'strict.db'),
          metadataPath: METADATA_PATH,
          ...on,
          compactionIntervalMs: 0,
          subscriptions: { ...defaultSettings, development }
        })
      });
    // AUTH_REQUIRED is not set in the tests, so every caller would be the same client.
    await expect(start(false)).rejects.toThrow(/needs AUTH_REQUIRED=true/);
    const instance = await start(true);
    instance.cleanup();
  });

  it('needs both queue URLs for the SQS queue', () => {
    expect(
      settingsWith({ entityEvent: true, entityEventSubscriptions: true, subscriptions: { ...defaultSettings, queue: 'sqs' } })
    ).toThrow(/SQS_QUEUE_URL/);
  });

  it('is off by default, with the local queue and no test-only origins', () => {
    const config = loadConfig({ dbBackend: 'sqlite', metadataPath: METADATA_PATH });
    expect(config.entityEventSubscriptions).toBe(false);
    expect(config.subscriptions.queue).toBe('local');
    expect(config.subscriptions.testCallbackOrigins).toEqual([]);
    expect(config.subscriptions.development).toBe(false);
    // No key by default: a server that is not given one accepts no subscription with a CallbackUrl.
    expect(config.subscriptions.secretKey).toBeUndefined();
  });
});

describe('a key provider supplied by the host', () => {
  it('protects signing secrets with the provider the host passes, in place of a key from the settings', async () => {
    const { secretKey: _none, ...withoutKey } = defaultSettings;
    const dir = await mkdtemp(join(tmpdir(), 'ref-server-subscriptions-'));
    const sealedWith: string[] = [];
    const key = Buffer.alloc(32, 9);
    const instance = await createApp({
      config: loadConfig({
        dbBackend: 'sqlite',
        sqliteDbPath: join(dir, 'test.db'),
        metadataPath: METADATA_PATH,
        entityEvent: true,
        entityEventSubscriptions: true,
        compactionIntervalMs: 0,
        subscriptions: withoutKey
      }),
      subscriptionKeyProvider: {
        forEncryption: async () => {
          sealedWith.push('host-key');
          return { keyId: 'host-key', key };
        },
        forDecryption: async () => key
      }
    });
    cleanups.push(async () => {
      instance.cleanup();
      await rm(dir, { recursive: true, force: true });
    });
    expect(instance.subscriptions?.protectsSecrets).toBe(true);
    const created = await instance.subscriptions?.service.create({ id: 'a', admin: false }, { CallbackUrl: 'https://93.184.215.14/feeds' });
    expect(created?.ok).toBe(true);
    expect(sealedWith).toEqual(['host-key']);
  });
});
