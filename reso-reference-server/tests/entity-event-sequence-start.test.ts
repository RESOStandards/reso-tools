/**
 * `ENTITY_EVENT_SEQUENCE_START`: an opt-in way to have the EntityEvent sequence start above 2^53, so the handling of
 * such sequences can be proven end to end against this server. Unset, the sequence starts at 1 as it always has.
 *
 * The server tests run on SQLite, and on PostgreSQL and MongoDB when a server is given (see typed-keys-int64.test.ts).
 */

import Database from 'better-sqlite3';
import { MongoClient } from 'mongodb';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  type CompactionRunner,
  createMongoCompactionRunner,
  createPostgresCompactionRunner,
  createSqliteCompactionRunner
} from '../src/db/entity-event-compaction.js';
import { BACKENDS, FIRST_SEQUENCE, removeTypedKeyServer, startTypedKeyServer } from './helpers/typed-key-server.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Server = Awaited<ReturnType<typeof startTypedKeyServer>>;

const sequence = (n: number): string => (FIRST_SEQUENCE + BigInt(n)).toString();

const sequences = async (server: Server): Promise<ReadonlyArray<unknown>> => {
  const answer = await server.request('GET', '/EntityEvent?$orderby=EntityEventSequence&$select=EntityEventSequence');
  return (answer.json.value as ReadonlyArray<Record<string, unknown>>).map(event => event.EntityEventSequence);
};

const write = async (server: Server, key: string, name: string): Promise<void> => {
  expect((await server.request('PATCH', `/Gadget('${key}')`, { body: JSON.stringify({ Name: name }) })).status).toBe(200);
};

describe('ENTITY_EVENT_SEQUENCE_START in the configuration', () => {
  const base = { dbBackend: 'sqlite', entityEvent: true } as const;
  const saved = process.env.ENTITY_EVENT_SEQUENCE_START;
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'ENTITY_EVENT_SEQUENCE_START');
    else process.env.ENTITY_EVENT_SEQUENCE_START = saved;
  });
  const withStart = (value: string, overrides: Parameters<typeof loadConfig>[0] = base) => {
    process.env.ENTITY_EVENT_SEQUENCE_START = value;
    return loadConfig(overrides);
  };

  it('is unset by default', () => {
    Reflect.deleteProperty(process.env, 'ENTITY_EVENT_SEQUENCE_START');
    expect(loadConfig(base).entityEventSequenceStart).toBeUndefined();
    expect('entityEventSequenceStart' in loadConfig(base)).toBe(false);
  });

  it('is read exactly, above 2^53 included', () => {
    expect(withStart('16306586587758593').entityEventSequenceStart).toBe(16306586587758593n);
    expect(withStart('9223372036854775807').entityEventSequenceStart).toBe(9223372036854775807n);
    expect(withStart('1').entityEventSequenceStart).toBe(1n);
  });

  it('refuses what is not a positive Edm.Int64', () => {
    for (const value of ['0', '-5', '1.5', 'abc', '9223372036854775808', '1e18']) {
      expect(() => withStart(value)).toThrow(/ENTITY_EVENT_SEQUENCE_START/);
    }
  });

  it('needs the EntityEvent Resource', () => {
    expect(() => withStart('100', { dbBackend: 'sqlite', entityEvent: false })).toThrow(/ENTITY_EVENT=true/);
  });

  it('is refused on a production instance', () => {
    expect(() => withStart('100', { ...base, productionInstance: true })).toThrow(/production instance/);
  });

  it('is refused above 2^53 with subscriptions on, whose positions are exact only up to there', () => {
    const subscriptions = { ...base, entityEventSubscriptions: true };
    expect(() => withStart('9007199254740992', subscriptions)).toThrow(/ENTITY_EVENT_SUBSCRIPTIONS/);
    expect(withStart('9007199254740991', subscriptions).entityEventSequenceStart).toBe(9007199254740991n);
  });
});

for (const { backend, url, available } of BACKENDS) {
  describe.skipIf(!available)(`where the sequence starts on ${backend}`, () => {
    const servers: Server[] = [];
    afterEach(async () => {
      for (const server of servers.splice(0)) await removeTypedKeyServer(server);
    });

    it('starts at 1 when the setting is not given, as it always has', async () => {
      const server = await startTypedKeyServer(backend, url, null);
      servers.push(server);
      await write(server, 'a', 'one');
      await write(server, 'b', 'two');
      expect(await sequences(server)).toEqual([1, 2]);
    });

    it('starts at the setting and counts on from it without a gap or a repeat', async () => {
      const server = await startTypedKeyServer(backend, url);
      servers.push(server);
      for (const key of ['a', 'b', 'c', 'd']) await write(server, key, key);
      expect(await sequences(server)).toEqual([0, 1, 2, 3].map(sequence));
    });

    it('never moves the sequence back: a restart with the same or a lower setting carries on', async () => {
      const first = await startTypedKeyServer(backend, url);
      await write(first, 'a', 'one');
      await write(first, 'b', 'two');
      await first.close();

      const again = await startTypedKeyServer(backend, url, FIRST_SEQUENCE, first);
      await write(again, 'c', 'three');
      await again.close();

      const lower = await startTypedKeyServer(backend, url, 100n, first);
      await write(lower, 'd', 'four');
      await lower.close();

      const unset = await startTypedKeyServer(backend, url, null, first);
      servers.push(unset);
      await write(unset, 'e', 'five');
      expect(await sequences(unset)).toEqual([0, 1, 2, 3, 4].map(sequence));
    });

    it('compaction keeps the newest event of each record when the sequences are above 2^53', async () => {
      const server = await startTypedKeyServer(backend, url);
      servers.push(server);
      // Events 0 to 4: record a three times (0, 2, 4) and record b twice (1, 3).
      for (const [key, name] of [
        ['a', '1'],
        ['b', '1'],
        ['a', '2'],
        ['b', '2'],
        ['a', '3']
      ] as const) {
        await write(server, key, name);
      }
      expect(await sequences(server)).toEqual([0, 1, 2, 3, 4].map(sequence));

      const overrides = server.database.overrides;
      const compact = async (): Promise<number> => {
        if (backend === 'sqlite') {
          const db = new Database(overrides.sqliteDbPath ?? '');
          const runner: CompactionRunner = createSqliteCompactionRunner(db);
          const removed = await runner.compact();
          db.close();
          return removed;
        }
        if (backend === 'postgres') {
          const pool = new pg.Pool({ connectionString: overrides.databaseUrl });
          const removed = await createPostgresCompactionRunner(pool).compact();
          await pool.end();
          return removed;
        }
        const client = new MongoClient(overrides.mongodbUrl ?? '');
        await client.connect();
        const removed = await createMongoCompactionRunner(client.db()).compact();
        await client.close();
        return removed;
      };

      expect(await compact()).toBe(3);
      // The newest event of b is 3 and of a is 4. Rounded to doubles, 3 would be taken for 2 or 4.
      expect(await sequences(server)).toEqual([sequence(3), sequence(4)]);
    });
  });
}
