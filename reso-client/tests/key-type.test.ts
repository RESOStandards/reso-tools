import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteEntity } from '../src/crud/delete.js';
import { isKeyTypeError, resolveKeyType } from '../src/crud/key-type.js';
import { readEntity } from '../src/crud/read.js';
import { replaceEntity } from '../src/crud/replace.js';
import { updateEntity } from '../src/crud/update.js';
import { createClient } from '../src/http/client.js';
import type { ClientConfig, ODataClient } from '../src/types.js';
import { type MockReply, type MockServer, type RecordedRequest, startMockServer } from './helpers/mock-server.js';

const NS = 'org.reso.metadata';

const METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices>
<Schema Namespace="${NS}" xmlns="http://docs.oasis-open.org/odata/ns/edm">
  <EntityType Name="Property"><Key><PropertyRef Name="ListingKey"/></Key><Property Name="ListingKey" Type="Edm.String"/></EntityType>
  <EntityType Name="EntityEvent"><Key><PropertyRef Name="EntityEventSequence"/></Key><Property Name="EntityEventSequence" Type="Edm.Int64"/></EntityType>
  <EntityType Name="Pair"><Key><PropertyRef Name="Left"/><PropertyRef Name="Right"/></Key>
    <Property Name="Left" Type="Edm.String"/><Property Name="Right" Type="Edm.Int32"/></EntityType>
  <EntityType Name="Coded"><Key><PropertyRef Name="Code"/></Key><Property Name="Code" Type="${NS}.CodeDefinition"/></EntityType>
  <EntityContainer Name="Default">
    <EntitySet Name="Property" EntityType="${NS}.Property"/><EntitySet Name="EntityEvent" EntityType="${NS}.EntityEvent"/>
    <EntitySet Name="Pair" EntityType="${NS}.Pair"/><EntitySet Name="Coded" EntityType="${NS}.Coded"/>
  </EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

const METADATA_PATH = '/$metadata';

// No pacing, and a 404 is terminal, so a refused $metadata is not retried.
const resilience: ClientConfig['resilience'] = {
  governor: { ratePerSec: 0, burst: 0 },
  backoff: { baseMs: 1, maxMs: 5, maxRetries: 0 },
  defaultRetryWaitMs: 5,
  maxRetryWaitMs: 1_000,
  timeoutMs: 2_000
};

const INT64_ABOVE_2_53 = '9007199254740993';

describe('entity functions: the key is written from the type $metadata declares', () => {
  let server: MockServer;
  const serveMetadata = (req: RecordedRequest): MockReply =>
    req.url === METADATA_PATH
      ? { status: 200, headers: { 'content-type': 'application/xml' }, rawBody: METADATA }
      : { status: 200, body: {} };

  beforeAll(async () => {
    server = await startMockServer();
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    server.reset();
    server.setHandler(serveMetadata);
  });

  const makeClient = (): Promise<ODataClient> =>
    createClient({ baseUrl: server.url, auth: { mode: 'token', authToken: 'test' }, resilience });
  const paths = (): ReadonlyArray<string> => server.requests.map(r => r.url);
  const metadataRequests = (): number => server.requests.filter(r => r.url === METADATA_PATH).length;

  it('writes an Edm.Int64 key bare, every digit, after reading $metadata as XML', async () => {
    const client = await makeClient();
    await readEntity(client, 'EntityEvent', BigInt(INT64_ABOVE_2_53));
    expect(paths()).toEqual([METADATA_PATH, `/EntityEvent(${INT64_ABOVE_2_53})`]);
    expect(server.requests[0].headers.accept).toBe('application/xml');
  });

  it('writes an Edm.String key quoted, a quote doubled and a slash encoded, even when it looks like a number', async () => {
    const client = await makeClient();
    await updateEntity(client, 'Property', "O'Neil/1", { City: 'X' });
    await readEntity(client, 'Property', 123);
    expect(paths().slice(1)).toEqual(["/Property('O''Neil%2F1')", "/Property('123')"]);
  });

  it('reads $metadata once for the life of a client', async () => {
    const client = await makeClient();
    await readEntity(client, 'EntityEvent', 1);
    await updateEntity(client, 'Property', 'A', {});
    await replaceEntity(client, 'Property', 'B', {});
    await deleteEntity(client, 'EntityEvent', 2);
    expect(metadataRequests()).toBe(1);
    expect(paths().slice(1)).toEqual(['/EntityEvent(1)', "/Property('A')", "/Property('B')", '/EntityEvent(2)']);
  });

  it('takes a keyType the caller gives and does not read $metadata', async () => {
    const client = await makeClient();
    await readEntity(client, 'Anything', '42', { keyType: 'Edm.Int32' });
    expect(paths()).toEqual(['/Anything(42)']);
  });

  it('refuses when $metadata cannot be read, sends no entity request, and tries $metadata again on the next call', async () => {
    const client = await makeClient();
    server.setHandler(() => ({ status: 404, body: {} }));
    const refused = await readEntity(client, 'EntityEvent', 1).catch((err: unknown) => err);
    expect(isKeyTypeError(refused) && refused.keyTypeProblem).toBe('metadata');
    expect(paths()).toEqual([METADATA_PATH]);

    server.setHandler(serveMetadata);
    await readEntity(client, 'EntityEvent', 1);
    expect(paths()).toEqual([METADATA_PATH, METADATA_PATH, '/EntityEvent(1)']);
  });

  it('refuses a resource $metadata has no key for, a compound key and a key type no literal can be written for', async () => {
    const client = await makeClient();
    const problem = (resource: string) =>
      readEntity(client, resource, '1').then(
        () => 'sent',
        (err: unknown) => (isKeyTypeError(err) ? err.keyTypeProblem : String(err))
      );
    expect(await problem('Teams')).toBe('resource');
    expect(await problem('Pair')).toBe('compound');
    expect(await problem('Coded')).toBe('type');
    expect(paths()).toEqual([METADATA_PATH]);
  });

  it('reads $metadata on each call for a client createClient did not make', async () => {
    const made = await makeClient();
    const bare: ODataClient = { baseUrl: `${server.url}/`, request: made.request };
    expect(await resolveKeyType(bare, 'EntityEvent')).toBe('Edm.Int64');
    expect(await resolveKeyType(bare, 'Property')).toBe('Edm.String');
    expect(metadataRequests()).toBe(2);
  });
});
