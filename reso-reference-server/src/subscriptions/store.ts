/**
 * Where subscriptions are kept. The store is an interface so the rules in `service.ts` and the delivery worker do not
 * know which database is behind it; the one implementation here writes through the server's data access layer, so a
 * subscription is stored in whichever backend the server runs on (PostgreSQL, MongoDB or SQLite).
 *
 * Every change goes through `change`, which reads the subscription, lets the caller decide from what it reads and
 * writes the decision, all without another change to the same subscription coming in between. That is what closes
 * the lost updates: a consumer's update and the worker's "delivered" cannot overwrite each other, because each
 * decides from the record as it is at that moment. The exclusion is within this process; a deployment with several
 * server processes needs the same guarantee from its database (a conditional write on the version).
 */

import type { DataAccessLayer, EntityRecord, ResourceContext } from '../db/data-access.js';
import { SUBSCRIPTION_KEY, SUBSCRIPTION_RESOURCE, SUBSCRIPTION_STORED_FIELDS } from './metadata.js';

/** A subscription as the server holds it: the fields a client sees, and the state it never sees. */
export interface Subscription {
  readonly key: string;
  /** The `$filter` expression over the EntityEvent Resource, or null for every event. */
  readonly filter: string | null;
  /** The position: the EntityEventSequence of the last event received through the subscription. */
  readonly sequence: number;
  readonly callbackUrl: string | null;
  /** The consumer's label, sent in the `EntityEventSource` header. */
  readonly source: string | null;
  readonly active: boolean;
  readonly modified: string;
  /** Goes up by one with every change of any kind. The ETag is made from it. */
  readonly version: number;
  /** The client the subscription belongs to. */
  readonly owner: string;
  /** The signing secret, encrypted (see secret-cipher.ts). Never the secret itself. */
  readonly secret: string | null;
  /** The secret that was replaced, encrypted, kept until `previousSecretExpires` so deliveries are signed with both. */
  readonly previousSecret: string | null;
  readonly previousSecretExpires: string | null;
  /** The CallbackUrl that last passed endpoint verification. Deliveries go only to this URL. */
  readonly verifiedUrl: string | null;
  /** The identifier of the one message on its way to the endpoint, if any. Only that message is ever sent. */
  readonly pendingMessage: string | null;
  /** The time a `Retry-After` from the endpoint asks the producer to wait until. Nothing is sent before it. */
  readonly retryNotBefore: string | null;
}

export type SubscriptionChanges = Partial<Omit<Subscription, 'key' | 'owner' | 'version'>>;

/** What a caller of `change` decides from the subscription as it is now: fields to write, or nothing. */
export type Decision = SubscriptionChanges | undefined;

export interface Changed {
  /** The subscription as `decide` saw it, or undefined when it does not exist. */
  readonly before: Subscription | undefined;
  /** The subscription after the write, or undefined when nothing was written. */
  readonly after: Subscription | undefined;
}

