import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getRecordReads, resetStore, seedCanaryRecord, seedEntityEvents } from '../src/entity-event/mock/handlers.js';
import { startMockEntityEventServer, stopMockEntityEventServer } from '../src/entity-event/mock/server.js';
import { runAllEntityEventScenarios } from '../src/entity-event/test-runner.js';
import type { EntityEventConfig } from '../src/entity-event/types.js';
import type { TestAssertion } from '../src/test-runner/types.js';

// A server whose resource has a numeric key. The key's type comes from its metadata, and every request the
// record check and the canary writes make names a record without quotes: `ListingKey in (1,2)` and
// `Property(1)`. The mock follows its metadata, so a quoted numeric key is answered 400. The keys are above
// 2^53, where a JavaScript number no longer holds an integer exactly.

const METADATA_XML = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="org.reso.metadata" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="EntityEvent">
        <Key><PropertyRef Name="EntityEventSequence"/></Key>
        <Property Name="EntityEventSequence" Type="Edm.Int64" Nullable="false"/>
        <Property Name="ResourceName" Type="Edm.String"/>
        <Property Name="ResourceRecordKey" Type="Edm.String"/>
        <Property Name="ResourceRecordUrl" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Property">
        <Key><PropertyRef Name="ListingKey"/></Key>
        <Property Name="ListingKey" Type="Edm.Int64" Nullable="false"/>
        <Property Name="ListPrice" Type="Edm.Decimal"/>
        <Property Name="BedroomsTotal" Type="Edm.Int32"/>
        <Property Name="BathroomsTotalInteger" Type="Edm.Int32"/>
        <Property Name="AccessibilityFeatures" Type="Collection(Edm.String)"/>
        <Property Name="ModificationTimestamp" Type="Edm.DateTimeOffset"/>
      </EntityType>
      <EntityContainer Name="Default">
        <EntitySet Name="EntityEvent" EntityType="org.reso.metadata.EntityEvent"/>
        <EntitySet Name="Property" EntityType="org.reso.metadata.Property"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

const RESOURCE = 'Property';
const STORED = 9007199254740995n;
const GONE = 9007199254740997n;

let server: Server;
let serverUrl: string;

beforeAll(async () => {
  const mock = await startMockEntityEventServer({ metadataXml: METADATA_XML, canaryResource: RESOURCE, port: 0 });
  server = mock.server;
  serverUrl = mock.url;
});

afterAll(async () => {
  await stopMockEntityEventServer(server);
});

beforeEach(() => {
  resetStore();
});

const makeConfig = (overrides?: Partial<EntityEventConfig>): EntityEventConfig => ({
  serverUrl,
  auth: { mode: 'token', authToken: 'test-token' },
  mode: 'observe',
  writableResource: RESOURCE,
  maxEvents: 1000,
  batchSize: 100,
  pollIntervalMs: 50,
  pollTimeoutMs: 100,
  strict: false,
  ...overrides
});

const recordCheck = async (config: EntityEventConfig): Promise<ReadonlyArray<TestAssertion>> =>
  (await runAllEntityEventScenarios(config)).scenarios.find(s => s.scenario === 'data-validation')?.assertions ?? [];

const reads = (): ReadonlyArray<string> => getRecordReads().map(read => decodeURIComponent(read));

