/**
 * The replication state: the records this client holds, the change events it has written about them, where each walk
 * got to, where each consumer got to, and which view the hashes belong to.
 *
 * Every change is a batch of operations (`StoreOp`). A store commits a batch whole or not at all, so a position
 * written in a batch is never ahead of the records written with it, and a crash before the commit leaves the position
 * where it was.
 */

import type { LiteralValue } from '@reso-standards/odata-expression-parser';
import type { JsonRecord, JsonValue, ViewFingerprint } from '../identity/record-identity.js';

/** Where an expanded record came from. */
export interface ParentLink {
  /** The parent record's model and key id. */
  readonly model: string;
  readonly id: string;
  /** The navigation property the record arrived under, e.g. `ListAgent`. */
  readonly navigation: string;
}

/** A record as this client holds it. */
export interface StoredRecord {
  /** The exact identity from `recordKeyOf`. */
  readonly id: string;
  readonly model: string;
  /** The key values in `<Key>` order, as served. */
  readonly keyValues: ReadonlyArray<LiteralValue>;
  /** The key as `ResourceRecordKey` carries it. */
  readonly recordKey: string;
  /** The full SHA-256 content hash, for the view the model is held in. */
  readonly hash: string;
  /** The record's data as served, without expanded navigation properties. */
  readonly data: JsonRecord;
  /** When this state was first seen (ISO 8601). */
  readonly observedAt: string;
  /** Present for a record that arrived expanded under another. The first parent seen is kept. */
  readonly parent?: ParentLink;
}

/**
 * What an event says happened to a record. A `pulse` says only that something happened: it is what an EntityEvent
 * record carries, and it becomes an `upsert` or a `delete` once the record has been fetched.
 */
export type ChangeKind = 'upsert' | 'delete' | 'pulse';

/** What produced an event. */
export type EventOrigin = 'replication' | 'entityEvent' | 'audit';

/**
 * A change event: a pointer to a record and the hash it had when the event was written. A reader resolves the pointer
 * when it reads the event; when the record's current hash differs, a newer event for the key is further on.
 */
export interface ChangeEvent {
  /** Assigned by the store, strictly increasing, never reused. */
  readonly sequence: number;
  /** ResourceName. */
  readonly model: string;
  /** ResourceRecordKey. */
  readonly recordKey: string;
  /** The exact identity, for lookups. */
  readonly id: string;
  readonly kind: ChangeKind;
  /** The hash the record had, for an upsert. */
  readonly hash?: string;
  readonly origin: EventOrigin;
  readonly observedAt: string;
  /** For an event read from a source's EntityEvent resource: the source's EntityEventSequence. */
  readonly sourceSequence?: number;
  /**
   * The record has been fetched for this event. Events written from records already held are written fetched; a
   * pulse is written unfetched and marked once its record has been fetched or found gone.
   */
  readonly fetched: boolean;
}

/** An event before the store gives it a sequence. */
export type NewEvent = Omit<ChangeEvent, 'sequence'>;

/** What a fetch for a pulse found. */
export type FetchOutcome = { readonly kind: 'upsert'; readonly hash: string } | { readonly kind: 'delete' };

/** One operation of a batch. */
export type StoreOp =
  /** Add or replace a record. */
  | { readonly op: 'putRecord'; readonly record: StoredRecord }
  /** Remove a record (gone, or no longer visible to this client). Removing a record not held does nothing. */
  | { readonly op: 'removeRecord'; readonly id: string }
  /** Append an event; the store assigns the next sequence. */
  | { readonly op: 'appendEvent'; readonly event: NewEvent }
  /**
   * Mark a record's events up to and including `upTo` as fetched, with what the fetch found. Bounded by sequence so a
   * pulse that arrived while the fetch was in flight stays unfetched: the fetch may not reflect it.
   */
  | { readonly op: 'markFetched'; readonly id: string; readonly upTo: number; readonly outcome: FetchOutcome }
  /**
   * Remove a record's unfetched pulses up to and including `upTo`. For a fetch that found no change this client can
   * see: the record is as held, so the pulses have nothing to tell a reader.
   */
  | { readonly op: 'discardPulses'; readonly id: string; readonly upTo: number }
  /** Keep only the latest event for a record. */
  | { readonly op: 'compactKey'; readonly id: string }
  /** Keep only the latest event for every record. */
  | { readonly op: 'compactAll' }
  /**
   * Remove the delete events that every consumer has read past. With no consumers, no one is owed a delete and every
   * delete event goes, because a consumer that starts later never held the record.
   */
  | { readonly op: 'dropSeenTombstones' }
  /** Record where a walk got to. */
  | { readonly op: 'setCheckpoint'; readonly walk: string; readonly position: JsonValue }
  /** Remove a walk's checkpoint (the walk finished, or is starting over). */
  | { readonly op: 'clearCheckpoint'; readonly walk: string }
  /** Record a consumer's position: it has read every event up to and including this sequence. Never moves back. */
  | { readonly op: 'setCursor'; readonly consumer: string; readonly sequence: number }
  /** Record the view a model's hashes belong to. */
  | { readonly op: 'setView'; readonly model: string; readonly fingerprint: ViewFingerprint };

/** A half-open range on a model's first key value, in `compareKeyValues` order. */
export interface KeyRange {
  /** Inclusive lower bound. */
  readonly from?: LiteralValue;
  /** Exclusive upper bound. */
  readonly to?: LiteralValue;
}

/** Counts, for logs and progress. */
export interface StoreStats {
  readonly records: number;
  readonly events: number;
  readonly lastSequence: number;
  readonly readableThrough: number;
  readonly unfetchedEvents: number;
  readonly checkpoints: number;
  readonly consumers: number;
}

/** What every store offers. */
export interface StateStore {
  readonly getRecord: (id: string) => StoredRecord | undefined;
  /**
   * Applies a batch whole, durably for a durable store, before resolving. A batch that is not valid throws without
   * applying anything.
   */
  readonly commit: (ops: ReadonlyArray<StoreOp>) => Promise<void>;
  readonly checkpoint: (walk: string) => JsonValue | undefined;
  readonly view: (model: string) => ViewFingerprint | undefined;
  /**
   * Events after a sequence, in order, up to `readableThrough`. A reader never sees past an event whose record is not
   * yet held.
   */
  readonly eventsAfter: (sequence: number, limit?: number) => ReadonlyArray<ChangeEvent>;
  /** Every event still held for a record, oldest first. */
  readonly eventsFor: (id: string) => ReadonlyArray<ChangeEvent>;
  /** Events written but not yet fetched, oldest first. */
  readonly unfetchedEvents: () => ReadonlyArray<ChangeEvent>;
  /** Records that hold more than one event, for compaction. */
  readonly idsWithSeveralEvents: () => ReadonlyArray<string>;
  readonly lastSequence: () => number;
  /** The highest sequence a reader may read: one before the oldest unfetched event, or the last sequence. */
  readonly readableThrough: () => number;
  /** A consumer's position, or 0 before it has read anything. */
  readonly cursor: (consumer: string) => number;
  /** Records of a model whose first key value is in the range. */
  readonly countKeys: (model: string, range?: KeyRange) => number;
  /** Records of a model whose first key value is in the range, in key order. */
  readonly recordsIn: (model: string, range?: KeyRange) => ReadonlyArray<StoredRecord>;
  readonly stats: () => StoreStats;
  /** Writes everything held to a snapshot and starts a new journal. A memory store has nothing to do. */
  readonly snapshot: () => Promise<void>;
  readonly close: () => Promise<void>;
}
