#!/usr/bin/env node
/**
 * Convert every run under a copy of the results bucket to the new format.
 *
 *   node bin/convert-runs.mjs <results-copy> <out-dir>
 *
 * A run is a directory five levels down: `{env}/{endorsement}-{version}/{providerUoi}-{providerUsi}/{recipientUoi}/{runId}`.
 * Each converted run is written to the same path under <out-dir>, and `<out-dir>/conversion-summary.json` lists every
 * run with its outcome, its sizes before and after, and any check that failed.
 *
 * Two files are never read: `data-availability-responses.json` (per-request telemetry, which needs a credential scan
 * first) and `lookup-resource-lookup-metadata.json` (the Lookup Resource capture, already merged into the final
 * metadata report).
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { LEGACY_FILES, convertRun } from '../dist/index.js';

const [root, out] = process.argv.slice(2);
if (!root || !out) {
  console.error('usage: convert-runs.mjs <results-copy> <out-dir>');
  process.exit(2);
}

const NEVER_READ = new Set(['data-availability-responses.json', 'lookup-resource-lookup-metadata.json']);
const READ = new Set(Object.values(LEGACY_FILES));

const runDirectories = (dir, depth = 0) =>
  depth === 5
    ? [dir]
    : readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .flatMap(entry => runDirectories(join(dir, entry.name), depth + 1));

const directories = runDirectories(root);
console.log(`${directories.length} run directories under ${root}`);

const results = directories.map((dir, index) => {
  const runPath = relative(root, dir);
  const names = readdirSync(dir).filter(name => READ.has(name) && !NEVER_READ.has(name));
  const bytesIn = names.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
  const started = Date.now();
  try {
    const read = new Map(names.map(name => [name, readFileSync(join(dir, name), 'utf8')]));
    const converted = convertRun(runPath, read);
    const target = join(out, runPath);
    mkdirSync(target, { recursive: true });
    converted.files.forEach((content, name) => writeFileSync(join(target, name), content));
    const failedChecks = converted.manifest.Conversion?.Checks.filter(check => !check.Passed) ?? [];
    const bytesOut = converted.manifest.Files.reduce((sum, file) => sum + file.Bytes, 0);
    console.log(
      `[${index + 1}/${directories.length}] ${runPath} ${(bytesIn / 1e6).toFixed(1)} MB → ${(bytesOut / 1e6).toFixed(1)} MB in ${Date.now() - started} ms${failedChecks.length ? ` (${failedChecks.length} checks failed)` : ''}`
    );
    return {
      RunKey: converted.manifest.RunKey,
      Endorsement: converted.manifest.Endorsement,
      Version: converted.manifest.Version,
      Outcome: converted.manifest.Outcome ?? null,
      BytesIn: bytesIn,
      BytesOut: bytesOut,
      FailedChecks: failedChecks,
      Notes: converted.manifest.Conversion?.Notes ?? []
    };
  } catch (error) {
    console.log(`[${index + 1}/${directories.length}] ${runPath} FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return { RunKey: runPath, Error: error instanceof Error ? error.message : String(error), BytesIn: bytesIn };
  }
});

const summary = {
  Runs: results.length,
  Converted: results.filter(r => !r.Error).length,
  Errors: results.filter(r => r.Error).length,
  WithFailedChecks: results.filter(r => r.FailedChecks?.length).length,
  BytesIn: results.reduce((sum, r) => sum + r.BytesIn, 0),
  BytesOut: results.reduce((sum, r) => sum + (r.BytesOut ?? 0), 0),
  Results: results
};
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'conversion-summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
console.log(
  `${summary.Converted} converted, ${summary.Errors} errors, ${summary.WithFailedChecks} with failed checks; ${(summary.BytesIn / 1e9).toFixed(2)} GB → ${(summary.BytesOut / 1e9).toFixed(2)} GB`
);
