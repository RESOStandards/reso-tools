/**
 * A whole reference server for the key and Int64 tests: the real application (`createApp`) over metadata small enough
 * to read at a glance, on SQLite, PostgreSQL or MongoDB. Requests are made with fetch to a port the system picks on
 * this machine.
 *
 * The metadata has what the tests need and the Data Dictionary does not offer together: a resource with a numeric key
 * that accepts writes (`Widget`, keyed by an Edm.Int64), a resource with a string key (`Gadget`), a child of both
 * (`Part`), and the read-only EntityEvent Resource, keyed by its Edm.Int64 sequence.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';
import pg from 'pg';
import type { DbBackend, ServerConfig } from '../../src/config.js';
import { createApp, loadConfig } from '../../src/index.js';
import type { ResoField, ResoMetadata } from '../../src/metadata/types.js';

/** The first sequence of the tests: above 2^53 and odd, so a JavaScript number cannot hold it (it rounds to ...592). */
export const FIRST_SEQUENCE = 16306586587758593n;

const field = (resourceName: string, fieldName: string, type: string, more: Partial<ResoField> = {}): ResoField => ({
  resourceName,
  fieldName,
  type,
  nullable: true,
  isEnumeration: false,
  annotations: [],
  ...more
});

const expansion = (resourceName: string, fieldName: string, target: string): ResoField =>
  field(resourceName, fieldName, `org.reso.metadata.${target}`, { isExpansion: true, isCollection: true, typeName: target });

export const TYPED_KEY_METADATA: ResoMetadata = {
  description: 'Typed keys and exact Int64 values',
  version: '2.0',
  generatedOn: '2026-12-22T00:00:00.000Z',
  resources: ['Widget', 'Gadget', 'Part', 'EntityEvent'].map(resourceName => ({ resourceName, wikiPageURL: '', payloads: [] })),
  fields: [
    field('Widget', 'WidgetKey', 'Edm.Int64', { nullable: false }),
    field('Widget', 'Name', 'Edm.String'),
    field('Widget', 'ModificationTimestamp', 'Edm.DateTimeOffset'),
    expansion('Widget', 'Parts', 'Part'),
    field('Gadget', 'GadgetKey', 'Edm.String', { nullable: false }),
    field('Gadget', 'Name', 'Edm.String'),
    field('Gadget', 'Serial', 'Edm.Int64'),
    field('Gadget', 'Price', 'Edm.Decimal', { precision: 14, scale: 2 }),
    field('Gadget', 'Rating', 'Edm.Double', { scale: 2 }),
    field('Gadget', 'ModificationTimestamp', 'Edm.DateTimeOffset'),
    expansion('Gadget', 'Parts', 'Part'),
    field('Part', 'PartKey', 'Edm.String', { nullable: false }),
    field('Part', 'WidgetKey', 'Edm.Int64'),
    field('Part', 'GadgetKey', 'Edm.String'),
    field('Part', 'Count', 'Edm.Int64'),
    field('Part', 'ModificationTimestamp', 'Edm.DateTimeOffset'),
    field('EntityEvent', 'EntityEventSequence', 'Edm.Int64'),
    field('EntityEvent', 'ResourceName', 'Edm.String'),
    field('EntityEvent', 'ResourceRecordKey', 'Edm.String'),
    field('EntityEvent', 'ResourceRecordUrl', 'Edm.String')
  ],
  lookups: []
};

/** A database for one test server, and how to remove it afterwards. */
interface TestDatabase {
  readonly overrides: Partial<ServerConfig>;
  readonly remove: () => Promise<void>;
}

const sqliteDatabase = async (dir: string): Promise<TestDatabase> => ({
  overrides: { dbBackend: 'sqlite', sqliteDbPath: join(dir, 'test.db') },
  remove: async () => {}
});

