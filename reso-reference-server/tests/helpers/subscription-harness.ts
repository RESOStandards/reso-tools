/**
 * A subscription setup for tests: the real rules, store, queue and delivery worker on an in-memory SQLite database,
 * with a clock the test moves and an endpoint the test scripts. Nothing here opens a socket.
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { SubscriptionSettings } from '../../src/config.js';
import type { DataAccessLayer, ResourceContext } from '../../src/db/data-access.js';
import { createEntityEventDal, defaultEventTypes } from '../../src/db/entity-event-dal.js';
import { createSqliteEntityEventWriter } from '../../src/db/entity-event-writers.js';
import { createSqliteDal } from '../../src/db/sqlite-dal.js';
import { createSqliteDb } from '../../src/db/sqlite-pool.js';
import { generateSqliteSchema } from '../../src/db/sqlite-schema-generator.js';
import { getFieldsForResource, getKeyFieldForResource, loadMetadata } from '../../src/metadata/loader.js';
import type { OutboundRequest, OutboundResponse } from '../../src/subscriptions/http-poster.js';
import { type Subscriptions, createSubscriptions } from '../../src/subscriptions/index.js';
import { type LocalQueue, createLocalQueue } from '../../src/subscriptions/local-queue.js';
import {
  ENTITY_EVENT,
  SUBSCRIPTION_KEY,
  SUBSCRIPTION_RESOURCE,
  SUBSCRIPTION_STORED_FIELDS,
  withEventTypes
} from '../../src/subscriptions/metadata.js';
import type { Caller } from '../../src/subscriptions/service.js';
import {
  HEADER_CHALLENGE,
  HEADER_CHALLENGE_RESPONSE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  challengeResponse,
  verify
} from '../../src/subscriptions/signing.js';

export const METADATA_PATH = resolve(import.meta.dirname, '../../server-metadata.json');

/** 2026-12-03T16:00:00Z, the instant of the examples in RCP-49. */
export const START_MS = 1_796_313_600_000;

export const defaultSettings: SubscriptionSettings = {
  queue: 'local',
  sqsRegion: 'us-east-1',
  runWorker: false,
  maxAttempts: 4,
  retryBaseSeconds: 5,
  retryMaxSeconds: 3600,
  requestTimeoutMs: 15000,
  batchSize: 25,
  secretOverlapSeconds: 3600,
  pollSeconds: 2,
  // A key for tests only: 32 bytes of zeros would do, these are the bytes 0 to 31.
  secretKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
  previousSecretKeys: {},
  development: true,
  testCallbackOrigins: []
};

/** A request the scripted endpoint received, with what its signature check found. */
export interface Received {
  readonly request: OutboundRequest;
  readonly atMs: number;
  readonly challenge: string | undefined;
  /** The parsed body. */
  readonly body: { readonly '@reso.context': string; readonly value: ReadonlyArray<Readonly<Record<string, unknown>>> };
  /** Whether a `v1` signature in the request verifies with a secret the endpoint holds, at the time it arrived. */
  readonly verified: boolean;
}

/** How the scripted endpoint answers a delivery. Returning undefined answers 200. */
export type Script = (received: Received) => OutboundResponse | Error | undefined | Promise<OutboundResponse | Error | undefined>;

export interface Harness {
  readonly subscriptions: Subscriptions;
  readonly dal: DataAccessLayer;
  /** The resource context of the EntityEvent Resource, for reading the log directly. */
  readonly eventContext: ResourceContext;
  readonly queue: LocalQueue;
  readonly deadLetter: LocalQueue;
  readonly now: () => number;
  readonly advance: (seconds: number) => void;
  /** Every request sent to an endpoint, challenges included. */
  readonly received: ReadonlyArray<Received>;
  /** The deliveries: requests that carry no challenge. */
  readonly deliveries: () => ReadonlyArray<Received>;
  /** The secrets the endpoint holds. A test adds the secret a create or an update returned. */
  readonly endpointSecrets: string[];
  /** Sets how the endpoint answers deliveries from now on. */
  readonly answer: (script: Script) => void;
  /** Sets how the endpoint answers the challenge: correctly, wrongly, not at all, or with a failure. */
  readonly answerChallenge: (mode: 'correct' | 'wrong' | 'no-header' | 'redirect' | 'error') => void;
  /** Work to do while the endpoint holds a challenge unanswered: what else happens during an update. */
  readonly whileChallenged: (work: () => Promise<void>) => void;
  /** Writes an OpenHouse record, which writes an event. `Canceled` gives the event that event type. */
  readonly addOpenHouse: (status?: string) => Promise<string>;
  /** Writes a Member record: an event of another resource, with no event type. */
  readonly addMember: () => Promise<string>;
  readonly latestSequence: () => Promise<number>;
  /** The database, for a test that looks at what is stored. */
  readonly db: ReturnType<typeof createSqliteDb>;
  readonly close: () => void;
}

export const alice: Caller = { id: 'alice', admin: false };
export const bob: Caller = { id: 'bob', admin: false };
export const admin: Caller = { id: 'the-admin', admin: true };

