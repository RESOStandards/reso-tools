/**
 * The merge audit: reconciles the records a store holds for a model with what the server serves now, without reading
 * every record.
 *
 * 1. Count both sides over a range of the key: the store with `countKeys`, the server with `$count` and a range
 *    filter.
 * 2. A range whose counts agree is taken as agreeing. A range whose counts differ is split at the middle key held, and
 *    each half is counted again.
 * 3. A range small enough on both sides (a leaf) is compared key by key: the server lists its keys in the range.
 * 4. A key the server lists that the store does not hold is fetched and held, with an upsert event. A key the store
 *    holds that the server did not list is looked up by key, in batches and then alone; only a lookup of the key alone
 *    that finds nothing removes the record, with a delete event.
 *
 * A delete is written only for a record the server was asked for by its key alone and did not return, so no ordering,
 * paging or listing problem on the server can remove a record it still serves; at worst the audit misses a change.
 *
 * Counts that agree are not proof, for two reasons:
 * - A record added and another removed in the same range cancel out. The counts are exact only when every record the
 *   server serves in scope is already held, as it is right after a catch-up walk: then the only difference left is a
 *   removal, and a range holds a removal exactly when its counts differ.
 * - Ranges compare only when both sides order keys alike. A server whose database collation orders strings differently
 *   (letter case, punctuation) puts keys in other ranges, and a range can balance with a removal in it.
 *
 * So the default `method` is `counts` only for a numeric key, whose order is not in doubt, and `keys` (compare every
 * key) otherwise. With `counts`, a leaf that shows the two sides place keys in different ranges (a listing out of the
 * client's order, or a record the listing left out that a lookup found) stops the splitting, and the audit compares
 * every key (`rangeMismatch`). A mismatch no leaf shows cannot be caught this way: choose `counts` for a string key only
 * when the server orders strings by code unit, and run a catch-up walk first.
 *
 * Each leaf is one batch. The audit holds no position: run again, it finds nothing left to do.
 */

import { type LiteralValue, formatLiteral } from '@reso-standards/odata-expression-parser';
import { viewOpsFor } from '../engine/run.js';
import { type JsonRecord, type JsonValue, contentHash, hasKey, recordKeyOf } from '../identity/record-identity.js';
import type { EngineModel, ModelDef } from '../model/types.js';
import type { HttpClient } from '../sources/http.js';
import { nextLinkOf, onServiceOrigin, queryString, recordsOf, serverCount } from '../sources/walks.js';
import { observeOps } from '../state/protocol.js';
import { compareKeyValues } from '../state/state-core.js';
import type { KeyRange, StateStore, StoreOp, StoredRecord } from '../state/types.js';

export const DEFAULT_LEAF_SIZE = 500;
export const DEFAULT_AUDIT_PAGE_SIZE = 1000;
export const DEFAULT_LOOKUP_SIZE = 20;
/** Splits deeper than this are compared key by key: a guard against a server whose counts never agree. */
const MAX_DEPTH = 48;

export interface AuditOptions {
  readonly engine: EngineModel;
  readonly http: HttpClient;
  readonly serviceRoot: string;
  readonly store: StateStore;
  /** The model to audit. Its key must be a single field. */
  readonly model: string;
  /**
   * The filter the model was replicated with, so both sides cover the same records. A held record the filter no longer
   * matches is no longer visible to this client, and is removed.
   */
  readonly filter?: string;
  /** A range with at most this many records on each side is compared key by key. */
  readonly leafSize?: number;
  /** Keys per page when a leaf lists the server's keys. */
  readonly pageSize?: number;
  /** Keys per lookup by key. */
  readonly lookupSize?: number;
  /**
   * `counts`: count ranges, and compare keys only where the counts differ. `keys`: compare every key. Default: `counts`
   * for a numeric key, `keys` otherwise.
   */
  readonly method?: AuditMethod;
  /** A label for the credential the audit reads with, never the credential: part of the model's view. */
  readonly credentialLabel?: string;
  readonly now?: () => string;
}

