/**
 * The sampling A/B harness (#386), proved end to end against the CURRENT driver.
 *
 * Nothing here compares two drivers yet; there is one. What these tests establish is that the
 * harness pieces work on the engine as it is: a record-level snapshot server answers every request
 * the three Data Dictionary walks make, including an expansion that rides on the parent pages; the
 * differ reads the report the engine wrote; the request classifier recovers per-walk counts from a
 * trace that never recorded the strategy; and each injected transport fault is real, visible to a
 * single walk, and MASKED by today's three full passes, which is the baseline the interleaved walk
 * has to beat at its depth floor.
 *
 * The clock is frozen as in replicate-jobs.test.ts, for the same reason. The state service is reset
 * before every run because it is a module singleton.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AvailabilityReport, type ResponsesTrace, diffAvailability, requestsByStrategy } from './availability-diff.js';
import { type SnapshotFaults, startSnapshotServer } from './snapshot-server.js';

// @ts-expect-error — legacy CJS
import certUtilsCommon from '../../../src/legacy/common.js';
// @ts-expect-error — legacy CJS, no type declarations
import certUtils from '../../../src/legacy/index.js';
// @ts-expect-error — legacy CJS
import certUtilsReplicationUtils from '../../../src/legacy/lib/replication/utils.js';

const { replicateJobs } = certUtils as { replicateJobs: (opts: Record<string, unknown>) => Promise<void> };
const { createReplicationStateServiceInstance } = certUtilsCommon as {
  createReplicationStateServiceInstance: () => { reset: () => void };
};
const { REPLICATION_STRATEGIES } = certUtilsReplicationUtils as { REPLICATION_STRATEGIES: Readonly<Record<string, string>> };

const FROZEN_NOW = new Date('2026-06-01T12:00:00.000Z');
const STATUS_ENUM = 'org.reso.metadata.enums.StandardStatus';

/** Property with a Media expansion, Media standalone as well: the shape the engine samples S × (1 + E) times. */
const metadataReport = {
  description: 'sampling-ab-test',
  version: '2.0',
  generatedOn: '2024-01-01T00:00:00.000Z',
  resources: [{ resourceName: 'Property' }, { resourceName: 'Media' }],
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Property', fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] },
    { resourceName: 'Property', fieldName: 'StandardStatus', type: STATUS_ENUM, annotations: [] },
    {
      resourceName: 'Property',
      fieldName: 'Media',
      type: 'Media',
      typeName: 'Media',
      isExpansion: true,
      isCollection: true,
      annotations: []
    },
    { resourceName: 'Media', fieldName: 'MediaKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Media', fieldName: 'ResourceRecordKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Media', fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] }
  ],
  lookups: ['Active', 'Pending', 'Closed'].map(lookupValue => ({
    lookupName: STATUS_ENUM,
    lookupValue,
    type: 'Edm.Int32',
    annotations: []
  })),
  actions: [],
  functions: []
};

const property = [
  { ListingKey: 'P1', ModificationTimestamp: '2024-01-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P2', ModificationTimestamp: '2024-02-01T00:00:00.000Z', StandardStatus: 'Pending' },
  { ListingKey: 'P3', ModificationTimestamp: '2024-03-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P4', ModificationTimestamp: '2024-04-01T00:00:00.000Z', StandardStatus: 'Closed' },
  { ListingKey: 'P5', ModificationTimestamp: '2024-05-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P6', ModificationTimestamp: '2025-01-01T00:00:00.000Z', StandardStatus: 'Closed' }
];

// Fan-out is uneven on purpose: P1 carries three, P6 none, so expansion accounting has something to get wrong.
const media = [
  { MediaKey: 'M1', ResourceRecordKey: 'P1', ModificationTimestamp: '2024-01-02T00:00:00.000Z' },
  { MediaKey: 'M2', ResourceRecordKey: 'P1', ModificationTimestamp: '2024-01-03T00:00:00.000Z' },
  { MediaKey: 'M3', ResourceRecordKey: 'P1', ModificationTimestamp: '2024-01-04T00:00:00.000Z' },
  { MediaKey: 'M4', ResourceRecordKey: 'P2', ModificationTimestamp: '2024-02-02T00:00:00.000Z' },
  { MediaKey: 'M5', ResourceRecordKey: 'P3', ModificationTimestamp: '2024-03-02T00:00:00.000Z' },
  { MediaKey: 'M6', ResourceRecordKey: 'P4', ModificationTimestamp: '2024-04-02T00:00:00.000Z' },
  { MediaKey: 'M7', ResourceRecordKey: 'P5', ModificationTimestamp: '2024-05-02T00:00:00.000Z' },
  { MediaKey: 'M8', ResourceRecordKey: 'P5', ModificationTimestamp: '2024-05-03T00:00:00.000Z' }
];

const snapshot = {
  resources: { Property: property, Media: media },
  expansions: { Property: { Media: { resource: 'Media', parentKey: 'ListingKey', childKey: 'ResourceRecordKey' } } }
};

const cutoffDate = new Date(FROZEN_NOW.getFullYear() - 3, 0).toISOString();

/** The three jobs of a DD 2.x run at a page size that makes every walk paginate. */
const threeWalks = [
  { strategy: REPLICATION_STRATEGIES.TIMESTAMP_DESC, top: 2, label: 'desc' },
  { strategy: REPLICATION_STRATEGIES.NEXT_LINK, maxPageSize: 2, label: 'natural' },
  {
    strategy: REPLICATION_STRATEGIES.NEXT_LINK,
    maxPageSize: 2,
    filter: `ModificationTimestamp ge ${cutoffDate}`,
    orderby: 'ModificationTimestamp asc',
    label: 'lookback'
  }
];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_NOW });
});

const tempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

interface RunResult {
  readonly report: AvailabilityReport;
  readonly trace: ResponsesTrace;
  readonly requests: ReadonlyArray<string>;
}

/** One engine run of the given jobs against a snapshot server with the given faults. */
const runWalks = async (jobs: ReadonlyArray<Record<string, unknown>>, faults?: SnapshotFaults): Promise<RunResult> => {
  const server = await startSnapshotServer({ ...snapshot, faults });
  cleanups.push(server.close);
  const dir = await tempDir('sampling-ab-');
  const reportPath = join(dir, 'metadata-report.json');
  await writeFile(reportPath, JSON.stringify(metadataReport));

  const service = createReplicationStateServiceInstance();
  service.reset();
  await replicateJobs({
    serviceRootUri: server.url,
    bearerToken: 'test-token',
    pathToMetadataReportJson: reportPath,
    outputPath: dir,
    version: '2.0',
    jsonSchemaValidation: true,
    strictMode: true,
    throwOnError: true,
    shouldGenerateReports: true,
    secondsDelayBetweenRequests: 0,
    limit: 100000,
    REPLICATION_STATE_SERVICE: service,
    jobs
  });

  return {
    report: JSON.parse(await readFile(join(dir, 'data-availability-report.json'), 'utf8')) as AvailabilityReport,
    trace: JSON.parse(await readFile(join(dir, 'data-availability-responses.json'), 'utf8')) as ResponsesTrace,
    requests: server.requests
  };
};

const resourceOf = (report: AvailabilityReport, name: string) => report.resources.find(r => r.resourceName === name);

describe('sampling A/B harness — the snapshot server answers the three walks, expansion included', () => {
  it('accounts every parent once, every child once under its parent and once standalone', async () => {
    const { report, trace } = await runWalks(threeWalks);

    const prop = resourceOf(report, 'Property');
    expect(prop?.numUniqueRecordsFetched).toBe(property.length);
    expect(prop?.expansions?.[0]?.resourceName).toBe('Media');
    expect(prop?.expansions?.[0]?.numUniqueRecordsFetched).toBe(media.length);
    expect(resourceOf(report, 'Media')?.numUniqueRecordsFetched).toBe(media.length);

    // Three walks over (Property, Property?$expand=Media, Media): the classifier sees all three.
    const tally = requestsByStrategy(trace);
    expect(tally.TimestampDesc.requests).toBeGreaterThan(0);
    expect(tally.NextLinkFiltered.requests).toBeGreaterThan(0);
    expect(tally.NaturalOrder.requests).toBeGreaterThan(0);
    expect(tally.TimestampDesc.requests + tally.NextLinkFiltered.requests + tally.NaturalOrder.requests).toBe(trace.responses.length);

    // The differ's identity: a report against itself moves nothing and reports its own cost.
    const same = diffAvailability(report, report);
    expect(same.withinBand).toBe(true);
    expect(same.movedRatios).toEqual([]);
    expect(same.requestDerived.oracle).toEqual(same.requestDerived.candidate);
    expect(same.requestDerived.oracle.pages).toBeGreaterThan(0);
  });

  it('the differ reports a moved ratio and a moved sample, and honours the band', async () => {
    const { report } = await runWalks(threeWalks);
    const fewer: AvailabilityReport = {
      ...report,
      resources: report.resources.map(r => (r.resourceName === 'Media' ? { ...r, numUniqueRecordsFetched: media.length - 1 } : r))
    };
    const strict = diffAvailability(report, fewer);
    expect(strict.withinBand).toBe(false);
    expect(strict.movedSamples.map(m => m.key)).toEqual(['Media']);
    // Every Media field ratio moves with the sample, which is why ratios and samples are reported apart.
    expect(strict.movedRatios.every(m => m.key.startsWith('field:Media/'))).toBe(true);

    const banded = diffAvailability(report, fewer, { ratioTolerance: 0.2, sampleTolerance: 0.2 });
    expect(banded.withinBand).toBe(true);
  });
});

describe('sampling A/B harness — injected faults are real for one walk and masked by three', () => {
  const gap: SnapshotFaults = { dropWindow: { resource: 'Property', from: '2024-02-01T00:00:00.000Z', to: '2024-03-01T00:00:00.000Z' } };

  it('a timestamp gap: the Timestamp Descending walk alone loses the window', async () => {
    const { report } = await runWalks([threeWalks[0]], gap);
    expect(resourceOf(report, 'Property')?.numUniqueRecordsFetched).toBe(property.length - 2);
  });

  it('a timestamp gap: three full passes fill it from the natural-order walk, so the report hides the fault', async () => {
    const { report, trace } = await runWalks(threeWalks, gap);
    expect(resourceOf(report, 'Property')?.numUniqueRecordsFetched).toBe(property.length);
    // The trace still shows it: the filtered walks returned fewer parent records than the natural one.
    const tally = requestsByStrategy(trace);
    expect(tally.TimestampDesc.records).toBeLessThan(tally.NaturalOrder.records);
  });

  const repeat: SnapshotFaults = { repeatPage: { resource: 'Property', page: 1 } };

  it('a pager that repeats: the natural-order walk alone never sees the skipped page', async () => {
    const { report } = await runWalks([threeWalks[1]], repeat);
    expect(resourceOf(report, 'Property')?.numUniqueRecordsFetched).toBe(property.length - 2);
  });

  it('a pager that repeats: three full passes cover the skipped page from the timestamp walks', async () => {
    const { report } = await runWalks(threeWalks, repeat);
    expect(resourceOf(report, 'Property')?.numUniqueRecordsFetched).toBe(property.length);
  });
});