/** A new, empty PostgreSQL database on the given server, dropped afterwards. */
const postgresDatabase = async (serverUrl: string): Promise<TestDatabase> => {
  const name = `typed_keys_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return {
    overrides: { dbBackend: 'postgres', databaseUrl: url.toString() },
    remove: async () => {
      const client = new pg.Client({ connectionString: serverUrl });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await client.end();
    }
  };
};

/** A new MongoDB database on the given server (MongoDB makes it on first write), dropped afterwards. */
const mongoDatabase = async (serverUrl: string): Promise<TestDatabase> => {
  const url = new URL(serverUrl);
  url.pathname = `/typed_keys_${randomUUID().replaceAll('-', '')}`;
  return {
    overrides: { dbBackend: 'mongodb', mongodbUrl: url.toString() },
    remove: async () => {
      const client = new MongoClient(url.toString());
      await client.connect();
      await client.db().dropDatabase();
      await client.close();
    }
  };
};

/** The backends the tests can reach: SQLite always, the others when their URL is given in the environment. */
export const BACKENDS: ReadonlyArray<{ readonly backend: DbBackend; readonly url: string | undefined; readonly available: boolean }> = [
  { backend: 'sqlite', url: undefined, available: true },
  { backend: 'postgres', url: process.env.TYPED_KEYS_POSTGRES_URL, available: process.env.TYPED_KEYS_POSTGRES_URL !== undefined },
  { backend: 'mongodb', url: process.env.TYPED_KEYS_MONGODB_URL, available: process.env.TYPED_KEYS_MONGODB_URL !== undefined }
];

/** An answer as the tests read it: the status, the headers and the body as text, since `JSON.parse` rounds Int64. */
export interface Answer {
  readonly status: number;
  readonly contentType: string;
  readonly location: string | null;
  readonly text: string;
  /** The body parsed with every integer above 2^53 kept as its digits (a string), so a rounded value cannot pass. */
  readonly json: Record<string, unknown>;
}

/** Parse JSON keeping each number's own digits when a JavaScript number could not hold them. */
export const parseExact = (text: string): unknown =>
  JSON.parse(text, (_key: string, value: unknown, context?: { readonly source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined && /^-?\d+$/.test(context.source)
      ? context.source
      : value
  );

export interface TypedKeyServer {
  readonly base: string;
  readonly request: (
    method: string,
    path: string,
    options?: { readonly headers?: Record<string, string>; readonly body?: string }
  ) => Promise<Answer>;
  readonly close: () => Promise<void>;
}

/** Start a server on a backend, with EntityEvent on. `first` is ENTITY_EVENT_SEQUENCE_START; null leaves it unset. */
export const startTypedKeyServer = async (
  backend: DbBackend,
  url: string | undefined,
  first: bigint | null = FIRST_SEQUENCE,
  existing?: { readonly dir: string; readonly database: TestDatabase }
): Promise<TypedKeyServer & { readonly dir: string; readonly database: TestDatabase }> => {
  const dir = existing?.dir ?? (await mkdtemp(join(tmpdir(), 'ref-server-typed-keys-')));
  const metadataPath = join(dir, 'metadata.json');
  await writeFile(metadataPath, JSON.stringify(TYPED_KEY_METADATA));
  const database =
    existing?.database ??
    (backend === 'sqlite'
      ? await sqliteDatabase(dir)
      : backend === 'postgres'
        ? await postgresDatabase(url ?? '')
        : await mongoDatabase(url ?? ''));

  // Vitest sets BASE_URL to "/", which the server would take as its public address. Links are derived from the request.
  const { BASE_URL: _viteBaseUrl, ...environment } = process.env;
  process.env = environment;
  const config = loadConfig({
    metadataPath,
    resources: ['Widget', 'Gadget', 'Part'],
    // No Lookup Resource: the metadata has no enumerations, and the event log then holds only what a test writes.
    enumMode: 'enum-type',
    entityEvent: true,
    entityEventResourceRecordUrl: true,
    compactionIntervalMs: 0,
    ...(first !== null && { entityEventSequenceStart: first }),
    ...database.overrides
  });
  const instance = await createApp({ config });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise<void>(done => server.once('listening', () => done()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base,
    dir,
    database,
    request: async (method, path, options = {}) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...(options.body !== undefined && { 'Content-Type': 'application/json' }), ...options.headers },
        ...(options.body !== undefined && { body: options.body })
      });
      const text = await response.text();
      const contentType = response.headers.get('content-type') ?? '';
      const parsed = contentType.startsWith('application/json') && text.length > 0 ? parseExact(text) : {};
      return {
        status: response.status,
        contentType,
        location: response.headers.get('location'),
        text,
        json: typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
      };
    },
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
    }
  };
};

/** Stop a server and remove its database and its folder. */
export const removeTypedKeyServer = async (
  server: TypedKeyServer & { readonly dir: string; readonly database: TestDatabase }
): Promise<void> => {
  await server.close();
  await server.database.remove();
  await rm(server.dir, { recursive: true, force: true });
};
