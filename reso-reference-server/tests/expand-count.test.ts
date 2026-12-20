/**
 * `$count=true` with `$expand`: the total is counted the same way with or without an expansion. The window column
 * carries it on every row, so when no row comes back (nothing matched, or `$skip` is past the end) a separate COUNT has
 * to. Without that, an `$expand` query that matched nothing answered with no `@odata.count` at all.
 *
 * SQLite runs for real on an in-memory database. PostgreSQL is read from the queries the layer builds, as
 * expand-filter.test.ts reads them.
 */
import { parseExpand } from '@reso-standards/odata-expression-parser';
import Database from 'better-sqlite3';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { NavigationPropertyBinding, ResourceContext } from '../src/db/data-access.js';
import { createPostgresDal } from '../src/db/postgres-dal.js';
import { createSqliteDal } from '../src/db/sqlite-dal.js';
import type { ResoField } from '../src/metadata/types.js';

const field = (resourceName: string, fieldName: string, type: string): ResoField => ({ resourceName, fieldName, type }) as ResoField;

const media: NavigationPropertyBinding = {
  name: 'Media',
  targetResource: 'Media',
  targetKeyField: 'MediaKey',
  targetFields: [
    field('Media', 'MediaKey', 'Edm.String'),
    field('Media', 'ResourceName', 'Edm.String'),
    field('Media', 'ResourceRecordKey', 'Edm.String')
  ],
  foreignKey: { strategy: 'resource-record-key' },
  isCollection: true
};
const orgCtx: ResourceContext = {
  resource: 'Organization',
  keyField: 'OrganizationKey',
  fields: [field('Organization', 'OrganizationKey', 'Edm.String'), field('Organization', 'OrganizationName', 'Edm.String')],
  navigationBindings: [media]
};

const sqlite = () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE "Organization" ("OrganizationKey" TEXT PRIMARY KEY, "OrganizationName" TEXT);
    CREATE TABLE "Media" ("MediaKey" TEXT PRIMARY KEY, "ResourceName" TEXT, "ResourceRecordKey" TEXT);
    INSERT INTO "Organization" VALUES ('O1', 'One'), ('O2', 'Two');
    INSERT INTO "Media" VALUES ('M1', 'Organization', 'O1'), ('M2', 'Organization', 'O1');
  `);
  return createSqliteDal(db);
};

describe('SQLite – $count with $expand, on real queries', () => {
  it('counts the matching parents when some come back', async () => {
    const result = await sqlite().queryCollection(orgCtx, { $count: true, $expand: parseExpand('Media') });
    expect(result.count).toBe(2);
    expect(result.value).toHaveLength(2);
  });

  it('counts zero when nothing matches, as the same query without $expand does', async () => {
    const dal = sqlite();
    const filter = "OrganizationKey eq 'nobody'";
    const expanded = await dal.queryCollection(orgCtx, { $filter: filter, $count: true, $expand: parseExpand('Media') });
    const plain = await dal.queryCollection(orgCtx, { $filter: filter, $count: true });
    expect(expanded).toEqual({ value: [], count: 0 });
    expect(plain).toEqual({ value: [], count: 0 });
  });

  it('counts every match when $skip is past the end', async () => {
    // $top as the request handler always sets it: the page size.
    const result = await sqlite().queryCollection(orgCtx, { $count: true, $top: 10, $skip: 5, $expand: parseExpand('Media') });
    expect(result).toEqual({ value: [], count: 2 });
  });

  it('leaves the count out when it was not asked for', async () => {
    const result = await sqlite().queryCollection(orgCtx, { $filter: "OrganizationKey eq 'nobody'", $expand: parseExpand('Media') });
    expect(result).toEqual({ value: [] });
  });
});

describe('PostgreSQL – $count with $expand, in the queries it builds', () => {
  it('runs a COUNT with the filter’s parameters when the page comes back empty', async () => {
    const calls: { sql: string; values: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        calls.push({ sql, values });
        return sql.startsWith('SELECT COUNT(*)') ? { rows: [{ cnt: '0' }] } : { rows: [] };
      }
    } as unknown as pg.Pool;
    const result = await createPostgresDal(pool).queryCollection(orgCtx, {
      $filter: "OrganizationKey eq 'nobody'",
      $count: true,
      $expand: parseExpand('Media')
    });
    expect(result).toEqual({ value: [], count: 0 });
    const count = calls.find(call => call.sql.startsWith('SELECT COUNT(*)'));
    expect(count?.sql).toMatch(/FROM "Organization" \w+ WHERE /);
    expect(count?.values).toEqual(['nobody']);
  });
});
