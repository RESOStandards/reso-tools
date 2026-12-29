/**
 * Resources Web API Core does not sample or test: EntityEvent and InternetTracking (web-api-core/not-tested.ts).
 *
 * Josh, 2026-12-29: "removing EE and InternetTracking sampling from Core for testing". Neither has a
 * ModificationTimestamp, and EntityEvent's key is an Edm.Int64. What stays: both are still reported, and EntityEvent is
 * still a required resource at Core 2.1.0, so declaring it without serving it fails, and so does serving it empty. A
 * whole `runCoreCompliance` against a fetch-level mock, so the requests Core makes are what is checked.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCoreCompliance } from '../../src/sdk/core.js';
import type { CoreConfig } from '../../src/sdk/types.js';
import { NOT_TESTED_BY_CORE, isNotTestedByCore, notTestedReason } from '../../src/web-api-core/not-tested.js';

const BASE = 'http://not-tested.local';
const NS = 'org.reso.metadata';

interface MockResource {
  readonly name: string;
  readonly key: string;
  /** Extra properties, as `[name, Edm type]`. */
  readonly properties: ReadonlyArray<readonly [string, string]>;
  /** In the EntityContainer and the service document. Default true. */
  readonly served?: boolean;
  /** The records a request returns. */
  readonly rows: ReadonlyArray<Record<string, unknown>>;
}

const PROPERTY: MockResource = {
  name: 'Property',
  key: 'ListingKey',
  properties: [
    ['ListPrice', 'Edm.Int64'],
    ['ModificationTimestamp', 'Edm.DateTimeOffset']
  ],
  rows: [
    { ListingKey: 'a', ListPrice: 100, ModificationTimestamp: '2026-01-01T00:00:00Z' },
    { ListingKey: 'b', ListPrice: 200, ModificationTimestamp: '2026-01-02T00:00:00Z' }
  ]
};

const entityEvent = (over: Partial<MockResource> = {}): MockResource => ({
  name: 'EntityEvent',
  key: 'EntityEventSequence',
  properties: [
    ['ResourceName', 'Edm.String'],
    ['ResourceRecordKey', 'Edm.String']
  ],
  rows: [{ EntityEventSequence: 1, ResourceName: 'Property', ResourceRecordKey: 'a' }],
  ...over
});

const INTERNET_TRACKING: MockResource = {
  name: 'InternetTracking',
  key: 'EventKey',
  properties: [['EventTimestamp', 'Edm.DateTimeOffset']],
  rows: [{ EventKey: 'e1', EventTimestamp: '2026-01-01T00:00:00Z' }]
};

const keyType = (resource: MockResource): string => (resource.key === 'EntityEventSequence' ? 'Edm.Int64' : 'Edm.String');

const entityTypeXml = (resource: MockResource): string =>
  `      <EntityType Name="${resource.name}">
        <Key><PropertyRef Name="${resource.key}"/></Key>
        <Property Name="${resource.key}" Type="${keyType(resource)}" Nullable="false"/>
${resource.properties.map(([name, type]) => `        <Property Name="${name}" Type="${type}"/>`).join('\n')}
      </EntityType>`;

const isServed = (resource: MockResource): boolean => resource.served ?? true;

