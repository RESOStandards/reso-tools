import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedStore } from '../src/add-edit/mock/handlers.js';
import { startMockServer, stopMockServer } from '../src/add-edit/mock/server.js';
import { runAllScenarios } from '../src/add-edit/test-runner.js';
import type { AddEditMockBehavior, TestReport } from '../src/test-runner/types.js';

// The adopted RCP-10 (transport #265, #272) holds each step to the response that carries it. Each server below answers
// in a way RCP-10 allows, so every run must pass; the engine before these changes failed each of them.

const ALL_EIGHT = {
  actions: ['create', 'update', 'delete'],
  formats: { create: ['representation', 'minimal'], update: ['representation', 'minimal'] }
} as const;

const metadataXml = readFileSync(resolve(import.meta.dirname, '../sample-metadata.xml'), 'utf-8');
const payloadsDir = resolve(import.meta.dirname, '../sample-payloads');

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(stopMockServer));
});

const runAgainst = async (behavior: AddEditMockBehavior): Promise<TestReport> => {
  const mock = await startMockServer({ metadataXml, resource: 'Property', port: 0, behavior });
  servers.push(mock.server);
  seedStore('12345', {
    ListingKey: '12345',
    ListPrice: 123456.0,
    BedroomsTotal: 3,
    BathroomsTotalInteger: 3,
    StandardStatus: 'Coming Soon',
    ModificationTimestamp: '2022-12-05T18:33:20Z'
  });
  return runAllScenarios({
    serverUrl: mock.url,
    resource: 'Property',
    payloadsDir,
    ...ALL_EIGHT,
    auth: { mode: 'token', authToken: 'test-token' }
  });
};

const failuresOf = (report: TestReport): ReadonlyArray<string> =>
  report.scenarios.flatMap(s => s.assertions.filter(a => a.status === 'fail').map(a => `${s.scenario}: ${a.description}`));

const statusesIn = (report: TestReport, scenario: string): ReadonlyArray<string> =>
  report.scenarios.find(s => s.scenario === scenario)?.assertions.map(a => a.status) ?? [];

describe('a compliant server the adopted RCP-10 allows', () => {
  it('passes when it answers every create and update minimally (204), even when asked for the representation', async () => {
    const report = await runAgainst({ minimalOnly: true });
    expect(failuresOf(report)).toEqual([]);
  }, 30_000);

  it('passes when it leaves Preference-Applied off its minimal answers', async () => {
    const report = await runAgainst({ omitPreferenceAppliedOnMinimal: true });
    expect(failuresOf(report)).toEqual([]);
  }, 30_000);

  it('passes when its 204 updates carry no Location header', async () => {
    const report = await runAgainst({ minimalOnly: true, omitPreferenceAppliedOnMinimal: true, omitUpdateLocationOn204: true });
    expect(failuresOf(report)).toEqual([]);
  }, 30_000);

  it('passes as an OData 4.0 server that names the entity id OData-EntityId', async () => {
    const report = await runAgainst({ minimalOnly: true, odata40: true });
    expect(failuresOf(report)).toEqual([]);
  }, 30_000);
});

describe('the follow-up GET after an update goes to the URL that was patched', () => {
  it('warns, and does not fail, when the newly checked follow-up of a 204 update without Location finds a stale record', async () => {
    const report = await runAgainst({ minimalOnly: true, omitUpdateLocationOn204: true, getReturnsStaleRecord: true });
    expect(statusesIn(report, 'update-succeeds-minimal')).toContain('warn');
    expect(statusesIn(report, 'update-succeeds-minimal')).not.toContain('fail');
  }, 30_000);

  it('still fails a stale follow-up when the update carried Location, as it did before', async () => {
    const report = await runAgainst({ getReturnsStaleRecord: true });
    expect(statusesIn(report, 'update-succeeds-minimal')).toContain('fail');
  }, 30_000);
});