export interface SubscriptionStore {
  readonly get: (key: string) => Promise<Subscription | undefined>;
  readonly list: () => Promise<ReadonlyArray<Subscription>>;
  readonly insert: (subscription: Omit<Subscription, 'version'>) => Promise<Subscription>;
  /**
   * Reads the subscription, asks `decide` what to write and writes it, with no other change to the same subscription
   * in between. `decide` returns undefined to write nothing. Every write raises the version by one.
   */
  readonly change: (key: string, decide: (current: Subscription) => Decision) => Promise<Changed>;
  /** Removes the subscription when `allow` agrees, with no other change in between. Returns what it saw and whether it removed. */
  readonly remove: (
    key: string,
    allow?: (current: Subscription) => boolean
  ) => Promise<{ readonly before: Subscription | undefined; readonly removed: boolean }>;
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const fromRecord = (record: EntityRecord): Subscription => ({
  key: String(record[SUBSCRIPTION_KEY]),
  filter: textOrNull(record.EntityEventFilter),
  sequence: Number(record.EntityEventSequence ?? 0),
  callbackUrl: textOrNull(record.CallbackUrl),
  source: textOrNull(record.EntityEventSource),
  active: record.ActiveYN === true,
  modified:
    record.ModificationTimestamp instanceof Date ? record.ModificationTimestamp.toISOString() : String(record.ModificationTimestamp),
  version: Number(record.SubscriptionVersion ?? 0),
  owner: String(record.SubscriptionOwner),
  secret: textOrNull(record.SubscriptionSecret),
  previousSecret: textOrNull(record.SubscriptionPreviousSecret),
  previousSecretExpires: textOrNull(record.SubscriptionPreviousSecretExpires),
  verifiedUrl: textOrNull(record.SubscriptionVerifiedUrl),
  pendingMessage: textOrNull(record.SubscriptionPendingMessage),
  retryNotBefore: textOrNull(record.SubscriptionRetryNotBefore)
});

/** Field names in storage, by property of `Subscription`. */
const COLUMNS: Readonly<Record<keyof Omit<Subscription, 'key'>, string>> = {
  filter: 'EntityEventFilter',
  sequence: 'EntityEventSequence',
  callbackUrl: 'CallbackUrl',
  source: 'EntityEventSource',
  active: 'ActiveYN',
  modified: 'ModificationTimestamp',
  version: 'SubscriptionVersion',
  owner: 'SubscriptionOwner',
  secret: 'SubscriptionSecret',
  previousSecret: 'SubscriptionPreviousSecret',
  previousSecretExpires: 'SubscriptionPreviousSecretExpires',
  verifiedUrl: 'SubscriptionVerifiedUrl',
  pendingMessage: 'SubscriptionPendingMessage',
  retryNotBefore: 'SubscriptionRetryNotBefore'
};

const isColumn = (property: string): property is keyof typeof COLUMNS => Object.hasOwn(COLUMNS, property);

const toColumns = (values: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(values).flatMap(([property, value]) => (isColumn(property) ? [[COLUMNS[property], value]] : [])));

/** The resource context the store reads and writes with. */
export const subscriptionStorageContext: ResourceContext = {
  resource: SUBSCRIPTION_RESOURCE,
  keyField: SUBSCRIPTION_KEY,
  fields: SUBSCRIPTION_STORED_FIELDS,
  navigationBindings: []
};

/** How many subscriptions one read of the store asks for. */
const PAGE = 500;

/** A subscription store on the server's data access layer. */
export const createDalSubscriptionStore = (dal: DataAccessLayer): SubscriptionStore => {
  const ctx = subscriptionStorageContext;
  // One chain of work per subscription key: each change waits for the one before it. Scoped to this store.
  const chains = new Map<string, Promise<unknown>>();

  /** Runs `work` after every earlier piece of work on the same key has finished, whether it succeeded or not. */
  const inTurn = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (chains.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return run;
  };

  const read = async (key: string): Promise<Subscription | undefined> => {
    const record = await dal.readByKey(ctx, key);
    return record ? fromRecord(record) : undefined;
  };

  const page = async (skip: number): Promise<ReadonlyArray<Subscription>> => {
    const result = await dal.queryCollection(ctx, { $orderby: `${SUBSCRIPTION_KEY} asc`, $top: PAGE, ...(skip > 0 && { $skip: skip }) });
    const found = result.value.map(fromRecord);
    return found.length < PAGE ? found : [...found, ...(await page(skip + PAGE))];
  };

  return {
    get: read,
    list: () => page(0),
    insert: async subscription =>
      fromRecord(await dal.insert(ctx, { [SUBSCRIPTION_KEY]: subscription.key, ...toColumns({ ...subscription, version: 1 }) })),
    change: (key, decide) =>
      inTurn(key, async () => {
        const before = await read(key);
        if (before === undefined) return { before, after: undefined };
        const changes = decide(before);
        if (changes === undefined) return { before, after: undefined };
        const record = await dal.update(ctx, key, toColumns({ ...changes, version: before.version + 1 }));
        return { before, after: record ? fromRecord(record) : undefined };
      }),
    remove: (key, allow) =>
      inTurn(key, async () => {
        const before = await read(key);
        if (before === undefined || (allow !== undefined && !allow(before))) return { before, removed: false };
        return { before, removed: await dal.deleteByKey(ctx, key) };
      })
  };
};