const buildEdmx = (resources: ReadonlyArray<MockResource>): string => `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0">
  <edmx:DataServices>
    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="${NS}">
${resources.map(entityTypeXml).join('\n')}
    </Schema>
    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="Default">
      <EntityContainer Name="Container">
${resources
  .filter(isServed)
  .map(r => `        <EntitySet Name="${r.name}" EntityType="${NS}.${r.name}"/>`)
  .join('\n')}
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

const odataJson = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'odata-version': '4.01' } });

const resourceOf = (path: string): string => path.split(/[?(/]/)[0];

const pathOf = (url: string): string | undefined => {
  const parsed = new URL(url);
  return parsed.origin === BASE ? `${decodeURIComponent(parsed.pathname).replace(/^\//, '')}${parsed.search}` : undefined;
};

const installMock = (resources: ReadonlyArray<MockResource>): { readonly calls: ReadonlyArray<string> } => {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = pathOf(url);
    if (path === undefined) return odataJson({ value: [] }, 404);
    calls.push(path);
    if (path.startsWith('$metadata')) {
      return new Response(buildEdmx(resources), { status: 200, headers: { 'content-type': 'application/xml', 'odata-version': '4.01' } });
    }
    if (path === '' || path.startsWith('?')) {
      return odataJson({
        '@odata.context': `${BASE}/$metadata`,
        value: resources.filter(isServed).map(r => ({ name: r.name, kind: 'EntitySet', url: r.name }))
      });
    }
    const resource = resources.find(r => r.name === resourceOf(path));
    if (resource === undefined || !isServed(resource)) return odataJson({ error: { code: '404', message: 'Not found' } }, 404);
    return odataJson({ value: resource.rows });
  });
  return { calls };
};

const requestsTo = (calls: ReadonlyArray<string>, resource: string): ReadonlyArray<string> =>
  calls.filter(path => resourceOf(path) === resource);

const makeConfig = (outputDir: string, over: Partial<CoreConfig> = {}): CoreConfig => ({
  endorsement: 'core',
  version: '2.1.0',
  server: { url: BASE, auth: { mode: 'token', authToken: 'test' } },
  options: { outputDir },
  ...over
});

