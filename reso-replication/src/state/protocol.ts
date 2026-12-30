/**
 * The steps that move records and events through a store, each one batch.
 *
 * For EntityEvent the order is: record the pulses and the position they reach (one batch, so the position is never
 * ahead of the pulses held); then, per record, fetch and settle, and compact, in either order. Every step is
 * idempotent and reads what to do from the store, so after a crash `settleAll` redoes whatever was not done. The end
 * state holds at most one event per record, and that event agrees with the record held (`convergenceProblems`).
 *
 * Order across records does not matter: an event is a pointer, and fetching a record gives its state now, so a
 * record's events converge whatever order they arrive in. What matters is that every change after a position reaches
 * the store as some event; the merge audit checks that.
 */

import type { JsonValue } from '../identity/record-identity.js';
import type { ChangeEvent, EventOrigin, StateStore, StoreOp, StoredRecord } from './types.js';

/** A record seen by a walk, ready to hold. */
export type ObservedRecord = StoredRecord;

/** What observing a page of records did. */
export interface ObserveResult {
  readonly added: number;
  readonly changed: number;
  readonly unchanged: number;
}

/**
 * The batch for a page of records a walk saw: each record that is new or whose hash changed is held with an upsert
 * event. An unchanged record writes nothing, so a record seen again is not delivered again.
 */
export const observeOps = (
  store: StateStore,
  observed: ReadonlyArray<ObservedRecord>,
  origin: EventOrigin = 'replication'
): { readonly ops: ReadonlyArray<StoreOp>; readonly result: ObserveResult } => {
  const latest = new Map<string, ObservedRecord>(observed.map(record => [record.id, record]));
  const outcomes = [...latest.values()].map(record => {
    const held = store.getRecord(record.id);
    return { record, status: held === undefined ? 'added' : held.hash === record.hash ? 'unchanged' : 'changed' } as const;
  });
  const ops = outcomes
    .filter(outcome => outcome.status !== 'unchanged')
    .flatMap(
      ({ record }): ReadonlyArray<StoreOp> => [
        { op: 'putRecord', record: keepFirstParent(store.getRecord(record.id), record) },
        {
          op: 'appendEvent',
          event: {
            model: record.model,
            recordKey: record.recordKey,
            id: record.id,
            kind: 'upsert',
            hash: record.hash,
            origin,
            observedAt: record.observedAt,
            fetched: true
          }
        }
      ]
    );
  const count = (status: string): number => outcomes.filter(outcome => outcome.status === status).length;
  return { ops, result: { added: count('added'), changed: count('changed'), unchanged: count('unchanged') } };
};

/** A record that arrived under a parent keeps the first parent it was seen under. */
const keepFirstParent = (held: StoredRecord | undefined, record: StoredRecord): StoredRecord =>
  held?.parent ? { ...record, parent: held.parent } : record;

/** Holds a page of records a walk saw, and where the walk got to, in one batch. */
export const observePage = async (
  store: StateStore,
  observed: ReadonlyArray<ObservedRecord>,
  checkpoint?: { readonly walk: string; readonly position: JsonValue }
): Promise<ObserveResult> => {
  const { ops, result } = observeOps(store, observed);
  await store.commit([
    ...ops,
    ...(checkpoint ? [{ op: 'setCheckpoint', walk: checkpoint.walk, position: checkpoint.position } as const] : [])
  ]);
  return result;
};

/** An EntityEvent record, resolved to a record identity. */
export interface Pulse {
  readonly model: string;
  readonly recordKey: string;
  readonly id: string;
  /** The source's EntityEventSequence. */
  readonly sourceSequence: number;
}

/** Step 1: hold the pulses and the position they reach, in one batch. */
export const recordPulses = (
  store: StateStore,
  pulses: ReadonlyArray<Pulse>,
  checkpoint: { readonly walk: string; readonly position: JsonValue },
  observedAt: string
): Promise<void> =>
  store.commit([
    ...pulses.map(
      (pulse): StoreOp => ({
        op: 'appendEvent',
        event: {
          model: pulse.model,
          recordKey: pulse.recordKey,
          id: pulse.id,
          kind: 'pulse',
          origin: 'entityEvent',
          observedAt,
          sourceSequence: pulse.sourceSequence,
          fetched: false
        }
      })
    ),
    { op: 'setCheckpoint', walk: checkpoint.walk, position: checkpoint.position }
  ]);

/** What fetching a record found: its current state as this client sees it, or nothing (gone, or no longer visible). */
export type FetchResult = { readonly found: true; readonly record: StoredRecord } | { readonly found: false };

/** Fetches the record an event points to. */
export type FetchRecord = (event: ChangeEvent) => Promise<FetchResult>;

/** What settling a record did. */
export type SettleOutcome = 'nothing-pending' | 'changed' | 'unchanged' | 'removed' | 'absent';

