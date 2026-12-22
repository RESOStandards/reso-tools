/**
 * Backend-specific EntityEventWriter implementations.
 *
 * Each factory creates a writer that handles sequence generation and
 * persistence for its database backend. The writer is consumed by the
 * EntityEvent DAL decorator (entity-event-dal.ts).
 */

import type Database from 'better-sqlite3';
import type { Db, Document } from 'mongodb';
import type pg from 'pg';
import { narrowInteger } from '../metadata/edm-types.js';
import type { EntityEventWriter } from './entity-event-dal.js';

/**
 * The columns an event is written with. Only those that have a value are named, so a database set up before the
 * `EventTypes` column existed keeps working as long as the server does not serve the field.
 */
const eventColumns = (
  resourceName: string,
  resourceRecordKey: string,
  resourceRecordUrl: string | undefined,
  eventTypes: ReadonlyArray<string> | undefined
): ReadonlyArray<readonly [string, string]> => [
  ['ResourceName', resourceName],
  ['ResourceRecordKey', resourceRecordKey],
  ...(resourceRecordUrl !== undefined ? [['ResourceRecordUrl', resourceRecordUrl] as const] : []),
  ...(eventTypes !== undefined ? [['EventTypes', JSON.stringify(eventTypes)] as const] : [])
];

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

/**
 * Creates a PostgreSQL EntityEventWriter.
 *
 * Uses BIGSERIAL auto-increment on the EntityEventSequence column —
 * the database assigns the next sequence number atomically.
 */
export const createPostgresEntityEventWriter = (pool: pg.Pool): EntityEventWriter => ({
  writeEvent: async (
    resourceName: string,
    resourceRecordKey: string,
    resourceRecordUrl?: string,
    eventTypes?: ReadonlyArray<string>
  ): Promise<void> => {
    const entries = eventColumns(resourceName, resourceRecordKey, resourceRecordUrl, eventTypes);
    const columns = entries.map(([name]) => `"${name}"`).join(', ');
    const placeholders = entries.map((_, index) => `$${index + 1}`).join(', ');
    await pool.query(
      `INSERT INTO "EntityEvent" (${columns}) VALUES (${placeholders})`,
      entries.map(([, value]) => value)
    );
  }
});

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------

/**
 * Creates a SQLite EntityEventWriter.
 *
 * Uses INTEGER PRIMARY KEY AUTOINCREMENT on EntityEventSequence —
 * the database assigns the next sequence number.
 */
export const createSqliteEntityEventWriter = (db: Database.Database): EntityEventWriter => ({
  writeEvent: async (
    resourceName: string,
    resourceRecordKey: string,
    resourceRecordUrl?: string,
    eventTypes?: ReadonlyArray<string>
  ): Promise<void> => {
    const entries = eventColumns(resourceName, resourceRecordKey, resourceRecordUrl, eventTypes);
    const columns = entries.map(([name]) => `"${name}"`).join(', ');
    const placeholders = entries.map(() => '?').join(', ');
    db.prepare(`INSERT INTO "EntityEvent" (${columns}) VALUES (${placeholders})`).run(...entries.map(([, value]) => value));
  }
});

// ---------------------------------------------------------------------------
// MongoDB
// ---------------------------------------------------------------------------

/**
 * Creates a MongoDB EntityEventWriter.
 *
 * Uses an atomic counter in the `counters` collection to generate
 * monotonically increasing EntityEventSequence values.
 */
export const createMongoEntityEventWriter = (db: Db): EntityEventWriter => ({
  writeEvent: async (
    resourceName: string,
    resourceRecordKey: string,
    resourceRecordUrl?: string,
    eventTypes?: ReadonlyArray<string>
  ): Promise<void> => {
    // Atomically increment and retrieve the next sequence number. The counter is read as a bigint when it is a
    // 64-bit integer: read as a JavaScript number, a sequence above 2^53 would be rounded and two events could be
    // written with the same one. A bigint is stored as a BSON Int64.
    const counterResult = await db
      .collection('counters')
      .findOneAndUpdate(
        { _id: 'EntityEventSequence' } as Document,
        { $inc: { seq: 1 } },
        { returnDocument: 'after', upsert: true, useBigInt64: true }
      );

    const counter: unknown = (counterResult as Document | null)?.seq ?? 1;
    const seq = typeof counter === 'bigint' ? narrowInteger(counter) : counter;

    const doc: Document = {
      EntityEventSequence: seq,
      ResourceName: resourceName,
      ResourceRecordKey: resourceRecordKey
    };

    if (resourceRecordUrl !== undefined) {
      doc.ResourceRecordUrl = resourceRecordUrl;
    }

    if (eventTypes !== undefined) {
      doc.EventTypes = [...eventTypes];
    }

    await db.collection('EntityEvent').insertOne(doc);
  }
});

// ---------------------------------------------------------------------------
// Where the sequence starts (ENTITY_EVENT_SEQUENCE_START)
// ---------------------------------------------------------------------------

/**
 * Each function below makes the next EntityEventSequence at least `first`. The sequence only ever moves forward: when
 * the next one is already `first` or more, nothing changes, so a restart with the same setting is harmless. They
 * exist so a test deployment can serve sequences above 2^53 (9007199254740992), where a JavaScript number is no
 * longer exact, without writing that many events first.
 */

/** PostgreSQL: advance the BIGSERIAL sequence behind `"EntityEvent"."EntityEventSequence"`. */
export const startPostgresSequenceAt = async (pool: pg.Pool, first: bigint): Promise<void> => {
  const found = await pool.query(`SELECT pg_get_serial_sequence('"EntityEvent"', 'EntityEventSequence') AS name`);
  const name: unknown = found.rows[0]?.name;
  if (typeof name !== 'string') throw new Error('The EntityEvent table has no sequence behind EntityEventSequence.');
  // The name comes from PostgreSQL itself, already quoted as an identifier.
  const state = await pool.query(`SELECT last_value::text AS last, is_called FROM ${name}`);
  const last = BigInt(String(state.rows[0]?.last ?? '0'));
  const next = state.rows[0]?.is_called === true ? last + 1n : last;
  if (next < first) await pool.query('SELECT setval($1::regclass, $2::bigint, false)', [name, first.toString()]);
};

/** SQLite: advance the AUTOINCREMENT counter of the `EntityEvent` table, which SQLite keeps in `sqlite_sequence`. */
export const startSqliteSequenceAt = (db: Database.Database, first: bigint): void => {
  const last = first - 1n;
  const updated = db.prepare(`UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'EntityEvent'`).run(last);
  if (updated.changes === 0) db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('EntityEvent', ?)`).run(last);
};

/** MongoDB: advance the counter document the writer increments. A bigint is stored as a BSON Int64. */
export const startMongoSequenceAt = async (db: Db, first: bigint): Promise<void> => {
  await db.collection('counters').updateOne({ _id: 'EntityEventSequence' } as Document, { $max: { seq: first - 1n } }, { upsert: true });
};
