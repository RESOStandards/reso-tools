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
    // Atomically increment and retrieve the next sequence number
    const counterResult = await db
      .collection('counters')
      .findOneAndUpdate({ _id: 'EntityEventSequence' } as Document, { $inc: { seq: 1 } }, { returnDocument: 'after', upsert: true });

    const seq = (counterResult as Document | null)?.seq ?? 1;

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
