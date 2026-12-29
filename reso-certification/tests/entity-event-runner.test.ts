import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FIRST_SEQUENCE,
  getEntityEventKeyRequests,
  resetStore,
  seedEntityEvents,
  setNextSequence
} from '../src/entity-event/mock/handlers.js';
import { startMockEntityEventServer, stopMockEntityEventServer } from '../src/entity-event/mock/server.js';
import { runAllEntityEventScenarios } from '../src/entity-event/test-runner.js';
import type { EntityEventConfig } from '../src/entity-event/types.js';

// ── Sample metadata XML with EntityEvent + Property ──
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

let server: Server;
let serverUrl: string;

beforeAll(async () => {
  const mock = await startMockEntityEventServer({
    metadataXml: METADATA_XML,
    canaryResource: 'Property',
    port: 0
  });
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
  writableResource: 'Property',
  maxEvents: 1000,
  batchSize: 100,
  pollIntervalMs: 100,
  pollTimeoutMs: 500,
  strict: false,
  ...overrides
});

describe('observe mode', () => {
  it('passes all both-mode scenarios with seeded events', async () => {
    // Seed some events
    seedEntityEvents([
      { ResourceName: 'Property', ResourceRecordKey: 'p1' },
      { ResourceName: 'Property', ResourceRecordKey: 'p2' },
      { ResourceName: 'Member', ResourceRecordKey: 'm1' }
    ]);

    const report = await runAllEntityEventScenarios(makeConfig());

    expect(report.mode).toBe('observe');
    expect(report.resource).toBe('EntityEvent');

    // metadata-valid should pass
    const metadataScenario = report.scenarios.find(s => s.scenario === 'metadata-valid');
    expect(metadataScenario?.passed).toBe(true);

    // read-only-enforced should pass
    const readOnlyScenario = report.scenarios.find(s => s.scenario === 'read-only-enforced');
    expect(readOnlyScenario?.passed).toBe(true);

    // event-structure should pass
    const structureScenario = report.scenarios.find(s => s.scenario === 'event-structure');
    expect(structureScenario?.passed).toBe(true);

    // sequence-monotonic should pass
    const sequenceScenario = report.scenarios.find(s => s.scenario === 'sequence-monotonic');
    expect(sequenceScenario?.passed).toBe(true);

    // query-filter should pass
    const filterScenario = report.scenarios.find(s => s.scenario === 'query-filter');
    expect(filterScenario?.passed).toBe(true);

    // query-count should pass
    const countScenario = report.scenarios.find(s => s.scenario === 'query-count');
    expect(countScenario?.passed).toBe(true);
  });

  it('does not include full-mode scenarios in observe mode', async () => {
    seedEntityEvents([{ ResourceName: 'Property', ResourceRecordKey: 'p1' }]);

    const report = await runAllEntityEventScenarios(makeConfig());

    const scenarioNames = report.scenarios.map(s => s.scenario);
    expect(scenarioNames).not.toContain('create-triggers-event');
    expect(scenarioNames).not.toContain('update-triggers-event');
    expect(scenarioNames).not.toContain('delete-triggers-event');
  });

  it('handles empty EntityEvent table gracefully', async () => {
    const report = await runAllEntityEventScenarios(makeConfig());

    // Should not crash, metadata and read-only should still pass
    const metadataScenario = report.scenarios.find(s => s.scenario === 'metadata-valid');
    expect(metadataScenario?.passed).toBe(true);

    const readOnlyScenario = report.scenarios.find(s => s.scenario === 'read-only-enforced');
    expect(readOnlyScenario?.passed).toBe(true);
  });

  it('reports data validation results', async () => {
    seedEntityEvents([
      { ResourceName: 'Property', ResourceRecordKey: 'p1' },
      { ResourceName: 'Property', ResourceRecordKey: 'p2' }
    ]);

    const report = await runAllEntityEventScenarios(makeConfig());

    expect(report.dataValidation.totalEvents).toBe(2);
    expect(report.dataValidation.uniqueResources).toContain('Property');
    // The mock's sequences start above 2^53, so the range is their exact digits.
    expect(report.dataValidation.sequenceRange).toEqual({ min: String(FIRST_SEQUENCE), max: String(FIRST_SEQUENCE + 1n) });
  });
});

