import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  NEXT_PAGE_OPTION,
  type RecordCheckBehaviors,
  getRecordReads,
  resetStore,
  seedCanaryRecord,
  seedEntityEvents,
  setRecordCheckBehaviors
} from '../src/entity-event/mock/handlers.js';
import { startMockEntityEventServer, stopMockEntityEventServer } from '../src/entity-event/mock/server.js';
import { runAllEntityEventScenarios } from '../src/entity-event/test-runner.js';
import type { EntityEventConfig, EntityEventTestReport } from '../src/entity-event/types.js';
import type { ScenarioResult, TestAssertion } from '../src/test-runner/types.js';

// The record check: for each record in a sample of events, the EntityEvent specification's Certification
// section asks that "either a record with ResourceName and ResourceRecordKey is returned OR an HTTP 404
// response indicating the record is no longer available". Its Consumer Visibility Workflow gives the two
// ways to ask. By key (`GET /Property('539')`) a record that is no longer available answers HTTP 404. In one
// query for several records (the `in` operator) the answer is HTTP 200 and those records are not in it,
// and "a record missing from the results is only known to be unavailable once every @odata.nextLink has
// been followed". So a record missing from the query for several is never a failure by itself: each
// missing key is asked for by key, and that answer decides.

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
        <Property Name="ListingKey" Type="Edm.String" Nullable="false"/>
        <Property Name="ListPrice" Type="Edm.Decimal"/>
        <Property Name="City" Type="Edm.String"/>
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
const RECORD_CHECK_SCENARIO = 'data-validation';
const VALID_SAMPLE_ASSERTION = 'Sampled records give a valid sample';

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

// The client retries a GET that answers 5xx, or gets no answer, five times with a randomized wait of up to
// 15.5 seconds in all. A test that makes one such request allows for it. The tests that need several
// error answers use HTTP 400, which the client does not retry.
const RETRIED_REQUEST_TIMEOUT_MS = 60_000;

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

/** Stores a record and an event pointing to it. The events carry no ResourceRecordUrl, so every read is the record check's own. */
const seedRecords = (keys: ReadonlyArray<string>, fields?: Readonly<Record<string, unknown>>): void => {
  for (const key of keys) seedCanaryRecord(key, { ListingKey: key, ListPrice: 100, City: 'Anytown', ...fields });
  seedEvents(keys);
};

const seedEvents = (keys: ReadonlyArray<string>, resourceName: string = RESOURCE): void =>
  seedEntityEvents(
    keys.map(key => ({ ResourceName: resourceName, ResourceRecordKey: key })),
    { recordUrls: false }
  );

const run = async (behaviors: RecordCheckBehaviors = {}): Promise<EntityEventTestReport> => {
  setRecordCheckBehaviors(behaviors);
  return runAllEntityEventScenarios(makeConfig());
};

const recordCheck = (report: EntityEventTestReport): ScenarioResult => {
  const scenario = report.scenarios.find(s => s.scenario === RECORD_CHECK_SCENARIO);
  if (!scenario) throw new Error(`The report has no ${RECORD_CHECK_SCENARIO} scenario`);
  return scenario;
};

const find = (report: EntityEventTestReport, description: string): TestAssertion | undefined =>
  recordCheck(report).assertions.find(a => a.description === description);

const byKeyPath = (key: string): string => `/${RESOURCE}('${key}')`;
const isCollectionQuery = (read: string): boolean => read.startsWith(`/${RESOURCE}?`);

describe('the query for several records comes first', () => {
  it('asks for the sampled keys in one query and asks for nothing by key when every record comes back', async () => {
    seedRecords(['p1', 'p2', 'p3']);

    const report = await run();

    expect(getRecordReads().filter(isCollectionQuery)).toHaveLength(1);
    expect(getRecordReads().filter(read => !isCollectionQuery(read))).toEqual([]);
    expect(recordCheck(report).passed).toBe(true);
    expect(report.dataValidation.eventsValidated).toBe(3);
    expect(report.dataValidation.notFoundCount).toBe(0);
    expect(find(report, VALID_SAMPLE_ASSERTION)?.status).toBe('pass');
  });

  it('does not follow @odata.nextLink', async () => {
    seedRecords(['p1', 'p2', 'p3']);

    await run({ batchOmitsKeys: ['p3'] });

    expect(getRecordReads().filter(read => read.includes(NEXT_PAGE_OPTION))).toEqual([]);
  });
});

