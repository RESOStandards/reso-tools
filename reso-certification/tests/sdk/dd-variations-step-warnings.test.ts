/**
 * The Data Dictionary variations step carries the service report's `warnings` (reso-tools #467).
 *
 * A warning is never a variation, so the step passes or fails exactly as it would without them. It says
 * how many there are in its summary and lists them in `variations-report.json` under an additive top-level
 * `warnings` field, present only when there is one.
 *
 * Offline: the service call is stubbed, and everything the step writes is real. Synthetic inputs.
 */

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/variations/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/variations/index.js')>()),
  computeVariationsViaService: vi.fn()
}));

import { runVariations } from '../../src/sdk/dd.js';
import type { DDConfig, DDContext } from '../../src/sdk/types.js';
import {
  RELATED_ELEMENT_NOT_DECLARED,
  type VariationWarning,
  type VariationsServiceReport,
  computeVariationsViaService
} from '../../src/variations/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.resetAllMocks();
});

const warning: VariationWarning = {
  code: RELATED_ELEMENT_NOT_DECLARED,
  level: 'lookup',
  resourceName: 'Property',
  fieldName: 'PropertySubType',
  lookupValue: 'Farmland',
  suggestedResourceName: 'Property',
  suggestedFieldName: 'PropertySubType',
  suggestedLookupValue: 'Farm',
  suggestedRelatedResourceName: 'Property',
  suggestedRelatedFieldName: 'PropertyType',
  suggestedRelatedLookupValue: 'Land',
  message: 'A sentence about the related element.'
};

const NO_VARIATIONS = { resources: [], fields: [], lookups: [], expansions: [], complexTypes: [] };
const ONE_VARIATION = {
  ...NO_VARIATIONS,
  fields: [{ level: 'field', resourceName: 'Property', fieldName: 'list_price', suggestions: [{ suggestedFieldName: 'ListPrice' }] }]
};

const serviceReport = (variations: Record<string, unknown>, warnings?: ReadonlyArray<VariationWarning>): VariationsServiceReport => ({
  description: 'Data Dictionary Variations Report',
  version: '2.0',
  fuzziness: 0.25,
  variations,
  ...(warnings ? { warnings } : {})
});

const config = {
  providerUoi: 'synthetic-provider',
  providerUsi: 'Synthetic System',
  recipientUoi: 'synthetic-recipient'
} as unknown as DDConfig;

/** Run the step against a stubbed service answer; hand back its output and the file it wrote, if any. */
const runStep = async (report: VariationsServiceReport) => {
  vi.mocked(computeVariationsViaService).mockResolvedValue(report);
  const outputPath = await mkdtemp(join(tmpdir(), 'dd-variations-step-'));
  cleanups.push(() => rm(outputPath, { recursive: true, force: true }));
  const ctx = { version: '2.0', outputPath, metadataReport: { fields: [], lookups: [] } } as unknown as DDContext;
  const step = runVariations(config).run;
  if (!step) throw new Error('the variations step has no run function');
  const { context: _context, ...output } = await step(ctx, () => {});
  const filePath = join(outputPath, 'variations-report.json');
  const file = existsSync(filePath) ? (JSON.parse(await readFile(filePath, 'utf-8')) as Record<string, unknown>) : undefined;
  return { output, context: _context as Record<string, unknown>, file };
};

/** The file less the one field that is the time it was written. */
const lessTime = (file: Record<string, unknown> | undefined): Record<string, unknown> => {
  const { generatedOn: _generatedOn, ...rest } = file ?? {};
  return rest;
};

describe('the Data Dictionary variations step: warnings', () => {
  it('still passes with no variations, says the count in its summary, and writes no file, as before', async () => {
    const before = await runStep(serviceReport(NO_VARIATIONS));
    const after = await runStep(serviceReport(NO_VARIATIONS, [warning, warning]));

    expect(before.output).toEqual({ summary: 'No variations found' });
    expect(after.output).toEqual({ summary: 'No variations found; 2 warnings (do not change the result)' });
    expect(after.output).not.toHaveProperty('status');
    expect(after.context.variationsFound).toBe(false);
    expect(before.file).toBeUndefined();
    expect(after.file).toBeUndefined();
  });

  it('still fails on variations, with the same errors and counts, and the file carries the warnings', async () => {
    const before = await runStep(serviceReport(ONE_VARIATION));
    const after = await runStep(serviceReport(ONE_VARIATION, [warning]));

    expect(before.output).toEqual({
      status: 'failed',
      errors: ['Found 1 variation during testing: 1 field'],
      counts: { total: 1, resources: 0, fields: 1, lookups: 0, expansions: 0, complexTypes: 0 }
    });
    // The one difference is the summary that says the count. Warnings are not in `total`.
    const { summary, ...rest } = after.output;
    expect(summary).toBe('1 warning (do not change the result)');
    expect(rest).toEqual(before.output);
    expect(after.context.variationsFound).toBe(true);

    // Beside the buckets, never among them: the file less `warnings` is the file as it was.
    expect(after.file?.warnings).toEqual([warning]);
    const { warnings: _warnings, ...fileRest } = lessTime(after.file);
    expect(fileRest).toEqual(lessTime(before.file));
    expect(Object.keys(after.file ?? {})).toEqual([...Object.keys(before.file ?? {}), 'warnings']);
  });

  it('writes the same file as before for a report with no warnings, or an empty list of them', async () => {
    const none = await runStep(serviceReport(ONE_VARIATION));
    const empty = await runStep(serviceReport(ONE_VARIATION, []));

    expect(Object.keys(none.file ?? {})).toEqual([
      'version',
      'providerUoi',
      'providerUsi',
      'recipientUoi',
      'generatedOn',
      'fuzziness',
      'resources',
      'fields',
      'lookups',
      'expansions',
      'complexTypes'
    ]);
    expect(none.file).not.toHaveProperty('warnings');
    expect(empty.file).not.toHaveProperty('warnings');
    expect(lessTime(empty.file)).toEqual(lessTime(none.file));
    expect(empty.output).toEqual(none.output);
    expect(none.output).not.toHaveProperty('summary');
  });
});