describe('full mode', () => {
  it('runs canary write scenarios and verifies EntityEvent entries', async () => {
    // Seed some initial events
    seedEntityEvents([{ ResourceName: 'Property', ResourceRecordKey: 'p1' }]);

    const report = await runAllEntityEventScenarios(
      makeConfig({
        mode: 'full',
        payloadsDir: `${import.meta.dirname}/../sample-payloads`
      })
    );

    expect(report.mode).toBe('full');

    // Create scenario should pass
    const createScenario = report.scenarios.find(s => s.scenario === 'create-triggers-event');
    expect(createScenario?.passed).toBe(true);

    // Update scenario should pass
    const updateScenario = report.scenarios.find(s => s.scenario === 'update-triggers-event');
    expect(updateScenario?.passed).toBe(true);

    // Delete scenario should pass
    const deleteScenario = report.scenarios.find(s => s.scenario === 'delete-triggers-event');
    expect(deleteScenario?.passed).toBe(true);
  });

  it('incremental sync finds new events after canary writes', async () => {
    const report = await runAllEntityEventScenarios(
      makeConfig({
        mode: 'full',
        payloadsDir: `${import.meta.dirname}/../sample-payloads`
      })
    );

    const syncScenario = report.scenarios.find(s => s.scenario === 'incremental-sync');
    expect(syncScenario?.passed).toBe(true);
  });
});

describe('incremental-sync on a log longer than maxEvents', () => {
  // The sample is the oldest `maxEvents` events. The baseline used to be the highest sequence among
  // them, so on a longer log every later event counted as new and the scenario could not fail.
  const seedLog = (count: number): void =>
    seedEntityEvents(Array.from({ length: count }, (_, i) => ({ ResourceName: 'Property', ResourceRecordKey: `seed-${i + 1}` })));

  it('observe mode reports no new events when nothing is written', async () => {
    seedLog(30);
    const report = await runAllEntityEventScenarios(makeConfig({ maxEvents: 10 }));
    const assertions = report.scenarios.find(s => s.scenario === 'incremental-sync')?.assertions ?? [];
    expect(assertions.map(a => a.description)).not.toContain('New events have sequences greater than high water mark');
    expect(assertions.find(a => a.description === 'New events observed during poll window')?.status).toBe('warn');
  });

  it("full mode's new events are the canary's own", async () => {
    seedLog(30);
    const report = await runAllEntityEventScenarios(
      makeConfig({ mode: 'full', maxEvents: 10, payloadsDir: `${import.meta.dirname}/../sample-payloads` })
    );
    const sync = report.scenarios.find(s => s.scenario === 'incremental-sync');
    expect(sync?.passed).toBe(true);
    const above = sync?.assertions.find(a => a.description === 'New event sequences > high water mark');
    // The 30th seeded event is the baseline and the canary's first event is the one after it, digit for digit.
    expect(above?.expected).toBe(`> ${FIRST_SEQUENCE + 29n}`);
    expect(above?.actual).toBe(`min: ${FIRST_SEQUENCE + 30n}`);
  });
});

// EntityEventSequence is the key of EntityEvent and is Edm.Int64. The mock follows its metadata: a quoted key is
// answered 400, and its sequences start above 2^53, where a JavaScript number no longer holds an integer exactly.
describe('a numeric key is never quoted', () => {
  const get = (path: string): Promise<Response> => fetch(`${serverUrl}${path}`, { headers: { Authorization: 'Bearer test-token' } });

  it('the mock answers 400 for a quoted EntityEventSequence and 200 for a bare one', async () => {
    seedEntityEvents([{ ResourceName: 'Property', ResourceRecordKey: 'p1' }]);

    expect((await get(`/EntityEvent('${FIRST_SEQUENCE}')`)).status).toBe(400);

    const bare = await get(`/EntityEvent(${FIRST_SEQUENCE})`);
    expect(bare.status).toBe(200);
    // Every digit is on the wire, as a JSON number.
    expect(await bare.text()).toContain(`"EntityEventSequence":${FIRST_SEQUENCE}`);
  });

  it('the mock answers 400 for a quoted EntityEventSequence in a filter', async () => {
    seedEntityEvents([{ ResourceName: 'Property', ResourceRecordKey: 'p1' }]);
    const filter = (expression: string): string => `/EntityEvent?$filter=${encodeURIComponent(expression)}`;

    expect((await get(filter(`EntityEventSequence gt '${FIRST_SEQUENCE - 1n}'`))).status).toBe(400);
    expect((await get(filter(`EntityEventSequence gt ${FIRST_SEQUENCE - 1n}`))).status).toBe(200);
  });

  it('the read-only checks address EntityEvent by a bare key', async () => {
    seedEntityEvents([{ ResourceName: 'Property', ResourceRecordKey: 'p1' }]);

    const report = await runAllEntityEventScenarios(makeConfig());

    expect(report.scenarios.find(s => s.scenario === 'read-only-enforced')?.passed).toBe(true);
    expect(getEntityEventKeyRequests()).toEqual(['PATCH /EntityEvent(1)', 'DELETE /EntityEvent(1)']);
  });
});