/**
 * Fetches a record for its pending pulses and settles them in one batch:
 * - found with a new hash: hold it, and the pulses become upserts; when the latest event is an older fetched one, a
 *   fresh upsert is appended so the latest event agrees with the record held;
 * - found unchanged, or not found and not held: the pulses are discarded, having nothing to tell a reader;
 * - not found and held: remove it, and the pulses become deletes.
 * Pulses that arrive while the fetch is in flight stay pending: the fetch may not reflect them.
 */
export const settleRecord = async (store: StateStore, id: string, fetchRecord: FetchRecord, observedAt: string): Promise<SettleOutcome> => {
  const before = store.eventsFor(id);
  const pending = before.filter(event => !event.fetched);
  if (pending.length === 0) return 'nothing-pending';
  const upTo = before[before.length - 1].sequence;
  const pointer = pending[pending.length - 1];
  const result = await fetchRecord(pointer);
  const held = store.getRecord(id);
  const latest = before[before.length - 1];
  const reference = { model: pointer.model, recordKey: pointer.recordKey, id, origin: 'entityEvent' as const, observedAt };

  if (result.found) {
    if (held?.hash === result.record.hash) {
      await store.commit([{ op: 'discardPulses', id, upTo }]);
      return 'unchanged';
    }
    const record = keepFirstParent(held, result.record);
    const freshEvent: ReadonlyArray<StoreOp> = latest.fetched
      ? [{ op: 'appendEvent', event: { ...reference, kind: 'upsert', hash: record.hash, fetched: true } }]
      : [];
    await store.commit([
      { op: 'putRecord', record },
      { op: 'markFetched', id, upTo, outcome: { kind: 'upsert', hash: record.hash } },
      ...freshEvent
    ]);
    return 'changed';
  }
  if (held === undefined) {
    await store.commit([{ op: 'discardPulses', id, upTo }]);
    return 'absent';
  }
  const freshDelete: ReadonlyArray<StoreOp> = latest.fetched
    ? [{ op: 'appendEvent', event: { ...reference, kind: 'delete', fetched: true } }]
    : [];
  await store.commit([{ op: 'removeRecord', id }, { op: 'markFetched', id, upTo, outcome: { kind: 'delete' } }, ...freshDelete]);
  return 'removed';
};

/** Keeps only the latest event for a record (and, while one is pending, the latest pulse beside it). */
export const compactRecord = (store: StateStore, id: string): Promise<void> => store.commit([{ op: 'compactKey', id }]);

export interface SettleAllOptions {
  readonly observedAt: string;
  /** Which step goes first for each record; the end state is the same. Default `fetch-first`. */
  readonly order?: 'fetch-first' | 'compact-first';
}

export interface SettleAllResult {
  readonly settled: Readonly<Record<SettleOutcome, number>>;
  readonly compacted: number;
}

/**
 * Settles every record with a pending pulse and compacts every record with several events. This is the step after
 * recording pulses, and the whole of recovery after a crash.
 */
export const settleAll = async (store: StateStore, fetchRecord: FetchRecord, options: SettleAllOptions): Promise<SettleAllResult> => {
  const counts: Record<SettleOutcome, number> = { 'nothing-pending': 0, changed: 0, unchanged: 0, removed: 0, absent: 0 };
  const pendingIds = [...new Set(store.unfetchedEvents().map(event => event.id))];
  const compactable = (): ReadonlyArray<string> => store.idsWithSeveralEvents();
  const compactAllNow = async (): Promise<number> => {
    const ids = compactable();
    if (ids.length > 0) await store.commit([{ op: 'compactAll' }]);
    return ids.length;
  };
  const before = options.order === 'compact-first' ? await compactAllNow() : 0;
  for (const id of pendingIds) counts[await settleRecord(store, id, fetchRecord, options.observedAt)] += 1;
  const after = await compactAllNow();
  return { settled: counts, compacted: before + after };
};

/**
 * What keeps a store from its end state, or nothing when it is there: no pending pulse, at most one event per
 * record, an upsert's hash equal to the record held, a delete only for a record not held, and an event for every
 * record held.
 */
export const convergenceProblems = (store: StateStore, models: ReadonlyArray<string>): ReadonlyArray<string> => {
  const pending = store.unfetchedEvents().map(event => `pending pulse ${event.sequence} for ${event.id}`);
  const several = store.idsWithSeveralEvents().map(id => `${store.eventsFor(id).length} events for ${id}`);
  const events = store.eventsAfter(0);
  const disagreeing = events.flatMap(event => {
    const held = store.getRecord(event.id);
    if (event.kind === 'upsert' && held?.hash !== event.hash)
      return [`event ${event.sequence} for ${event.id} has hash ${event.hash} but the record held has ${held?.hash ?? 'none'}`];
    if (event.kind === 'delete' && held !== undefined) return [`event ${event.sequence} deletes ${event.id}, which is held`];
    return [];
  });
  const withEvents = new Set(events.map(event => event.id));
  const withoutEvent = models.flatMap(model =>
    store
      .recordsIn(model)
      .filter(record => !withEvents.has(record.id))
      .map(record => `record ${record.id} has no event`)
  );
  return [...pending, ...several, ...disagreeing, ...withoutEvent];
};
