import { mkdtemp, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runAllScenarios } from '../src/add-edit/test-runner.js';

// Add/Edit on a resource whose key is numeric. The key's type comes from the server's metadata, so an update
// and a delete name their record without quotes: `Property(123)`. The server here follows its metadata: a quoted
// key is answered 400. Its keys are above 2^53, where a JavaScript number no longer holds an integer exactly.

const METADATA_XML = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="org.reso.metadata" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Property">
        <Key><PropertyRef Name="ListingKey"/></Key>
        <Property Name="ListingKey" Type="Edm.Int64" Nullable="false"/>
        <Property Name="ListPrice" Type="Edm.Decimal"/>
        <Property Name="ModificationTimestamp" Type="Edm.DateTimeOffset"/>
      </EntityType>
      <EntityContainer Name="Default">
        <EntitySet Name="Property" EntityType="org.reso.metadata.Property"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

const FIRST_KEY = 16306586587758593n;
const BY_KEY = /^\/Property\((.*)\)$/;
const BARE_INTEGER = /^\d+$/;

let server: Server;
let serverUrl: string;
let nextKey = FIRST_KEY;
const store = new Map<string, number>();
const sent: string[] = [];

/** A record as JSON text, with every digit of its key on the wire. */
const recordJson = (key: string, listPrice: number): string =>
  `{"@odata.context":"${serverUrl}/$metadata#Property/$entity","@odata.id":"${serverUrl}/Property(${key})","@odata.editLink":"${serverUrl}/Property(${key})","@odata.etag":"W/\\"1\\"","ListingKey":${key},"ListPrice":${listPrice}}`;

const readBody = async (request: AsyncIterable<Buffer>): Promise<{ readonly ListPrice?: number }> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf-8');
  return text === '' ? {} : (JSON.parse(text) as { readonly ListPrice?: number });
};

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const path = decodeURIComponent(request.url ?? '');
    sent.push(`${request.method} ${path}`);
    const body = await readBody(request);
    const minimal = String(request.headers.prefer ?? '').includes('return=minimal');
    const answer = (status: number, headers: Record<string, string> = {}, text = ''): void => {
      response.writeHead(status, { 'OData-Version': '4.01', ...(text === '' ? {} : { 'Content-Type': 'application/json' }), ...headers });
      response.end(text);
    };
    const success = (status: number, key: string, listPrice: number): void =>
      minimal
        ? answer(204, { EntityId: key, Location: `${serverUrl}/Property(${key})`, 'Preference-Applied': 'return=minimal' })
        : answer(
            status,
            { EntityId: key, Location: `${serverUrl}/Property(${key})`, 'Preference-Applied': 'return=representation' },
            recordJson(key, listPrice)
          );

    if (request.method === 'POST' && path === '/Property') {
      const key = String(nextKey++);
      store.set(key, body.ListPrice ?? 0);
      success(201, key, body.ListPrice ?? 0);
      return;
    }
    const written = path.match(BY_KEY)?.[1];
    if (written === undefined) return answer(404);
    // The key is Edm.Int64: anything but a bare integer, a quoted key included, is not a valid literal.
    if (!BARE_INTEGER.test(written)) return answer(400, {}, '{"error":{"code":"400","message":"ListingKey is Edm.Int64"}}');
    const stored = store.get(written);
    if (stored === undefined) return answer(404);
    if (request.method === 'GET') return answer(200, {}, recordJson(written, stored));
    if (request.method === 'PATCH') {
      store.set(written, body.ListPrice ?? stored);
      return success(200, written, body.ListPrice ?? stored);
    }
    if (request.method === 'DELETE') {
      store.delete(written);
      return answer(204);
    }
    answer(405);
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  serverUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  sent.length = 0;
  store.clear();
  nextKey = FIRST_KEY;
});

const folderOf = async (files: Readonly<Record<string, unknown>>): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'add-edit-numeric-key-'));
  await Promise.all(Object.entries(files).map(([file, body]) => writeFile(join(dir, file), JSON.stringify(body))));
  return dir;
};

describe('Add/Edit on a resource with a numeric key', () => {
  it('updates and deletes the record it created by a bare key, with every digit', async () => {
    const dir = await folderOf({
      'create-succeeds.json': { ListPrice: 100 },
      'create-fails.json': { ListPrice: -1 },
      'update-succeeds.json': { ListPrice: 200 },
      'update-fails.json': { ListPrice: -1 },
      'delete-succeeds.json': {},
      'delete-fails.json': { id: '1' }
    });
    const metadataPath = join(dir, 'metadata.xml');
    await writeFile(metadataPath, METADATA_XML);

    const report = await runAllScenarios({
      serverUrl,
      resource: 'Property',
      payloadsDir: dir,
      metadataPath,
      auth: { mode: 'token', authToken: 'test-token' },
      actions: ['create', 'update', 'delete'],
      formats: { create: ['representation'], update: ['representation'] }
    });

    // Every request by key is bare. A number would have rounded the key to 16306586587758592.
    const byKey = sent.filter(line => line.includes('/Property('));
    expect(byKey.length).toBeGreaterThan(0);
    expect(byKey.filter(line => line.includes("'"))).toEqual([]);
    expect(sent).toContain(`PATCH /Property(${FIRST_KEY})`);
    expect(sent).toContain(`DELETE /Property(${FIRST_KEY})`);
    expect(sent).toContain('DELETE /Property(1)');
    expect(sent.some(line => line.includes('16306586587758592'))).toBe(false);

    const succeeded = (scenario: string): boolean | undefined => report.scenarios.find(s => s.scenario === scenario)?.passed;
    expect(succeeded('update-succeeds-representation')).toBe(true);
    expect(succeeded('delete-succeeds')).toBe(true);
    expect(succeeded('delete-fails')).toBe(true);
    expect(store.size).toBe(0);
  });
});