describe('the record check on a resource with a numeric key', () => {
  it('the mock answers 400 for a quoted key, as a key and in a list', async () => {
    seedCanaryRecord(String(STORED), { ListingKey: STORED, ListPrice: 100 });
    const get = (path: string): Promise<Response> => fetch(`${serverUrl}${path}`);

    expect((await get(`/${RESOURCE}('${STORED}')`)).status).toBe(400);
    expect((await get(`/${RESOURCE}(${STORED})`)).status).toBe(200);
    expect((await get(`/${RESOURCE}?$filter=${encodeURIComponent(`ListingKey in ('${STORED}')`)}`)).status).toBe(400);
    expect((await get(`/${RESOURCE}?$filter=${encodeURIComponent(`ListingKey in (${STORED})`)}`)).status).toBe(200);
  });

  it('writes the key list and the request by key without quotes', async () => {
    seedCanaryRecord(String(STORED), { ListingKey: STORED, ListPrice: 100 });
    seedEntityEvents(
      [
        { ResourceName: RESOURCE, ResourceRecordKey: String(STORED) },
        { ResourceName: RESOURCE, ResourceRecordKey: String(GONE) }
      ],
      { recordUrls: false }
    );

    const assertions = await recordCheck(makeConfig());

    expect(reads()).toEqual([`/${RESOURCE}?$filter=ListingKey in (${STORED},${GONE})`, `/${RESOURCE}(${GONE})`]);
    expect(assertions.filter(a => a.status === 'fail')).toEqual([]);
    expect(assertions.find(a => a.description === `${RESOURCE}(${GONE}): no longer available`)?.status).toBe('pass');
    expect(assertions.find(a => a.description === 'Sampled records give a valid sample')?.actual).toBe('2 of 2 sampled records');
  });

  it('matches a returned key above 2^53 exactly, so the record is not asked for a second time', async () => {
    // A number reads 9007199254740995 as 9007199254740996. Compared that way, the record the query returned
    // would look missing and be asked for again by key.
    expect(String(Number(STORED))).not.toBe(String(STORED));
    seedCanaryRecord(String(STORED), { ListingKey: STORED, ListPrice: 100 });
    seedEntityEvents([{ ResourceName: RESOURCE, ResourceRecordKey: String(STORED) }], { recordUrls: false });

    await recordCheck(makeConfig());

    expect(reads()).toEqual([`/${RESOURCE}?$filter=ListingKey in (${STORED})`]);
  });

  it('writes a key that is not a number as the metadata declares it, and says so', async () => {
    seedEntityEvents([{ ResourceName: RESOURCE, ResourceRecordKey: 'abc' }], { recordUrls: false });

    const assertions = await recordCheck(makeConfig());

    // Never quoted as a fallback: the key is Edm.Int64 in the metadata.
    expect(reads()).toEqual([`/${RESOURCE}?$filter=ListingKey in (abc)`, `/${RESOURCE}(abc)`]);
    const reported = assertions.find(a => a.description.includes('is not a valid Edm.Int64 literal'));
    expect(reported?.status).toBe('warn');
    expect(reported?.description).toContain(`${RESOURCE}(abc)`);
    expect(reported?.description).toContain('ListingKey is Edm.Int64 in the metadata');
  });

  it('follows ResourceRecordUrl whether the server wrote the key quoted or bare', async () => {
    seedCanaryRecord(String(STORED), { ListingKey: STORED, ListPrice: 100 });
    seedEntityEvents([{ ResourceName: RESOURCE, ResourceRecordKey: String(STORED) }]);

    const assertions = await recordCheck(makeConfig());

    expect(assertions.find(a => a.description === `ResourceRecordUrl for ${RESOURCE}(${STORED}): fetchable`)?.status).toBe('pass');
  });
});

describe('the canary writes on a resource with a numeric key', () => {
  it('passes every scenario in full mode, naming the created record without quotes', async () => {
    seedCanaryRecord(String(STORED), { ListingKey: STORED, ListPrice: 100 });
    seedEntityEvents([{ ResourceName: RESOURCE, ResourceRecordKey: String(STORED) }]);

    const report = await runAllEntityEventScenarios(makeConfig({ mode: 'full', payloadsDir: `${import.meta.dirname}/../sample-payloads` }));

    expect(report.scenarios.filter(s => !s.passed).map(s => s.scenario)).toEqual([]);
    const created = report.scenarios
      .find(s => s.scenario === 'create-triggers-event')
      ?.assertions.find(a => a.description === 'Created record key extracted');
    expect(created?.actual).toMatch(/^\d+$/);
    // The follow-up GET after the delete, and the record check's request by key, are both bare.
    expect(reads().filter(read => read.startsWith(`/${RESOURCE}(`))).toEqual(expect.arrayContaining([`/${RESOURCE}(${created?.actual})`]));
    expect(reads().some(read => read.includes("('"))).toBe(false);
  });
});