describe('sequences above 2^53 stay exact', () => {
  it('passes every scenario in full mode against sequences a number cannot hold', async () => {
    seedEntityEvents([
      { ResourceName: 'Property', ResourceRecordKey: 'p1' },
      { ResourceName: 'Property', ResourceRecordKey: 'p2' },
      { ResourceName: 'Member', ResourceRecordKey: 'm1' }
    ]);

    const report = await runAllEntityEventScenarios(makeConfig({ mode: 'full', payloadsDir: `${import.meta.dirname}/../sample-payloads` }));

    expect(report.scenarios.filter(s => !s.passed).map(s => s.scenario)).toEqual([]);
    expect(report.summary.failed).toBe(0);
  });

  it('reports the update and delete events by the sequences the server sent', async () => {
    const report = await runAllEntityEventScenarios(makeConfig({ mode: 'full', payloadsDir: `${import.meta.dirname}/../sample-payloads` }));

    // Create, update and delete are the first three events of an empty log.
    const higher = (scenario: string): { expected?: string; actual?: string } | undefined =>
      report.scenarios.find(s => s.scenario === scenario)?.assertions.find(a => a.description.includes('has higher sequence'));
    expect(higher('update-triggers-event')).toMatchObject({ expected: `> ${FIRST_SEQUENCE}`, actual: String(FIRST_SEQUENCE + 1n) });
    expect(higher('delete-triggers-event')).toMatchObject({ expected: `> ${FIRST_SEQUENCE + 1n}`, actual: String(FIRST_SEQUENCE + 2n) });
  });

  it('tells two sequences next to each other apart where a number rounds both to the same value', async () => {
    // Above 2^54 a JavaScript number holds only every fourth integer: these two both read as 18014398509481984.
    const first = 18014398509481985n;
    expect(Number(first)).toBe(Number(first + 1n));
    setNextSequence(first);
    seedEntityEvents([
      { ResourceName: 'Property', ResourceRecordKey: 'p1' },
      { ResourceName: 'Property', ResourceRecordKey: 'p2' }
    ]);

    const report = await runAllEntityEventScenarios(makeConfig());

    const monotonic = report.scenarios.find(s => s.scenario === 'sequence-monotonic');
    expect(monotonic?.passed).toBe(true);
    expect(monotonic?.assertions[0].actual).toBe('2 events in order');
    expect(report.dataValidation.sequenceRange).toEqual({ min: String(first), max: String(first + 1n) });
  });

  it('asks for new events above the exact newest sequence', async () => {
    // The newest sequence is odd and above 2^53: a number rounds it to a neighbor, and a filter built from that
    // would ask about a value the server never sent.
    seedEntityEvents(Array.from({ length: 3 }, (_, i) => ({ ResourceName: 'Property', ResourceRecordKey: `seed-${i + 1}` })));
    const newest = FIRST_SEQUENCE + 2n;
    expect(String(Number(newest))).not.toBe(String(newest));

    const report = await runAllEntityEventScenarios(makeConfig({ mode: 'full', payloadsDir: `${import.meta.dirname}/../sample-payloads` }));

    const above = report.scenarios
      .find(s => s.scenario === 'incremental-sync')
      ?.assertions.find(a => a.description === 'New event sequences > high water mark');
    expect(above?.status).toBe('pass');
    expect(above?.expected).toBe(`> ${newest}`);
    expect(above?.actual).toBe(`min: ${newest + 1n}`);
  });
});