describe('resources Web API Core does not test', () => {
  let outputDir = '';
  beforeEach(async () => {
    outputDir = await mkdtemp(join(tmpdir(), 'core-not-tested-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(outputDir, { recursive: true, force: true });
  });

  it('samples neither, asks EntityEvent for one record, and reports both as not tested', async () => {
    const mock = installMock([PROPERTY, entityEvent(), INTERNET_TRACKING]);
    const result = await runCoreCompliance(makeConfig(outputDir));

    expect(requestsTo(mock.calls, 'EntityEvent')).toEqual(['EntityEvent?$top=1']);
    expect(requestsTo(mock.calls, 'InternetTracking')).toEqual([]);
    expect(requestsTo(mock.calls, 'Property').length).toBeGreaterThan(1);

    const reports = result.context.resourceReports ?? [];
    const eventReport = reports.find(r => r.resource === 'EntityEvent');
    const trackingReport = reports.find(r => r.resource === 'InternetTracking');
    expect(eventReport?.summary).toMatchObject({ total: 1, failed: 0, skipped: 1 });
    expect(eventReport?.scenarios[0].tag).toBe('resource-not-tested-by-core');
    expect(eventReport?.scenarios[0].assertions[0].message).toBe(
      `Not tested by Web API Core – ${notTestedReason('EntityEvent')} It is a required resource, and it is served at the top level with records.`
    );
    expect(trackingReport?.summary).toMatchObject({ total: 1, failed: 0, skipped: 1 });
    expect(trackingReport?.scenarios[0].assertions[0].message).toBe(`Not tested by Web API Core – ${notTestedReason('InternetTracking')}`);
    expect(reports.find(r => r.resource === 'Property')?.summary.total).toBeGreaterThan(1);

    const fetch = result.steps.find(s => s.name === 'Fetch metadata');
    expect(fetch?.summary).toContain('EntityEvent and InternetTracking reported as not tested by Web API Core');
  });

  it('fails an EntityEvent that is served empty at Core 2.1.0, on its one request', async () => {
    const mock = installMock([PROPERTY, entityEvent({ rows: [] })]);
    const result = await runCoreCompliance(makeConfig(outputDir));

    expect(requestsTo(mock.calls, 'EntityEvent')).toEqual(['EntityEvent?$top=1']);
    const eventReport = result.context.resourceReports?.find(r => r.resource === 'EntityEvent');
    expect(eventReport?.scenarios[0].tag).toBe('required-resource-not-served');
    expect(eventReport?.summary.failed).toBe(1);
    expect(result.status).toBe('failed');
  });

  it('fails an EntityEvent that answers its one request with an error at Core 2.1.0', async () => {
    const mock = installMock([PROPERTY, entityEvent()]);
    const fetchMock = vi.mocked(globalThis.fetch);
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return pathOf(url)?.startsWith('EntityEvent') ? odataJson({ error: { code: '500', message: 'Down' } }, 500) : answer!(input, init);
    });
    const result = await runCoreCompliance(makeConfig(outputDir));

    expect(mock.calls).not.toContain('EntityEvent?$top=1000');
    expect(result.context.resourceReports?.find(r => r.resource === 'EntityEvent')?.summary.failed).toBe(1);
    expect(result.status).toBe('failed');
  });

  it('fails an EntityEvent that is declared but not served at Core 2.1.0, with no request to it', async () => {
    // An EntityType with no EntitySet is in a run only when the run names it: the default reads the entity sets.
    const mock = installMock([PROPERTY, entityEvent({ served: false })]);
    const result = await runCoreCompliance(makeConfig(outputDir, { resources: ['Property', 'EntityEvent'] }));

    expect(requestsTo(mock.calls, 'EntityEvent')).toEqual([]);
    const eventReport = result.context.resourceReports?.find(r => r.resource === 'EntityEvent');
    expect(eventReport?.scenarios[0].tag).toBe('required-resource-not-served');
    expect(result.status).toBe('failed');
  });

  it('makes no request to EntityEvent at Core 2.0.0, where it is not required', async () => {
    const mock = installMock([PROPERTY, entityEvent({ rows: [] })]);
    const result = await runCoreCompliance(makeConfig(outputDir, { version: '2.0.0' }));

    expect(requestsTo(mock.calls, 'EntityEvent')).toEqual([]);
    const eventReport = result.context.resourceReports?.find(r => r.resource === 'EntityEvent');
    expect(eventReport?.scenarios[0].tag).toBe('resource-not-tested-by-core');
    expect(eventReport?.scenarios[0].assertions[0].message).toBe(`Not tested by Web API Core – ${notTestedReason('EntityEvent')}`);
  });

  it('is not tested when a run names it', async () => {
    const mock = installMock([PROPERTY, entityEvent(), INTERNET_TRACKING]);
    await runCoreCompliance(makeConfig(outputDir, { resources: ['Property', 'InternetTracking'] }));

    expect(requestsTo(mock.calls, 'InternetTracking')).toEqual([]);
  });

  it('does not require a type that only a resource Core does not test declares', async () => {
    // Property has no decimal; InternetTracking alone declares one, and Core does not test InternetTracking.
    const tracking: MockResource = { ...INTERNET_TRACKING, properties: [...INTERNET_TRACKING.properties, ['ScreenWidth', 'Edm.Decimal']] };
    installMock([PROPERTY, tracking]);
    // Both a default run and one that names only Property: in the second, InternetTracking is declared and not in the
    // run, which is where its types used to be counted as required and not met.
    for (const over of [{}, { resources: ['Property'] }]) {
      const result = await runCoreCompliance(makeConfig(outputDir, over));
      const fetch = result.steps.find(s => s.name === 'Fetch metadata');
      expect(fetch?.errors ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining('full type coverage cannot be met')]));
      const scenarios = result.steps.find(s => s.name === 'Run Core scenarios');
      expect(scenarios?.summary ?? '').not.toMatch(/Missing coverage:[^;]*decimal/);
    }
  });
});

describe('the list', () => {
  it('names EntityEvent and InternetTracking, and no other resource', () => {
    expect([...NOT_TESTED_BY_CORE].sort()).toEqual(['EntityEvent', 'InternetTracking']);
    expect(isNotTestedByCore('Property')).toBe(false);
    expect(isNotTestedByCore('constructor')).toBe(false);
    expect(notTestedReason('Property')).toBeUndefined();
  });
});
