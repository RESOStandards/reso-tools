import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedStore } from '../../src/add-edit/mock/handlers.js';
import { startMockServer, stopMockServer } from '../../src/add-edit/mock/server.js';
import { collectWarnings, runHeaderSummary } from '../../src/cli/render.js';
import { runAddEditCompliance } from '../../src/sdk/add-edit.js';
import { serializeEntityEventRemarks } from '../../src/sdk/reports.js';
import { RUN_ADD_EDIT_SCENARIOS, RUN_ENTITY_EVENT_SCENARIOS } from '../../src/sdk/step-names.js';
import type { PipelineResult } from '../../src/sdk/types.js';
import { warningLines, warningsSentence } from '../../src/test-runner/helpers.js';
import type { AddEditMockBehavior, ScenarioResult } from '../../src/test-runner/types.js';

// reso-tools#481: Add/Edit and EntityEvent keep a warning as an assertion with status `warn`, and before this change it
// reached only report-detailed.json. The console, the step summary, the run header and report.json's remarks now say
// how many there are and where they are listed, as Web API Core's do. A warning still never changes a result.

const metadataXml = readFileSync(resolve(import.meta.dirname, '../../sample-metadata.xml'), 'utf-8');
const payloadsDir = resolve(import.meta.dirname, '../../sample-payloads');

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(stopMockServer));
});

const runAgainst = async (behavior: AddEditMockBehavior): Promise<{ readonly result: PipelineResult; readonly outputDir: string }> => {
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
  const outputDir = await mkdtemp(join(tmpdir(), 'add-edit-warnings-'));
  const result = await runAddEditCompliance({
    endorsement: 'add-edit',
    server: { url: mock.url, auth: { mode: 'token', authToken: 'test-token' } },
    resource: 'Property',
    payloadsDir,
    actions: ['create', 'update', 'delete'],
    formats: { create: ['representation', 'minimal'], update: ['representation', 'minimal'] },
    options: { skipHealthCheck: true, outputDir }
  });
  return { result, outputDir };
};

const writtenReport = async (outputDir: string): Promise<Record<string, unknown>> => {
  const files = await readdir(outputDir, { recursive: true });
  const report = files.find(file => file.endsWith('report.json') && !file.endsWith('detailed.json'));
  if (report === undefined) throw new Error(`No report.json under ${outputDir}`);
  return JSON.parse(await readFile(join(outputDir, report), 'utf-8'));
};

/** A server that answers a 204 update without Location and does not keep it: the newly checked follow-up warns. */
const WARNS: AddEditMockBehavior = { minimalOnly: true, omitUpdateLocationOn204: true, getReturnsStaleRecord: true };

describe('an Add/Edit run with warnings', () => {
  it('passes, and says how many warnings it has and where they are listed, everywhere a reader looks', async () => {
    const { result, outputDir } = await runAgainst(WARNS);
    expect(result.status).toBe('passed');

    const step = result.steps.find(s => s.name === RUN_ADD_EDIT_SCENARIOS);
    const warnings = step?.counts?.warnings ?? 0;
    expect(warnings).toBeGreaterThan(0);
    expect(step?.summary).toContain(`. ${warnings} warning${warnings === 1 ? '' : 's'}, listed in report-detailed.json`);

    expect(runHeaderSummary(result)).toMatch(new RegExp(`, ${warnings} warnings?$`));
    const lines = collectWarnings(result);
    const reason =
      'Response contains ListPrice matching payload (warning: newly checked: the update was answered without a Location header)';
    expect(lines).toEqual([`Property · update-succeeds-representation: ${reason}`, `Property · update-succeeds-minimal: ${reason}`]);
    expect(lines).toHaveLength(warnings);

    const report = await writtenReport(outputDir);
    expect(report.outcome).toBe('passed');
    expect(report.remarks).toMatch(new RegExp(` ${warnings} warnings? \\(non-gating\\)\\.$`));
  }, 30_000);
});

describe('an Add/Edit run without warnings', () => {
  it('reports exactly what it did before: no warning count, sentence, header part, list or remark', async () => {
    const { result, outputDir } = await runAgainst({});
    expect(result.status).toBe('passed');

    const step = result.steps.find(s => s.name === RUN_ADD_EDIT_SCENARIOS);
    expect(step?.counts).not.toHaveProperty('warnings');
    expect(step?.summary).not.toContain('warning');
    expect(runHeaderSummary(result)).not.toContain('warning');
    expect(collectWarnings(result)).toEqual([]);

    const report = await writtenReport(outputDir);
    expect(report.remarks).not.toContain('warning');
  }, 30_000);
});

const entityEventResult = (counts: Readonly<Record<string, number>>): PipelineResult =>
  ({
    status: 'passed',
    endorsement: 'entity-event',
    steps: [{ name: RUN_ENTITY_EVENT_SCENARIOS, status: 'passed', counts }],
    context: { mode: 'canary' },
    certification: { valid: true },
    duration: 0
  }) as unknown as PipelineResult;

describe('EntityEvent remarks', () => {
  it('add the warning count, in the words Web API Core uses', () => {
    expect(serializeEntityEventRemarks(entityEventResult({ total: 6, passed: 6, failed: 0, warnings: 2 }))).toBe(
      '6 of 6 scenarios passed in canary mode. 2 warnings (non-gating).'
    );
    expect(serializeEntityEventRemarks(entityEventResult({ total: 6, passed: 6, failed: 0, warnings: 1 }))).toBe(
      '6 of 6 scenarios passed in canary mode. 1 warning (non-gating).'
    );
  });

  it('are unchanged for a run without warnings', () => {
    expect(serializeEntityEventRemarks(entityEventResult({ total: 6, passed: 6, failed: 0 }))).toBe(
      '6 of 6 scenarios passed in canary mode.'
    );
  });
});

describe('the warning helpers', () => {
  const scenario = (name: string, statuses: ReadonlyArray<'pass' | 'fail' | 'skip' | 'warn'>): ScenarioResult => ({
    scenario: name,
    tags: [],
    assertions: statuses.map((status, i) => ({ description: `check ${i + 1}`, status })),
    passed: !statuses.includes('fail'),
    duration: 0
  });

  it('list each warning assertion as scenario: description, and nothing else', () => {
    expect(warningLines([scenario('a', ['pass', 'warn']), scenario('b', ['fail', 'skip']), scenario('c', ['warn', 'warn'])])).toEqual([
      'a: check 2',
      'c: check 1',
      'c: check 2'
    ]);
  });

  it('say nothing for no warnings, and count one or many', () => {
    expect(warningsSentence(0)).toBe('');
    expect(warningsSentence(1)).toBe('. 1 warning, listed in report-detailed.json');
    expect(warningsSentence(3)).toBe('. 3 warnings, listed in report-detailed.json');
  });
});
