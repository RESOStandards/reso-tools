/**
 * `replicateJobs` is the three-strategy run of the Data Dictionary step as ONE engine call. These
 * tests are its byte-identity oracle: the files one run of three jobs leaves behind must equal the
 * files three separate `replicate` calls over the same shared state left behind, which is how the
 * step ran before.
 *
 * The clock is frozen for both sides. The first Timestamp Descending request carries `new Date()` in
 * its filter and every response records its timing, so without a frozen clock the two sides differ
 * in fields that have nothing to do with the driver. With it, the comparison needs no masking at
 * all, which is the strongest form of the check.
 *
 * The replication state service is a module singleton, so the two sides run in one process only
 * because the service can now be reset between them. A comparison that forgot the reset would start
 * the second side with the first side's dedup set and count nothing.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startReplicationMockServer } from './replication-mock-server.js';

// @ts-expect-error — legacy CJS
import certUtilsCommon from '../../src/legacy/common.js';
// @ts-expect-error — legacy CJS, no type declarations
import certUtils from '../../src/legacy/index.js';
// @ts-expect-error — legacy CJS
import certUtilsReplicationUtils from '../../src/legacy/lib/replication/utils.js';

const { replicate, replicateJobs } = certUtils as {
  replicate: (opts: Record<string, unknown>) => Promise<void>;
  replicateJobs: (opts: Record<string, unknown>) => Promise<void>;
};
const { createReplicationStateServiceInstance } = certUtilsCommon as {
  createReplicationStateServiceInstance: () => { reset: () => void };
};
const { REPLICATION_STRATEGIES } = certUtilsReplicationUtils as { REPLICATION_STRATEGIES: Readonly<Record<string, string>> };

const RESOURCE = 'Property';
const STATUS_ENUM = 'org.reso.metadata.enums.StandardStatus';
const FROZEN_NOW = new Date('2026-06-01T12:00:00.000Z');

/** A report with a key, a timestamp and one enumeration, enough to populate fields, lookup values and the date range. */
const metadataReport = {
  description: 'replicate-jobs-test',
  version: '2.0',
  generatedOn: '2024-01-01T00:00:00.000Z',
  resources: [{ resourceName: RESOURCE }],
  fields: [
    { resourceName: RESOURCE, fieldName: 'ListingKey', type: 'Edm.String', annotations: [] },
    { resourceName: RESOURCE, fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] },
    { resourceName: RESOURCE, fieldName: 'StandardStatus', type: STATUS_ENUM, annotations: [] }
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

// Seven records, two sharing a timestamp across a page boundary at page size 2, so every strategy pages
// more than once and the Timestamp Descending walk crosses a collision.
const records = [
  { ListingKey: 'P1', ModificationTimestamp: '2024-01-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P2', ModificationTimestamp: '2024-02-01T00:00:00.000Z', StandardStatus: 'Pending' },
  { ListingKey: 'P3', ModificationTimestamp: '2024-03-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P4', ModificationTimestamp: '2024-03-01T00:00:00.000Z', StandardStatus: 'Closed' },
  { ListingKey: 'P5', ModificationTimestamp: '2024-04-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P6', ModificationTimestamp: '2025-01-01T00:00:00.000Z', StandardStatus: 'Closed' },
  { ListingKey: 'P7', ModificationTimestamp: '2025-02-01T00:00:00.000Z', StandardStatus: 'Pending' }
];

/** The three jobs the Data Dictionary step runs from 2.0, with small pages so each one paginates. */
const ddJobs = (cutoffDate: string) => [
  { strategy: REPLICATION_STRATEGIES.TIMESTAMP_DESC, top: 2, label: 'Timestamp Descending with $top=2' },
  { strategy: REPLICATION_STRATEGIES.NEXT_LINK, maxPageSize: 2, label: 'NextLink with maxPageSize=2' },
  {
    strategy: REPLICATION_STRATEGIES.NEXT_LINK,
    maxPageSize: 2,
    filter: `ModificationTimestamp ge ${cutoffDate}`,
    orderby: 'ModificationTimestamp asc',
    label: 'NextLink (modified-since filter)'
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

const readJson = async (dir: string, name: string): Promise<unknown> => JSON.parse(await readFile(join(dir, name), 'utf8'));

const settingsFor = (serviceRootUri: string, outputPath: string, reportPath: string, service: unknown) => ({
  serviceRootUri,
  bearerToken: 'test-token',
  pathToMetadataReportJson: reportPath,
  outputPath,
  version: '2.0',
  jsonSchemaValidation: true,
  strictMode: true,
  throwOnError: true,
  shouldGenerateReports: true,
  secondsDelayBetweenRequests: 0,
  limit: 100000,
  REPLICATION_STATE_SERVICE: service
});

describe('replicateJobs — one run of three jobs leaves the files three sequential replicate calls left', () => {
  it('writes an identical availability report and an identical responses trace', async () => {
    const server = await startReplicationMockServer({ resource: RESOURCE, records });
    cleanups.push(server.close);
    const reportDir = await tempDir('replicate-jobs-report-');
    const reportPath = join(reportDir, 'metadata-report.json');
    await writeFile(reportPath, JSON.stringify(metadataReport));

    const service = createReplicationStateServiceInstance();
    const cutoffDate = new Date(FROZEN_NOW.getFullYear() - 3, 0).toISOString();
    const jobs = ddJobs(cutoffDate);

    // Side A: how the step ran before, three calls over one shared state.
    const outA = await tempDir('replicate-jobs-a-');
    service.reset();
    for (const { label: _label, ...job } of jobs) {
      await replicate({ ...settingsFor(server.url, outA, reportPath, service), ...job });
    }

    // Side B: one call, three jobs.
    const outB = await tempDir('replicate-jobs-b-');
    service.reset();
    await replicateJobs({ ...settingsFor(server.url, outB, reportPath, service), jobs });

    const availabilityA = await readJson(outA, 'data-availability-report.json');
    const availabilityB = await readJson(outB, 'data-availability-report.json');
    expect(availabilityB).toEqual(availabilityA);

    const responsesA = (await readJson(outA, 'data-availability-responses.json')) as { responses: ReadonlyArray<unknown> };
    const responsesB = (await readJson(outB, 'data-availability-responses.json')) as { responses: ReadonlyArray<unknown> };
    expect(responsesB).toEqual(responsesA);

    // The comparison is only meaningful if the run did something: every strategy paginated, and the
    // dedup set counted each record once across the three walks.
    expect(responsesA.responses.length).toBeGreaterThan(jobs.length * 2);
    const property = (
      availabilityA as { resources: ReadonlyArray<{ resourceName: string; numUniqueRecordsFetched: number }> }
    ).resources.find(r => r.resourceName === RESOURCE);
    expect(property?.numUniqueRecordsFetched).toBe(records.length);
  });

  it('names the job that stopped a strict run on the error it rethrows', async () => {
    const violating = [...records, { ListingKey: 'X1', ModificationTimestamp: '2025-03-01T00:00:00.000Z', StandardStatus: 'NotAStatus' }];
    const server = await startReplicationMockServer({ resource: RESOURCE, records: violating });
    cleanups.push(server.close);
    const reportDir = await tempDir('replicate-jobs-strict-');
    const reportPath = join(reportDir, 'metadata-report.json');
    await writeFile(reportPath, JSON.stringify(metadataReport));
    const out = await tempDir('replicate-jobs-strict-out-');

    const service = createReplicationStateServiceInstance();
    service.reset();
    const jobs = ddJobs(new Date(FROZEN_NOW.getFullYear() - 3, 0).toISOString());

    const rejection = await replicateJobs({ ...settingsFor(server.url, out, reportPath, service), jobs }).then(
      () => undefined,
      (err: unknown) => err as { message: string; replicationJob?: { label?: string }; schemaValidationResults?: unknown }
    );
    expect(rejection?.message).toMatch(/[Ss]chema validation/);
    // Descending from newest, the first job meets the violating record on its first page.
    expect(rejection?.replicationJob?.label).toBe(jobs[0].label);
    expect(rejection?.schemaValidationResults).toBeDefined();
  });

  it('refuses a run with no jobs rather than silently writing empty reports', async () => {
    const out = await tempDir('replicate-jobs-empty-');
    await expect(
      replicateJobs({
        ...settingsFor('http://127.0.0.1:9', out, '', createReplicationStateServiceInstance()),
        metadataReportJson: metadataReport,
        jobs: []
      })
    ).rejects.toThrow(/At least one replication job/);
  });
});
