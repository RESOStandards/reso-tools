/**
 * The Data Dictionary replication step as one engine call (`replicateAllStrategies`), run against a
 * local snapshot server. What the three separate per-strategy steps used to report has to come out
 * of the one step unchanged: the joined summary, the chart label per strategy, the counts, and on a
 * strict failure the name of the walk that stopped the run.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { replicateAllStrategies } from '../../src/sdk/dd.js';
import type { DDConfig, StepProgress } from '../../src/sdk/types.js';
import { startSnapshotServer } from '../legacy/sampling-ab/snapshot-server.js';

// @ts-expect-error — legacy CJS
import certUtilsCommon from '../../src/legacy/common.js';

const { createReplicationStateServiceInstance } = certUtilsCommon as {
  createReplicationStateServiceInstance: () => { reset: () => void };
};

const STATUS_ENUM = 'org.reso.metadata.enums.StandardStatus';

const metadataReport = {
  description: 'dd-replicate-all-strategies-test',
  version: '2.0',
  generatedOn: '2024-01-01T00:00:00.000Z',
  resources: [{ resourceName: 'Property' }],
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Property', fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] },
    { resourceName: 'Property', fieldName: 'StandardStatus', type: STATUS_ENUM, annotations: [] }
  ],
  lookups: ['Active', 'Closed'].map(lookupValue => ({ lookupName: STATUS_ENUM, lookupValue, type: 'Edm.Int32', annotations: [] })),
  actions: [],
  functions: []
};

const records = [
  { ListingKey: 'P1', ModificationTimestamp: '2024-01-01T00:00:00.000Z', StandardStatus: 'Active' },
  { ListingKey: 'P2', ModificationTimestamp: '2024-02-01T00:00:00.000Z', StandardStatus: 'Closed' },
  { ListingKey: 'P3', ModificationTimestamp: '2024-03-01T00:00:00.000Z', StandardStatus: 'Active' }
];

const EXPECTED_SUMMARY =
  'Timestamp Descending with $top=1000; NextLink with maxPageSize=1000; NextLink (modified-since filter, 3yr lookback)';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type StepFunction = ReturnType<typeof replicateAllStrategies>;
type StepContext = Parameters<StepFunction>[0];

/** Run the step once against a server holding `rows`; return its output, the progress it emitted and the output dir. */
const runStep = async (rows: ReadonlyArray<Record<string, unknown>>) => {
  const server = await startSnapshotServer({ resources: { Property: rows } });
  cleanups.push(server.close);
  const dir = await mkdtemp(join(tmpdir(), 'dd-all-strategies-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const metadataReportPath = join(dir, 'metadata-report.json');
  await writeFile(metadataReportPath, JSON.stringify(metadataReport));

  const service = createReplicationStateServiceInstance();
  service.reset();

  const config: DDConfig = {
    endorsement: 'dd',
    version: '2.0',
    server: { url: server.url, auth: { mode: 'token', authToken: 'test-token' } },
    limit: 100000,
    strictMode: true,
    requestDelay: 0
  };
  const ctx = {
    serverUrl: server.url,
    version: '2.0',
    outputPath: dir,
    authToken: 'test-token',
    metadataReportPath,
    replicationStateService: service
  } as unknown as StepContext;

  const progress: StepProgress[] = [];
  const output = await replicateAllStrategies(config)(ctx, p => progress.push(p));
  return { output, progress, dir };
};

describe('replicateAllStrategies — the three strategies as one step', () => {
  it('reports the three summaries joined, counts, a chart label per strategy, and writes the report once over all three', async () => {
    const { output, progress, dir } = await runStep(records);

    expect(output.status).toBeUndefined();
    expect(output.summary).toBe(EXPECTED_SUMMARY);
    expect(output.counts).toBeDefined();

    const chartLabels = new Set(
      progress
        .filter(p => p.step === 'sub:replicate')
        .map(p => JSON.parse(p.message ?? '{}') as { _type?: string; currentStrategy?: string })
        .filter(m => m._type === 'replication-progress')
        .map(m => m.currentStrategy)
    );
    expect(chartLabels).toEqual(new Set(['Timestamp Descending', 'NextLink', 'NextLink (modified-since filter)']));

    const report = JSON.parse(await readFile(join(dir, 'data-availability-report.json'), 'utf8')) as {
      resources: ReadonlyArray<{ resourceName: string; numUniqueRecordsFetched: number }>;
    };
    expect(report.resources.find(r => r.resourceName === 'Property')?.numUniqueRecordsFetched).toBe(records.length);
  });

  it('a strict schema failure is a failed step that names the walk that stopped the run', async () => {
    const violating = [...records, { ListingKey: 'X1', ModificationTimestamp: '2024-04-01T00:00:00.000Z', StandardStatus: 'NotAStatus' }];
    const { output } = await runStep(violating);

    expect(output.status).toBe('failed');
    expect(output.summary).toMatch(/Schema validation errors found in the Property payload/);
    // Newest first, so the Timestamp Descending walk meets the violation on its first page.
    expect(output.errors?.[0]).toMatch(/Strategy: Timestamp Descending with \$top=1000\.$/);
  });
});