export type AuditEvent =
  | {
      readonly type: 'range';
      readonly range: KeyRange;
      readonly depth: number;
      readonly held: number;
      /** Undefined when the server does not answer `$count`. */
      readonly served: number | undefined;
    }
  | {
      readonly type: 'leaf';
      readonly range: KeyRange;
      readonly depth: number;
      readonly listed: number;
      readonly added: number;
      readonly removed: number;
      readonly kept: number;
    }
  | {
      /** A leaf showed the two sides place keys in different ranges: the audit compares every key instead. */
      readonly type: 'range-mismatch';
      readonly range: KeyRange;
      readonly depth: number;
    };

export type AuditStatus = 'complete' | 'failed' | 'not-auditable';

export type AuditMethod = 'counts' | 'keys';

/** Key types whose order both sides agree on. */
const NUMERIC_TYPES: ReadonlySet<string> = new Set([
  'Edm.Byte',
  'Edm.SByte',
  'Edm.Int16',
  'Edm.Int32',
  'Edm.Int64',
  'Edm.Decimal',
  'Edm.Double',
  'Edm.Single'
]);

export interface AuditResult {
  readonly model: string;
  readonly status: AuditStatus;
  /** How agreement was judged in the end: `keys` when asked for, or after a range mismatch. */
  readonly method: AuditMethod;
  /** A leaf showed the server places keys in other ranges than the client (another order, or a lagging listing). */
  readonly rangeMismatch: boolean;
  readonly ranges: number;
  readonly leaves: number;
  /** Records the server serves that the store did not hold: fetched and held. */
  readonly added: number;
  /** Records the store held that a lookup of their key alone did not find: removed. */
  readonly removed: number;
  /** Records the store held outside the server's listing of their range that a lookup by key found: kept. */
  readonly kept: number;
  readonly requests: number;
  readonly error?: string;
}

/** A key value as JSON carries it. */
type KeyValue = string | number | boolean;

const isKeyValue = (value: JsonValue | undefined): value is KeyValue =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const defined = <T>(value: T | undefined): value is T => value !== undefined;

const chunksOf = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

