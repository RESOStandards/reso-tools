/**
 * The state both stores keep in memory, and the one place a batch of operations is applied.
 *
 * A batch applies op by op, each op leaving an undo. When an op throws, the undos run in reverse and the state is
 * as it was before the batch. A durable store uses the same mechanism for a dry run: it applies the batch, undoes it,
 * writes the batch to its journal, then applies it for real, so a reader never sees a state the journal does not
 * hold.
 *
 * The maps below are the state of one store instance, private to it; nothing outside reaches them except through the
 * reads and the batch.
 */

import type { LiteralValue } from '@reso-standards/odata-expression-parser';
import type { JsonValue, ViewFingerprint } from '../identity/record-identity.js';
import type { ChangeEvent, FetchOutcome, KeyRange, NewEvent, StateStore, StoreOp, StoreStats, StoredRecord } from './types.js';

/** One line of a snapshot. */
export type SnapshotEntry =
  | { readonly t: 'meta'; readonly lastSequence: number }
  | { readonly t: 'record'; readonly record: StoredRecord }
  | { readonly t: 'event'; readonly event: ChangeEvent }
  | { readonly t: 'checkpoint'; readonly walk: string; readonly position: JsonValue }
  | { readonly t: 'cursor'; readonly consumer: string; readonly sequence: number }
  | { readonly t: 'view'; readonly model: string; readonly fingerprint: ViewFingerprint };

/** The reads every store offers, served from the core. */
export type StoreReads = Omit<StateStore, 'commit' | 'snapshot' | 'close'>;

export interface StateCore {
  readonly reads: StoreReads;
  /** Applies a batch whole and returns its undo. Throws, having undone what it applied, when an op is not valid. */
  readonly apply: (ops: ReadonlyArray<StoreOp>) => () => void;
  /** Everything held, as snapshot lines, in a stable order. */
  readonly entries: () => ReadonlyArray<SnapshotEntry>;
  /** Loads one snapshot line. */
  readonly load: (entry: SnapshotEntry) => void;
  /** Releases the space removed events left behind. Call between batches, never inside one. */
  readonly tidy: () => void;
}

/** The name of the error a batch that is not valid throws. */
export const STORE_OP_ERROR = 'StoreOpError';

const opError = (message: string): Error => Object.assign(new Error(message), { name: STORE_OP_ERROR });

const SHA256_HEX = /^[0-9a-f]{64}$/;

const typeRank = (value: LiteralValue): number =>
  typeof value === 'number' || typeof value === 'bigint' ? 0 : typeof value === 'string' ? 1 : 2;

/**
 * The order the key index keeps: numbers by value, strings by UTF-16 code unit, then booleans. A server can order
 * strings by another collation; a comparison against a server's counts must use boundaries both sides agree on, and a
 * leaf compares key sets exactly.
 */
