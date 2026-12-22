/**
 * The EntityEvent report's `outcome`, and the remarks beside it, must agree with the steps the run recorded.
 *
 * Observed in 0.13.1: a run in which every scenario passed but no event was validated failed as it should (the scenario
 * step failed with "No events were validated, ...", the command exited 1, `certification.valid` was false), yet
 * `report.json` and `report-detailed.json` both said `outcome: "passed"` and "9 of 9 scenarios passed in observe mode."
 * The report writer took its status from the failed-scenario count alone, so the no-events rule never reached it.
 *
 * Also observed: a run with 8 scenarios passed and 1 failed wrote "8 of 9 scenarios failed", the passed count beside the
 * run's status word. The Add/Edit remark had the same construction until #258.
 *
 * These tests drive the real report step over recorded steps, as the DD report outcome tests do, so the wiring is what
 * is under test.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NO_EVENTS_VALIDATED, writeComplianceReports } from '../../src/sdk/entity-event.js';
import { RUN_ENTITY_EVENT_SCENARIOS } from '../../src/sdk/step-names.js';
import type { EntityEventConfig, StepResult } from '../../src/sdk/types.js';

interface Counts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly eventsValidated: number;
}

/** The scenario step as the pipeline records it, with the status and errors that step itself would set. */
const scenarioStep = (counts: Counts): StepResult => ({
  name: RUN_ENTITY_EVENT_SCENARIOS,
  endorsement: 'entity-event',
  status: counts.failed > 0 || counts.eventsValidated === 0 ? 'failed' : 'passed',
  duration: 10,
  counts: { ...counts },
  ...(counts.eventsValidated === 0 ? { errors: [NO_EVENTS_VALIDATED] } : {})
});

/** Run the real report step over the recorded steps and read back both reports it writes. */
const runReportStep = async (counts: Counts, mode: 'observe' | 'full') => {
  const outputPath = await mkdtemp(join(tmpdir(), 'entity-event-report-outcome-'));
  try {
    const step = writeComplianceReports({ mode } as unknown as EntityEventConfig);
    const ctx = {
      outputPath,
      mode,
      pipelineSteps: [scenarioStep(counts)],
      testReport: { scenarios: [], summary: { total: counts.total, passed: counts.passed, failed: counts.failed } }
    };
    await step.run?.(ctx as never, () => {});
    return {
      detailed: JSON.parse(await readFile(join(outputPath, 'report-detailed.json'), 'utf8')),
      generic: JSON.parse(await readFile(join(outputPath, 'report.json'), 'utf8'))
    };
  } finally {
    await rm(outputPath, { recursive: true, force: true });
  }
};

describe('the EntityEvent report outcome follows the steps', () => {
  it('reports failed when every scenario passed but no event was validated', async () => {
    const { detailed, generic } = await runReportStep({ total: 9, passed: 9, failed: 0, eventsValidated: 0 }, 'observe');

    expect(detailed.outcome).toBe('failed');
    expect(generic.outcome).toBe('failed');
    // The counts are true; the reason the run failed follows them, in the step's words.
    expect(generic.remarks).toBe(`9 of 9 scenarios passed in observe mode. ${NO_EVENTS_VALIDATED}`);
    expect(detailed.remarks).toBe(generic.remarks);
  });

  it('names the failed scenarios as failed, never the passed ones', async () => {
    const { detailed, generic } = await runReportStep({ total: 9, passed: 8, failed: 1, eventsValidated: 12 }, 'observe');

    expect(detailed.outcome).toBe('failed');
    expect(generic.remarks).toBe('1 of 9 scenarios failed in observe mode.');
    expect(generic.remarks).not.toContain('8 of 9 scenarios failed');
  });

  it('reports passed, with nothing added, when every scenario passed and events were validated', async () => {
    const { detailed, generic } = await runReportStep({ total: 9, passed: 9, failed: 0, eventsValidated: 12 }, 'full');

    expect(detailed.outcome).toBe('passed');
    expect(generic.outcome).toBe('passed');
    expect(generic.remarks).toBe('9 of 9 scenarios passed in full mode.');
  });
});