/** `exact`, when given, is used as the settings as they are, in place of the defaults: for a test that leaves one out. */
export const createHarness = async (settings: Partial<SubscriptionSettings> = {}, exact?: SubscriptionSettings): Promise<Harness> => {
  const metadata = withEventTypes(await loadMetadata(METADATA_PATH));
  const context = (resource: string): ResourceContext => ({
    resource,
    keyField: getKeyFieldForResource(resource),
    fields: getFieldsForResource(metadata, resource),
    navigationBindings: []
  });
  const eventContext = context(ENTITY_EVENT);
  const openHouse = context('OpenHouse');
  const member = context('Member');

  const listeners: Array<() => void> = [];
  const db = createSqliteDb(':memory:');
  const ddl = generateSqliteSchema([
    ...[eventContext, openHouse, member].map(ctx => ({ resourceName: ctx.resource, keyField: ctx.keyField, fields: ctx.fields })),
    { resourceName: SUBSCRIPTION_RESOURCE, keyField: SUBSCRIPTION_KEY, fields: SUBSCRIPTION_STORED_FIELDS }
  ]);
  for (const statement of ddl) db.exec(statement);

  const dal = createEntityEventDal(createSqliteDal(db), createSqliteEntityEventWriter(db), {
    baseUrl: 'https://api.reso.org',
    includeResourceRecordUrl: true,
    eventTypes: defaultEventTypes,
    // A new event wakes the delivery loop, as in the server.
    onEvent: () => {
      for (const heard of listeners) heard();
    }
  });

  // The clock, the endpoint's script and its inbox are the harness's own state, changed only through its methods.
  let at = START_MS;
  let script: Script = () => undefined;
  let duringChallenge: () => Promise<void> = async () => undefined;
  let challengeMode: 'correct' | 'wrong' | 'no-header' | 'redirect' | 'error' = 'correct';
  const received: Received[] = [];
  const endpointSecrets: string[] = [];
  const now = (): number => at;

  const post = async (request: OutboundRequest): Promise<OutboundResponse> => {
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const entry: Received = {
      request,
      atMs: at,
      challenge: headers[HEADER_CHALLENGE],
      body: JSON.parse(request.body) as Received['body'],
      verified: verify({ secrets: endpointSecrets, headers, body: request.body, nowSeconds: Math.floor(at / 1000) }).ok
    };
    received.push(entry);
    if (entry.challenge !== undefined) {
      await duringChallenge();
      if (challengeMode === 'error') throw new Error('connect ECONNREFUSED');
      if (challengeMode === 'redirect') return { status: 307, headers: { location: 'https://elsewhere.example.com/' } };
      if (challengeMode === 'no-header') return { status: 204, headers: {} };
      const response =
        challengeMode === 'wrong'
          ? `v1,${Buffer.from('wrong').toString('base64')}`
          : challengeResponse(endpointSecrets[0], entry.challenge);
      return { status: 204, headers: { [HEADER_CHALLENGE_RESPONSE]: response } };
    }
    const answer = await script(entry);
    if (answer instanceof Error) throw answer;
    return answer ?? { status: 200, headers: {} };
  };

  const queue = createLocalQueue({ now });
  const deadLetter = createLocalQueue({ now });
  const subscriptions = await createSubscriptions({
    dal,
    eventContext,
    settings: exact ?? { ...defaultSettings, ...settings },
    auth: { adminToken: 'admin-token', writeToken: 'write-token', readToken: 'read-token', authRequired: false },
    baseUrlOverride: 'https://api.reso.org',
    metadataVersion: metadata.version,
    now,
    resolve: async () => ['93.184.215.14'],
    post,
    queue,
    deadLetter
  });

  listeners.push(subscriptions.notify);

  const add = async (ctx: ResourceContext, fields: Readonly<Record<string, unknown>>): Promise<string> => {
    const key = randomUUID();
    await dal.insert(ctx, { [ctx.keyField]: key, ModificationTimestamp: new Date(at).toISOString(), ...fields });
    return key;
  };

  return {
    subscriptions,
    dal,
    eventContext,
    queue,
    deadLetter,
    now,
    advance: seconds => {
      at += seconds * 1000;
    },
    received,
    deliveries: () => received.filter(entry => entry.challenge === undefined),
    endpointSecrets,
    answer: next => {
      script = next;
    },
    answerChallenge: mode => {
      challengeMode = mode;
    },
    whileChallenged: work => {
      duringChallenge = work;
    },
    addOpenHouse: (status = 'Active') => add(openHouse, { OpenHouseStatus: status }),
    addMember: () => add(member, { MemberFirstName: 'Test' }),
    latestSequence: async () => {
      const latest = await dal.queryCollection(eventContext, { $orderby: 'EntityEventSequence desc', $top: 1 });
      return Number(latest.value[0]?.EntityEventSequence ?? 0);
    },
    db,
    close: () => {
      void subscriptions.stop();
      if (db.open) db.close();
    }
  };
};

/** The sequences in a delivery or a pull, in the order they arrived. */
export const sequencesOf = (events: ReadonlyArray<Readonly<Record<string, unknown>>>): ReadonlyArray<number> =>
  events.map(event => Number(event.EntityEventSequence));

/** The `webhook-timestamp` of a request, as a number. */
export const timestampOf = (entry: Received): number => Number(entry.request.headers[HEADER_TIMESTAMP]);

/** The `webhook-signature` values of a request. */
export const signaturesOf = (entry: Received): ReadonlyArray<string> => entry.request.headers[HEADER_SIGNATURE].split(' ');