describe('a record missing from the query for several is asked for by key', () => {
  it('asks by key for each missing key and for no other', async () => {
    seedRecords(['p1', 'p2', 'p3']);

    await run({ batchOmitsKeys: ['p2', 'p3'] });

    expect(getRecordReads().filter(read => !isCollectionQuery(read))).toEqual([byKeyPath('p2'), byKeyPath('p3')]);
  });

  it('a record returned by key is a valid sample and is not counted as not found', async () => {
    seedRecords(['p1', 'p2', 'p3']);

    const report = await run({ batchOmitsKeys: ['p3'] });

    expect(recordCheck(report).passed).toBe(true);
    expect(report.dataValidation.eventsValidated).toBe(3);
    expect(report.dataValidation.notFoundCount).toBe(0);
    expect(report.dataValidation.notFoundKeys).toEqual([]);
    expect(find(report, `${RESOURCE}('p3'): returned by key`)?.status).toBe('pass');
  });

  it('a record returned by key is validated, and a mismatch in it is a warning: it was never checked before', async () => {
    seedRecords(['p1']);
    seedRecords(['p2'], { ListPrice: 'not a number' });

    const report = await run({ batchOmitsKeys: ['p2'] });

    const mismatch = recordCheck(report).assertions.find(a => a.description.startsWith('ListPrice: type mismatch'));
    expect(mismatch?.status).toBe('warn');
    expect(mismatch?.description).toContain('newly checked, the record was reached by key');
    expect(recordCheck(report).passed).toBe(true);
  });

  it('a mismatch in a record from the query for several still fails, as it did before', async () => {
    seedRecords(['p1'], { ListPrice: 'not a number' });

    const report = await run();

    expect(recordCheck(report).passed).toBe(false);
    expect(find(report, 'ListPrice: type mismatch')?.status).toBe('fail');
  });

  it('an HTTP 404 by key is a valid sample: the record is no longer available', async () => {
    seedRecords(['p1']);
    seedEvents(['gone']);

    const report = await run();

    expect(recordCheck(report).passed).toBe(true);
    expect(report.dataValidation.notFoundKeys).toEqual([{ resource: RESOURCE, key: 'gone' }]);
    const gone = find(report, `${RESOURCE}('gone'): no longer available`);
    expect(gone?.status).toBe('pass');
    expect(gone?.actual).toBe('HTTP 404');
  });

  it('a sample in which every record answers HTTP 404 is a valid sample', async () => {
    seedEvents(['gone-1', 'gone-2']);

    const report = await run();

    expect(recordCheck(report).passed).toBe(true);
    expect(report.dataValidation.notFoundCount).toBe(2);
    expect(find(report, VALID_SAMPLE_ASSERTION)?.status).toBe('pass');
  });
});

describe('any other answer by key is a server error, reported as a warning', () => {
  it.each([500, 400])(
    'an HTTP %i names the key and the status and does not fail the check',
    async status => {
      seedRecords(['p1', 'p2']);

      const report = await run({ batchOmitsKeys: ['p2'], keyStatuses: { p2: status } });

      expect(recordCheck(report).passed).toBe(true);
      const warning = find(report, `${RESOURCE}('p2'): server error on the request by key`);
      expect(warning?.status).toBe('warn');
      expect(warning?.actual).toBe(`HTTP ${status}`);
      expect(report.dataValidation.warnings.some(w => w.includes(`${RESOURCE}('p2')`) && w.includes(`HTTP ${status}`))).toBe(true);
      // A server error says nothing about whether the record exists, so it is not counted as not found.
      expect(report.dataValidation.notFoundKeys).toEqual([]);
      expect(report.dataValidation.eventsValidated).toBe(1);
    },
    RETRIED_REQUEST_TIMEOUT_MS
  );

  it(
    'a request by key that gets no answer names the key and does not fail the check',
    async () => {
      seedRecords(['p1', 'p2']);

      const report = await run({ batchOmitsKeys: ['p2'], keyDropsConnection: ['p2'] });

      expect(recordCheck(report).passed).toBe(true);
      const warning = find(report, `${RESOURCE}('p2'): server error on the request by key`);
      expect(warning?.status).toBe('warn');
      expect(warning?.actual).toMatch(/^no response/);
      expect(report.dataValidation.notFoundKeys).toEqual([]);
    },
    RETRIED_REQUEST_TIMEOUT_MS
  );
});

describe('a failed query for several records falls back to asking by key', () => {
  it(
    'asks for every key by key instead of reading every record as gone',
    async () => {
      seedRecords(['p1', 'p2']);

      const report = await run({ batchStatus: 500 });

      expect(getRecordReads().filter(read => !isCollectionQuery(read))).toEqual([byKeyPath('p1'), byKeyPath('p2')]);
      expect(recordCheck(report).passed).toBe(true);
      expect(report.dataValidation.eventsValidated).toBe(2);
      expect(report.dataValidation.notFoundCount).toBe(0);
      const warning = find(report, `${RESOURCE}: the query for several records failed`);
      expect(warning?.status).toBe('warn');
      expect(warning?.actual).toBe('HTTP 500');
    },
    RETRIED_REQUEST_TIMEOUT_MS
  );
});

describe('no valid sample fails the check', () => {
  it('fails when every record read answers with an error', async () => {
    seedRecords(['p1', 'p2']);

    const report = await run({ noValidSampleStatus: 400 });

    const scenario = recordCheck(report);
    expect(scenario.passed).toBe(false);
    // The one failure is the missing sample. Each record's own answer stays a warning.
    expect(scenario.assertions.filter(a => a.status === 'fail').map(a => a.description)).toEqual([VALID_SAMPLE_ASSERTION]);
    expect(find(report, VALID_SAMPLE_ASSERTION)?.actual).toBe('0 of 2 sampled records');
    expect(find(report, `${RESOURCE}('p1'): server error on the request by key`)?.status).toBe('warn');
    expect(find(report, `${RESOURCE}('p2'): server error on the request by key`)?.status).toBe('warn');
    expect(report.summary.failed).toBe(1);
  });

  it('one valid sample among server errors is enough', async () => {
    seedRecords(['p1', 'p2', 'p3']);

    const report = await run({ batchStatus: 400, keyStatuses: { p1: 400, p2: 400 } });

    expect(recordCheck(report).passed).toBe(true);
    expect(find(report, VALID_SAMPLE_ASSERTION)?.actual).toBe('1 of 3 sampled records');
  });
});

describe('a ResourceName that is not in the metadata', () => {
  it('stays a warning that does not fail the check', async () => {
    seedRecords(['p1']);
    seedEvents(['m1'], 'Member');

    const report = await run();

    expect(recordCheck(report).passed).toBe(true);
    expect(find(report, 'Member: not found in metadata')?.status).toBe('warn');
    expect(find(report, VALID_SAMPLE_ASSERTION)?.actual).toBe('1 of 1 sampled records');
  });
});
