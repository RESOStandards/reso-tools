/**
 * EntityEvent DAL decorator — wraps a DataAccessLayer to automatically capture
 * insert, update, and delete operations as EntityEvent records.
 *
 * The decorator is backend-agnostic. Each database backend provides its own
 * EntityEventWriter that handles sequence generation and persistence.
 */

import { formatKeyLiteral, keyTypeOf } from '../metadata/keys.js';
import type { DataAccessLayer, EntityRecord, ResourceContext, SingleResult } from './data-access.js';

/** Writes a single EntityEvent record to the underlying store. */
export interface EntityEventWriter {
  /**
   * `eventTypes` is given only when the server serves the `EventTypes` field (RCP-49, Section 2.2); the writer then
   * stores it with the event, an empty list included.
   */
  readonly writeEvent: (
    resourceName: string,
    resourceRecordKey: string,
    resourceRecordUrl?: string,
    eventTypes?: ReadonlyArray<string>
  ) => Promise<void>;
}

/** What happened to a record, as the classifier of event types sees it. */
export interface RecordChange {
  readonly action: 'create' | 'update' | 'delete';
  readonly resourceName: string;
  /**
   * The key of the record. A delete carries no body, so this is what a deployment's classifier has to go on when it
   * names why a record was removed (`Delete Compliance`, `Delete Fraud`).
   */
  readonly resourceRecordKey: string;
  /** The fields the request set. Empty for a delete. */
  readonly changes: Readonly<Record<string, unknown>>;
}

/** Decides the `EventTypes` of the event a change produces. */
export type EventTypeClassifier = (change: RecordChange) => ReadonlyArray<string>;

/**
 * The reference server's classifier: an event is `Canceled` when the request set a status field to `Canceled`
 * (OpenHouseStatus, StandardStatus and the like). It names no other type: why a record was deleted is not something
 * a request tells this server, so `Delete Compliance` and `Delete Fraud` are for a deployment's own classifier.
 */
export const defaultEventTypes: EventTypeClassifier = change =>
  change.action !== 'delete' && Object.entries(change.changes).some(([name, value]) => name.endsWith('Status') && value === 'Canceled')
    ? ['Canceled']
    : [];

/**
 * A deployment's own event types (RCP-49): `EntityEventTypes` is open, so a provider may name kinds of event the
 * standard does not. `classify` names the types of each change; `values` are the local values it may name, which the
 * server advertises in the lookup.
 */
export interface LocalEventTypes {
  readonly classify: EventTypeClassifier;
  readonly values: ReadonlyArray<string>;
}

/**
 * The reference server's classifier with a deployment's own added: the types either names, once each. Only standard
 * values and the declared local ones are kept, so the log never carries a value the lookup does not advertise.
 */
export const withLocalEventTypes = (local: LocalEventTypes | undefined, standardValues: ReadonlyArray<string>): EventTypeClassifier => {
  if (local === undefined) return defaultEventTypes;
  const allowed = new Set([...standardValues, ...local.values]);
  return change => [...new Set([...defaultEventTypes(change), ...local.classify(change)])].filter(type => allowed.has(type));
};

/** Configuration for the EntityEvent DAL decorator. */
export interface EntityEventConfig {
  readonly baseUrl: string;
  readonly includeResourceRecordUrl: boolean;
  /** When set, the server serves `EventTypes` and every event is written with the types this returns. */
  readonly eventTypes?: EventTypeClassifier;
  /** Called after an event is written, so whoever delivers events can look for it without polling on a timer. */
  readonly onEvent?: () => void;
}

/**
 * Resources whose writes are not events: the log itself, and subscriptions to it. A subscription is a consumer's own
 * setting, and the producer moves its position at every delivery, so logging it would make every delivery an event.
 */
const UNLOGGED_RESOURCES: ReadonlySet<string> = new Set(['EntityEvent', 'EntityEventSubscription']);

/**
 * Builds a ResourceRecordUrl for a record. The key is a literal of the key property's Edm type: a numeric key is
 * bare, a string key is in single quotes with any single quote inside it doubled.
 */
const buildResourceRecordUrl = (baseUrl: string, ctx: ResourceContext, key: string): string =>
  `${baseUrl}/${ctx.resource}(${encodeURIComponent(formatKeyLiteral(key, keyTypeOf(ctx)))})`;

/**
 * Wraps a DataAccessLayer to automatically write EntityEvent records after
 * successful insert, update, and delete operations.
 *
 * - Skips EntityEvent writes for the EntityEvent resource itself (no recursion) and for EntityEventSubscription.
 * - Read operations (queryCollection, readByKey) pass through unchanged.
 * - Only writes an event when the underlying operation succeeds.
 */
export const createEntityEventDal = (inner: DataAccessLayer, writer: EntityEventWriter, config: EntityEventConfig): DataAccessLayer => {
  const maybeWriteEvent = async (
    ctx: ResourceContext,
    key: string,
    action: RecordChange['action'],
    changes: Readonly<Record<string, unknown>>
  ): Promise<void> => {
    const resourceName = ctx.resource;
    const url = config.includeResourceRecordUrl ? buildResourceRecordUrl(config.baseUrl, ctx, key) : undefined;
    if (config.eventTypes === undefined) await writer.writeEvent(resourceName, key, url);
    else await writer.writeEvent(resourceName, key, url, config.eventTypes({ action, resourceName, resourceRecordKey: key, changes }));
    config.onEvent?.();
  };

  return {
    queryCollection: inner.queryCollection,

    readByKey: inner.readByKey,

    insert: async (ctx: ResourceContext, record: Readonly<Record<string, unknown>>): Promise<EntityRecord> => {
      const result = await inner.insert(ctx, record);
      if (!UNLOGGED_RESOURCES.has(ctx.resource)) {
        const key = String(result[ctx.keyField] ?? '');
        await maybeWriteEvent(ctx, key, 'create', record);
      }
      return result;
    },

    update: async (ctx: ResourceContext, keyValue: string, updates: Readonly<Record<string, unknown>>): Promise<SingleResult> => {
      const result = await inner.update(ctx, keyValue, updates);
      if (result !== undefined && !UNLOGGED_RESOURCES.has(ctx.resource)) {
        await maybeWriteEvent(ctx, keyValue, 'update', updates);
      }
      return result;
    },

    deleteByKey: async (ctx: ResourceContext, keyValue: string): Promise<boolean> => {
      const deleted = await inner.deleteByKey(ctx, keyValue);
      if (deleted && !UNLOGGED_RESOURCES.has(ctx.resource)) {
        await maybeWriteEvent(ctx, keyValue, 'delete', {});
      }
      return deleted;
    },

    truncateResource: inner.truncateResource
  };
};
