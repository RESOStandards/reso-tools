/**
 * The files a run writes, in the report format: `Availability.json`, `RequestSummary.json`, the schema findings by
 * severity and the run's own summary of its walks. Each is written whole and its digest returned, for a manifest.
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunResult } from '../engine/run.js';

export const ENGINE_FILES = {
  availability: 'Availability.json',
  requestSummary: 'RequestSummary.json',
  schemaErrors: 'schema-validation-errors.json',
  schemaWarnings: 'schema-validation-warnings.json',
  replication: 'replication-summary.json'
} as const;

export interface WrittenFile {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** The content of each file, as written. */
export const engineFileContents = (result: RunResult): ReadonlyArray<readonly [string, string]> => [
  [ENGINE_FILES.availability, JSON.stringify(result.availability, null, 1)],
  [ENGINE_FILES.requestSummary, JSON.stringify(result.requests, null, 1)],
  [ENGINE_FILES.schemaErrors, JSON.stringify({ Findings: result.findings.rows('error') }, null, 1)],
  [ENGINE_FILES.schemaWarnings, JSON.stringify({ Findings: result.findings.rows('warning') }, null, 1)],
  [
    ENGINE_FILES.replication,
    JSON.stringify(
      {
        Status: result.status,
        Resumed: result.resumed,
        RecordsWithoutKey: result.recordsWithoutKey,
        RecordsWithErrors: result.findings.totals().errors,
        RecordsWithWarnings: result.findings.totals().warnings,
        PayloadsWithErrors: result.findings.payloadTotals().errors,
        PayloadsWithWarnings: result.findings.payloadTotals().warnings,
        ServerCounts: Object.fromEntries(result.serverCounts),
        Walks: result.walks
      },
      null,
      1
    )
  ]
];

/** Writes the run's files into a directory and returns what was written. */
export const writeEngineFiles = async (directory: string, result: RunResult): Promise<ReadonlyArray<WrittenFile>> => {
  await mkdir(directory, { recursive: true });
  const contents = engineFileContents(result);
  await Promise.all(contents.map(([name, content]) => writeFile(join(directory, name), content)));
  return contents.map(([name, content]) => ({
    name,
    bytes: Buffer.byteLength(content, 'utf8'),
    sha256: createHash('sha256').update(content).digest('hex')
  }));
};