/** Audits one model, yielding each range and leaf, and returns what it did. */
export async function* mergeAudit(options: AuditOptions): AsyncGenerator<AuditEvent, AuditResult> {
  const { engine, store, serviceRoot } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const leafSize = options.leafSize ?? DEFAULT_LEAF_SIZE;
  const pageSize = options.pageSize ?? DEFAULT_AUDIT_PAGE_SIZE;
  const lookupSize = options.lookupSize ?? DEFAULT_LOOKUP_SIZE;
  // Local to the audit: what it has done, and how many requests it made.
  const tally = { ranges: 0, leaves: 0, added: 0, removed: 0, kept: 0, requests: 0 };
  const seen = { rangeMismatch: false, method: options.method };
  const http: HttpClient = {
    getJson: (url, headers) => {
      tally.requests += 1;
      return options.http.getJson(url, headers);
    }
  };
  const result = (status: AuditStatus, error?: string): AuditResult => ({
    model: options.model,
    status,
    method: seen.rangeMismatch ? 'keys' : (seen.method ?? 'keys'),
    rangeMismatch: seen.rangeMismatch,
    ...tally,
    ...(error === undefined ? {} : { error })
  });

  const declared: ModelDef | undefined = engine.models.get(options.model);
  if (declared === undefined) return result('not-auditable', `The metadata does not declare ${options.model}.`);
  const model = declared;
  const [keyField] = model.keyFields;
  if (model.keyFields.length !== 1 || keyField === undefined)
    return result('not-auditable', `The audit needs a single-field key; ${model.name} has ${model.keyFields.length}.`);
  const keyType = model.fields.get(keyField)?.type ?? 'Edm.String';
  seen.method = options.method ?? (NUMERIC_TYPES.has(keyType) ? 'counts' : 'keys');
  const literal = (value: LiteralValue): string => formatLiteral(value, keyType);
  const idOf = (value: KeyValue): string | undefined => {
    const key = recordKeyOf(model, { [keyField]: value });
    return hasKey(key) ? key.id : undefined;
  };
  const both = (...conditions: ReadonlyArray<string | undefined>): string | undefined => {
    const present = conditions.filter(defined);
    return present.length > 0 ? present.join(' and ') : undefined;
  };
  const scope = options.filter ? `(${options.filter})` : undefined;
  const rangeFilter = (range: KeyRange): string | undefined =>
    both(
      scope,
      range.from === undefined ? undefined : `${keyField} ge ${literal(range.from)}`,
      range.to === undefined ? undefined : `${keyField} lt ${literal(range.to)}`
    );
  const urlFor = (query: ReadonlyArray<readonly [string, string | undefined]>): string => {
    const text = queryString(query);
    return `${serviceRoot.replace(/\/+$/, '')}/${model.name}${text ? `?${text}` : ''}`;
  };

  /** The server's keys in a range, in its own order, a page at a time, each page after the last key it listed. */
  const listKeys = async (range: KeyRange): Promise<ReadonlyArray<KeyValue>> => {
    const listed: KeyValue[] = [];
    const page = async (after: KeyValue | undefined): Promise<void> => {
      const response = await http.getJson(
        urlFor([
          ['$filter', both(rangeFilter(range), after === undefined ? undefined : `${keyField} gt ${literal(after)}`)],
          ['$select', keyField],
          ['$orderby', `${keyField} asc`],
          ['$top', String(pageSize)]
        ])
      );
      const records = recordsOf(response.body);
      const values = records.map(record => record[keyField]).filter(isKeyValue);
      if (values.length !== records.length) throw new Error(`The server listed ${model.name} records without ${keyField}.`);
      listed.push(...values);
      const last = values[values.length - 1];
      if (last === undefined) return;
      if (after !== undefined && last === after)
        throw new Error(`The server listed ${model.name} keys after ${String(after)} without moving on.`);
      // Only an empty page ends the listing: a server may serve a short page that is not the last, as when it trims
      // records a client may not see after applying `$top`.
      await page(last);
    };
    await page(undefined);
    return listed;
  };

  /** The records the server returns for these keys, following any next link it pages them with. */
  const lookUp = async (values: ReadonlyArray<LiteralValue>, select?: string, size = lookupSize): Promise<ReadonlyArray<JsonRecord>> => {
    const follow = async (url: string): Promise<ReadonlyArray<JsonRecord>> => {
      const response = await http.getJson(url);
      const link = nextLinkOf(response.body);
      const rest = link === undefined ? [] : await follow(onServiceOrigin(link, serviceRoot));
      return [...recordsOf(response.body), ...rest];
    };
    const pages = await chunksOf(values, size).reduce<Promise<ReadonlyArray<JsonRecord>>>(
      async (done, chunk) => [
        ...(await done),
        ...(await follow(
          urlFor([
            ['$filter', both(scope, `(${chunk.map(value => `${keyField} eq ${literal(value)}`).join(' or ')})`)],
            ['$select', select],
            ['$top', String(chunk.length)]
          ])
        ))
      ],
      Promise.resolve([])
    );
    return pages;
  };

  const storedOf = (data: JsonRecord, observedAt: string): ReadonlyArray<StoredRecord> => {
    const own = Object.fromEntries(Object.entries(data).filter(([name]) => !model.navigations.has(name)));
    const key = recordKeyOf(model, own);
    return hasKey(key)
      ? [{ id: key.id, model: model.name, keyValues: key.values, recordKey: key.recordKey, hash: contentHash(own), data: own, observedAt }]
      : [];
  };

  /**
   * Compares a range key by key and holds what changed. Everything it writes is confirmed by the server, whatever the
   * order. Returns false when `checkRanges` is set and the leaf shows the two sides place keys in different ranges: a
   * listing out of the client's order, or a held record the listing left out that a lookup found.
   */
  async function* leaf(range: KeyRange, depth: number, checkRanges: boolean): AsyncGenerator<AuditEvent, boolean> {
    tally.leaves += 1;
    const observedAt = now();
    const listed = await listKeys(range);
    const inClientOrder = listed.every((value, index) => index === 0 || compareKeyValues(listed[index - 1], value) < 0);
    const listedIds = new Set(listed.map(idOf).filter(defined));
    const missing = listed.filter(value => {
      const id = idOf(value);
      return id !== undefined && store.getRecord(id) === undefined;
    });
    const fetched = missing.length === 0 ? [] : await lookUp(missing);
    const observed = fetched.flatMap(record => storedOf(record, observedAt));
    const candidates = store.recordsIn(model.name, range).filter(record => !listedIds.has(record.id));
    const foundIds = async (keys: ReadonlyArray<LiteralValue>, size: number): Promise<ReadonlySet<string>> =>
      keys.length === 0
        ? new Set()
        : new Set(
            (await lookUp(keys, keyField, size))
              .map(record => record[keyField])
              .filter(isKeyValue)
              .map(idOf)
              .filter(defined)
          );
    // Candidates are looked up in batches; each one a batch did not return is looked up again alone before it is
    // removed, so a server that cuts a batch short without a next link cannot cause a delete.
    const inBatches = await foundIds(
      candidates.map(record => record.keyValues[0]),
      lookupSize
    );
    const unconfirmed = candidates.filter(record => !inBatches.has(record.id));
    const alone = await foundIds(
      unconfirmed.map(record => record.keyValues[0]),
      1
    );
    const gone = unconfirmed.filter(record => !alone.has(record.id));
    const { ops: addOps } = observeOps(store, observed, 'audit');
    const removeOps = gone.flatMap(
      (record): ReadonlyArray<StoreOp> => [
        { op: 'removeRecord', id: record.id },
        {
          op: 'appendEvent',
          event: {
            model: record.model,
            recordKey: record.recordKey,
            id: record.id,
            kind: 'delete',
            origin: 'audit',
            observedAt,
            fetched: true
          }
        }
      ]
    );
    const added = addOps.filter(op => op.op === 'putRecord').length;
    if (addOps.length + removeOps.length > 0) {
      const views =
        added > 0 ? viewOpsFor(store, engine, { source: serviceRoot, credentialLabel: options.credentialLabel }, model.name) : [];
      // One event per record touched: the latest. A removed record's earlier upsert has nothing left to tell a reader.
      const touched = [...new Set([...observed.map(record => record.id), ...gone.map(record => record.id)])];
      await store.commit([...views, ...addOps, ...removeOps, ...touched.map((id): StoreOp => ({ op: 'compactKey', id }))]);
    }
    tally.added += added;
    tally.removed += gone.length;
    tally.kept += candidates.length - gone.length;
    yield { type: 'leaf', range, depth, listed: listed.length, added, removed: gone.length, kept: candidates.length - gone.length };
    if (checkRanges && (!inClientOrder || candidates.length > gone.length)) {
      yield { type: 'range-mismatch', range, depth };
      return false;
    }
    return true;
  }

  /** Counts a range on both sides and splits it where they differ. Returns false on a range mismatch. */
  async function* auditRange(range: KeyRange, depth: number): AsyncGenerator<AuditEvent, boolean> {
    tally.ranges += 1;
    const held = store.countKeys(model.name, range);
    const served = await serverCount(http, serviceRoot, model, rangeFilter(range));
    yield { type: 'range', range, depth, held, served };
    if (served === held) return true;
    const small = held <= leafSize && (served === undefined || served <= leafSize);
    // The middle key held splits the range into two that each hold records, so every split makes progress.
    const middle = held >= 2 ? store.recordsIn(model.name, range)[Math.floor(held / 2)]?.keyValues[0] : undefined;
    if (small || served === undefined || middle === undefined || depth >= MAX_DEPTH) return yield* leaf(range, depth, true);
    return (yield* auditRange({ ...range, to: middle }, depth + 1)) && (yield* auditRange({ ...range, from: middle }, depth + 1));
  }

  try {
    if (seen.method === 'keys') yield* leaf({}, 0, false);
    else if (!(yield* auditRange({}, 0))) {
      seen.rangeMismatch = true;
      yield* leaf({}, 0, false);
    }
    return result('complete');
  } catch (error) {
    return result('failed', error instanceof Error ? error.message : String(error));
  }
}

/** Audits to the end, passing each event to `onEvent`, and returns the result. */
export const auditToEnd = async (options: AuditOptions, onEvent?: (event: AuditEvent) => void): Promise<AuditResult> => {
  const audit = mergeAudit(options);
  const drain = async (): Promise<AuditResult> => {
    const step = await audit.next();
    if (step.done === true) return step.value;
    onEvent?.(step.value);
    return drain();
  };
  return drain();
};
