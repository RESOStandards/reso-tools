/**
 * Where subscriptions are kept. The store is an interface so the rules in `service.ts` and the delivery worker do not
 * know which database is behind it; the one implementation here writes through the server's data access layer, so a
 * subscription is stored in whichever backend the server runs on (PostgreSQL, MongoDB or SQLite).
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
  readonly credentialId: string | null;
  /** The consumer's label, sent in the `EntityEventSource` header. */
  readonly source: string | null;
  readonly active: boolean;
  readonly modified: string;
  /** The client the subscription belongs to. */
  readonly owner: string;
  readonly secret: string | null;
  /** The secret that was replaced, kept until `previousSecretExpires` so deliveries are signed with both. */
  readonly previousSecret: string | null;
  readonly previousSecretExpires: string | null;
  /** The CallbackUrl that last passed endpoint verification. Deliveries go only to this URL. */
  readonly verifiedUrl: string | null;
  /** The identifier of the message on its way to the endpoint, if any. One message per subscription at a time. */
  readonly pendingMessage: string | null;
}

export type SubscriptionChanges = Partial<Omit<Subscription, 'key' | 'owner'>>;

export interface SubscriptionStore {
  readonly get: (key: string) => Promise<Subscription | undefined>;
  readonly list: () => Promise<ReadonlyArray<Subscription>>;
  readonly insert: (subscription: Subscription) => Promise<Subscription>;
  /** Applies the changes and returns the subscription, or undefined when it no longer exists. */
  readonly update: (key: string, changes: SubscriptionChanges) => Promise<Subscription | undefined>;
  readonly remove: (key: string) => Promise<boolean>;
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const fromRecord = (record: EntityRecord): Subscription => ({
  key: String(record[SUBSCRIPTION_KEY]),
  filter: textOrNull(record.EntityEventFilter),
  sequence: Number(record.EntityEventSequence ?? 0),
  callbackUrl: textOrNull(record.CallbackUrl),
  credentialId: textOrNull(record.CallbackCredentialId),
  source: textOrNull(record.EntityEventSource),
  active: record.ActiveYN === true,
  modified:
    record.ModificationTimestamp instanceof Date ? record.ModificationTimestamp.toISOString() : String(record.ModificationTimestamp),
  owner: String(record.SubscriptionOwner),
  secret: textOrNull(record.SubscriptionSecret),
  previousSecret: textOrNull(record.SubscriptionPreviousSecret),
  previousSecretExpires: textOrNull(record.SubscriptionPreviousSecretExpires),
  verifiedUrl: textOrNull(record.SubscriptionVerifiedUrl),
  pendingMessage: textOrNull(record.SubscriptionPendingMessage)
});

/** Field names in storage, by property of `Subscription`. */
const COLUMNS: Readonly<Record<keyof Omit<Subscription, 'key'>, string>> = {
  filter: 'EntityEventFilter',
  sequence: 'EntityEventSequence',
  callbackUrl: 'CallbackUrl',
  credentialId: 'CallbackCredentialId',
  source: 'EntityEventSource',
  active: 'ActiveYN',
  modified: 'ModificationTimestamp',
  owner: 'SubscriptionOwner',
  secret: 'SubscriptionSecret',
  previousSecret: 'SubscriptionPreviousSecret',
  previousSecretExpires: 'SubscriptionPreviousSecretExpires',
  verifiedUrl: 'SubscriptionVerifiedUrl',
  pendingMessage: 'SubscriptionPendingMessage'
};

const toColumns = (values: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([property]) => property in COLUMNS)
      .map(([property, value]) => [COLUMNS[property as keyof typeof COLUMNS], value])
  );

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

  const page = async (skip: number): Promise<ReadonlyArray<Subscription>> => {
    const result = await dal.queryCollection(ctx, { $orderby: `${SUBSCRIPTION_KEY} asc`, $top: PAGE, ...(skip > 0 && { $skip: skip }) });
    const found = result.value.map(fromRecord);
    return found.length < PAGE ? found : [...found, ...(await page(skip + PAGE))];
  };

  return {
    get: async key => {
      const record = await dal.readByKey(ctx, key);
      return record ? fromRecord(record) : undefined;
    },
    list: () => page(0),
    insert: async subscription =>
      fromRecord(await dal.insert(ctx, { [SUBSCRIPTION_KEY]: subscription.key, ...toColumns({ ...subscription }) })),
    update: async (key, changes) => {
      const record = await dal.update(ctx, key, toColumns(changes));
      return record ? fromRecord(record) : undefined;
    },
    remove: key => dal.deleteByKey(ctx, key)
  };
};