export const compareKeyValues = (a: LiteralValue, b: LiteralValue): number => {
  const rank = typeRank(a) - typeRank(b);
  if (rank !== 0) return rank;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Compares whole keys, value by value. */
export const compareKeys = (a: ReadonlyArray<LiteralValue>, b: ReadonlyArray<LiteralValue>): number => {
  const length = Math.min(a.length, b.length);
  const differing = Array.from({ length }, (_, index) => compareKeyValues(a[index], b[index])).find(order => order !== 0);
  return differing ?? a.length - b.length;
};

const inRange = (value: LiteralValue, range: KeyRange): boolean =>
  (range.from === undefined || compareKeyValues(value, range.from) >= 0) &&
  (range.to === undefined || compareKeyValues(value, range.to) < 0);

/** The first index in a sorted array for which `before` is false. */
const partitionPoint = <T>(sorted: ReadonlyArray<T>, before: (item: T) => boolean): number => {
  const search = (low: number, high: number): number => {
    if (low >= high) return low;
    const middle = (low + high) >>> 1;
    return before(sorted[middle]) ? search(middle + 1, high) : search(low, middle);
  };
  return search(0, sorted.length);
};

const NO_UNDO = (): void => undefined;

/** One undo for several, running them last first. */
const undoAll =
  (undos: ReadonlyArray<() => void>): (() => void) =>
  (): void => {
    for (const undo of [...undos].reverse()) undo();
  };

const restore = <K, V>(map: Map<K, V>, key: K, previous: V | undefined): void => {
  if (previous === undefined) map.delete(key);
  else map.set(key, previous);
};

const checkRecord = (record: StoredRecord): void => {
  if (typeof record.id !== 'string' || record.id.length === 0) throw opError('A record needs an id.');
  if (typeof record.model !== 'string' || record.model.length === 0) throw opError(`Record ${record.id} needs a model.`);
  if (!Array.isArray(record.keyValues) || record.keyValues.length === 0) throw opError(`Record ${record.id} needs its key values.`);
  if (record.keyValues.some(value => typeof value === 'bigint'))
    throw opError(`Record ${record.id} has a bigint key value; keys read from JSON are numbers.`);
  if (!SHA256_HEX.test(record.hash)) throw opError(`Record ${record.id} needs a SHA-256 hash.`);
  if (record.data === null || typeof record.data !== 'object' || Array.isArray(record.data))
    throw opError(`Record ${record.id} needs its data.`);
};

const checkEvent = (event: NewEvent): void => {
  if (typeof event.id !== 'string' || event.id.length === 0) throw opError('An event needs a record id.');
  if (event.kind === 'pulse' && event.fetched) throw opError(`A pulse for ${event.id} is written unfetched.`);
  if (event.kind !== 'pulse' && !event.fetched) throw opError(`An ${event.kind} event for ${event.id} is written fetched.`);
  if (event.kind === 'upsert' && !SHA256_HEX.test(event.hash ?? ''))
    throw opError(`An upsert event for ${event.id} needs the record's hash.`);
  if (event.kind !== 'upsert' && event.hash !== undefined) throw opError(`A ${event.kind} event for ${event.id} carries no hash.`);
};

const checkOutcome = (id: string, outcome: FetchOutcome): void => {
  if (outcome.kind === 'upsert' && !SHA256_HEX.test(outcome.hash)) throw opError(`A fetch outcome for ${id} needs the record's hash.`);
};

/** The event after a fetch: an upsert with the fetched hash, or a delete. */
const settled = (event: ChangeEvent, outcome: FetchOutcome): ChangeEvent => {
  const { hash: _previousHash, ...rest } = event;
  return outcome.kind === 'upsert'
    ? { ...rest, kind: 'upsert', hash: outcome.hash, fetched: true }
    : { ...rest, kind: 'delete', fetched: true };
};

export const createStateCore = (): StateCore => {
  const records = new Map<string, StoredRecord>();
  const idsByModel = new Map<string, Set<string>>();
  const sortedByModel = new Map<string, ReadonlyArray<StoredRecord>>();
  const events = new Map<number, ChangeEvent>();
  /** Every sequence assigned, ascending; a removed event's sequence stays until `tidy`. */
  const sequences: number[] = [];
  const sequencesById = new Map<string, ReadonlyArray<number>>();
  const unfetched = new Set<number>();
  const checkpoints = new Map<string, JsonValue>();
  const cursors = new Map<string, number>();
  const views = new Map<string, ViewFingerprint>();
  const counters: { lastSequence: number; removed: number; readable: number | undefined } = {
    lastSequence: 0,
    removed: 0,
    readable: undefined
  };

  const readableThrough = (): number => {
    if (counters.readable === undefined) {
      counters.readable =
        unfetched.size === 0 ? counters.lastSequence : [...unfetched].reduce((low, sequence) => Math.min(low, sequence)) - 1;
    }
    return counters.readable;
  };
  const unfetchedChanged = (): void => {
    counters.readable = undefined;
  };

  const modelIds = (model: string): Set<string> => {
    const existing = idsByModel.get(model);
    if (existing) return existing;
    const created = new Set<string>();
    idsByModel.set(model, created);
    return created;
  };

  const sortedRecords = (model: string): ReadonlyArray<StoredRecord> => {
    const cached = sortedByModel.get(model);
    if (cached) return cached;
    const sorted = [...(idsByModel.get(model) ?? [])]
      .map(id => records.get(id))
      .filter((record): record is StoredRecord => record !== undefined)
      .sort((a, b) => compareKeys(a.keyValues, b.keyValues));
    sortedByModel.set(model, sorted);
    return sorted;
  };

  /** Removes events, keeping their undo. */
  const removeEvents = (id: string, remove: ReadonlyArray<number>, keep: ReadonlyArray<number>): (() => void) => {
    if (remove.length === 0) return NO_UNDO;
    const previousIds = sequencesById.get(id);
    const removed = remove.map(sequence => ({ sequence, event: events.get(sequence), wasUnfetched: unfetched.has(sequence) }));
    for (const sequence of remove) {
      events.delete(sequence);
      unfetched.delete(sequence);
    }
    if (keep.length === 0) sequencesById.delete(id);
    else sequencesById.set(id, keep);
    counters.removed += remove.length;
    unfetchedChanged();
    return () => {
      for (const { sequence, event, wasUnfetched } of removed) {
        if (event) events.set(sequence, event);
        if (wasUnfetched) unfetched.add(sequence);
      }
      restore(sequencesById, id, previousIds);
      counters.removed -= remove.length;
      unfetchedChanged();
    };
  };

  /**
   * Keeps the latest fetched event and the latest pulse. Until the pulse settles, the fetched event is what a reader
   * has to go on: the fetch may find nothing new and discard the pulse. Earlier pulses go, because fetching for the
   * latest one covers them.
   */
  const compactKey = (id: string): (() => void) => {
    const held = sequencesById.get(id) ?? [];
    if (held.length <= 1) return NO_UNDO;
    const newestFirst = [...held].reverse();
    const lastFetched = newestFirst.find(sequence => !unfetched.has(sequence));
    const lastUnfetched = newestFirst.find(sequence => unfetched.has(sequence));
    const keep = held.filter(sequence => sequence === lastFetched || sequence === lastUnfetched);
    return removeEvents(
      id,
      held.filter(sequence => !keep.includes(sequence)),
      keep
    );
  };

  const applyOp = (op: StoreOp): (() => void) => {
    switch (op.op) {
      case 'putRecord': {
        const { record } = op;
        checkRecord(record);
        const previous = records.get(record.id);
        if (previous && previous.model !== record.model)
          throw opError(`Record ${record.id} cannot move from ${previous.model} to ${record.model}.`);
        records.set(record.id, record);
        modelIds(record.model).add(record.id);
        sortedByModel.delete(record.model);
        return () => {
          restore(records, record.id, previous);
          if (!previous) idsByModel.get(record.model)?.delete(record.id);
          sortedByModel.delete(record.model);
        };
      }
      case 'removeRecord': {
        const previous = records.get(op.id);
        if (!previous) return NO_UNDO;
        records.delete(op.id);
        idsByModel.get(previous.model)?.delete(op.id);
        sortedByModel.delete(previous.model);
        return () => {
          records.set(op.id, previous);
          modelIds(previous.model).add(op.id);
          sortedByModel.delete(previous.model);
        };
      }
      case 'appendEvent': {
        checkEvent(op.event);
        const sequence = counters.lastSequence + 1;
        const event: ChangeEvent = { sequence, ...op.event };
        const previousIds = sequencesById.get(event.id);
        events.set(sequence, event);
        sequences.push(sequence);
        sequencesById.set(event.id, [...(previousIds ?? []), sequence]);
        if (!event.fetched) unfetched.add(sequence);
        counters.lastSequence = sequence;
        unfetchedChanged();
        return () => {
          events.delete(sequence);
          sequences.pop();
          restore(sequencesById, event.id, previousIds);
          unfetched.delete(sequence);
          counters.lastSequence = sequence - 1;
          unfetchedChanged();
        };
      }
      case 'markFetched': {
        checkOutcome(op.id, op.outcome);
        if (op.upTo > counters.lastSequence)
          throw opError(`Cannot mark ${op.id} fetched up to ${op.upTo}: the last sequence is ${counters.lastSequence}.`);
        const targets = (sequencesById.get(op.id) ?? []).filter(sequence => sequence <= op.upTo && unfetched.has(sequence));
        const previous = targets.map(sequence => ({ sequence, event: events.get(sequence) }));
        for (const { sequence, event } of previous) {
          if (event) events.set(sequence, settled(event, op.outcome));
          unfetched.delete(sequence);
        }
        unfetchedChanged();
        return () => {
          for (const { sequence, event } of previous) {
            if (event) events.set(sequence, event);
            unfetched.add(sequence);
          }
          unfetchedChanged();
        };
      }
      case 'discardPulses': {
        if (op.upTo > counters.lastSequence)
          throw opError(`Cannot discard pulses for ${op.id} up to ${op.upTo}: the last sequence is ${counters.lastSequence}.`);
        const held = sequencesById.get(op.id) ?? [];
        const discard = held.filter(sequence => sequence <= op.upTo && unfetched.has(sequence));
        return removeEvents(
          op.id,
          discard,
          held.filter(sequence => !discard.includes(sequence))
        );
      }
      case 'compactKey':
        return compactKey(op.id);
      case 'compactAll': {
        const undos = [...sequencesById.keys()].map(compactKey);
        return undoAll(undos);
      }
      case 'dropSeenTombstones': {
        const seenThrough = cursors.size === 0 ? counters.lastSequence : Math.min(...cursors.values());
        const undos = [...sequencesById.entries()]
          .filter(([id, held]) => {
            const latest = events.get(held[held.length - 1]);
            return latest?.kind === 'delete' && latest.sequence <= seenThrough && !records.has(id);
          })
          .map(([id, held]) => removeEvents(id, held, []));
        return undoAll(undos);
      }
      case 'setCheckpoint': {
        const previous = checkpoints.get(op.walk);
        checkpoints.set(op.walk, op.position);
        return () => restore(checkpoints, op.walk, previous);
      }
      case 'clearCheckpoint': {
        const previous = checkpoints.get(op.walk);
        checkpoints.delete(op.walk);
        return () => restore(checkpoints, op.walk, previous);
      }
      case 'setCursor': {
        const previous = cursors.get(op.consumer);
        if (!Number.isSafeInteger(op.sequence) || op.sequence < 0) throw opError(`Cursor ${op.consumer} needs a sequence.`);
        if (previous !== undefined && op.sequence < previous)
          throw opError(`Cursor ${op.consumer} cannot move back from ${previous} to ${op.sequence}.`);
        if (op.sequence > readableThrough())
          throw opError(`Cursor ${op.consumer} cannot pass ${readableThrough()}, the last readable sequence.`);
        cursors.set(op.consumer, op.sequence);
        return () => restore(cursors, op.consumer, previous);
      }
      case 'setView': {
        const previous = views.get(op.model);
        views.set(op.model, op.fingerprint);
        return () => restore(views, op.model, previous);
      }
    }
  };

  const apply = (ops: ReadonlyArray<StoreOp>): (() => void) => {
    const undos: Array<() => void> = [];
    try {
      for (const op of ops) undos.push(applyOp(op));
    } catch (error) {
      undoAll(undos)();
      throw error;
    }
    return undoAll(undos);
  };

  const liveEvents = (): ReadonlyArray<ChangeEvent> =>
    sequences.map(sequence => events.get(sequence)).filter((event): event is ChangeEvent => event !== undefined);

  const reads: StoreReads = {
    getRecord: id => records.get(id),
    checkpoint: walk => checkpoints.get(walk),
    view: model => views.get(model),
    eventsAfter: (after, limit = Number.POSITIVE_INFINITY) => {
      const through = readableThrough();
      const start = partitionPoint(sequences, sequence => sequence <= after);
      const found: ChangeEvent[] = [];
      // A loop index, not shared state: the scan stops at the limit, so a reader paging through a long log does not
      // copy the rest of it on every page.
      for (let index = start; index < sequences.length && found.length < limit && sequences[index] <= through; index += 1) {
        const event = events.get(sequences[index]);
        if (event) found.push(event);
      }
      return found;
    },
    eventsFor: id =>
      (sequencesById.get(id) ?? []).map(sequence => events.get(sequence)).filter((event): event is ChangeEvent => event !== undefined),
    unfetchedEvents: () =>
      [...unfetched]
        .sort((a, b) => a - b)
        .map(sequence => events.get(sequence))
        .filter((event): event is ChangeEvent => event !== undefined),
    idsWithSeveralEvents: () => [...sequencesById.entries()].filter(([, held]) => held.length > 1).map(([id]) => id),
    lastSequence: () => counters.lastSequence,
    readableThrough,
    cursor: consumer => cursors.get(consumer) ?? 0,
    countKeys: (model, range) => {
      if (!range || (range.from === undefined && range.to === undefined)) return idsByModel.get(model)?.size ?? 0;
      const sorted = sortedRecords(model);
      const low =
        range.from === undefined
          ? 0
          : partitionPoint(sorted, record => compareKeyValues(record.keyValues[0], range.from as LiteralValue) < 0);
      const high =
        range.to === undefined
          ? sorted.length
          : partitionPoint(sorted, record => compareKeyValues(record.keyValues[0], range.to as LiteralValue) < 0);
      return Math.max(0, high - low);
    },
    recordsIn: (model, range) => sortedRecords(model).filter(record => !range || inRange(record.keyValues[0], range)),
    stats: (): StoreStats => ({
      records: records.size,
      events: events.size,
      lastSequence: counters.lastSequence,
      readableThrough: readableThrough(),
      unfetchedEvents: unfetched.size,
      checkpoints: checkpoints.size,
      consumers: cursors.size
    })
  };

  const entries = (): ReadonlyArray<SnapshotEntry> => [
    { t: 'meta', lastSequence: counters.lastSequence },
    ...[...records.values()].map((record): SnapshotEntry => ({ t: 'record', record })),
    ...liveEvents().map((event): SnapshotEntry => ({ t: 'event', event })),
    ...[...checkpoints.entries()].map(([walk, position]): SnapshotEntry => ({ t: 'checkpoint', walk, position })),
    ...[...cursors.entries()].map(([consumer, sequence]): SnapshotEntry => ({ t: 'cursor', consumer, sequence })),
    ...[...views.entries()].map(([model, fingerprint]): SnapshotEntry => ({ t: 'view', model, fingerprint }))
  ];

  const load = (entry: SnapshotEntry): void => {
    switch (entry.t) {
      case 'meta':
        counters.lastSequence = Math.max(counters.lastSequence, entry.lastSequence);
        return;
      case 'record':
        checkRecord(entry.record);
        records.set(entry.record.id, entry.record);
        modelIds(entry.record.model).add(entry.record.id);
        sortedByModel.delete(entry.record.model);
        return;
      case 'event': {
        const { event } = entry;
        const last = sequences[sequences.length - 1] ?? 0;
        if (event.sequence <= last) throw opError(`Snapshot event ${event.sequence} is out of order after ${last}.`);
        events.set(event.sequence, event);
        sequences.push(event.sequence);
        sequencesById.set(event.id, [...(sequencesById.get(event.id) ?? []), event.sequence]);
        if (!event.fetched) unfetched.add(event.sequence);
        counters.lastSequence = Math.max(counters.lastSequence, event.sequence);
        unfetchedChanged();
        return;
      }
      case 'checkpoint':
        checkpoints.set(entry.walk, entry.position);
        return;
      case 'cursor':
        cursors.set(entry.consumer, entry.sequence);
        return;
      case 'view':
        views.set(entry.model, entry.fingerprint);
    }
  };

  const tidy = (): void => {
    if (counters.removed < 1024 || counters.removed * 2 < sequences.length) return;
    const live = sequences.filter(sequence => events.has(sequence));
    sequences.splice(0, sequences.length, ...live);
    counters.removed = 0;
  };

  return { reads, apply, entries, load, tidy };
};
