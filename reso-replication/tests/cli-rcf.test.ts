/**
 * The `reso-replicate` command line on RESO Common Format files: validate a clean input, fail on an error, stop before
 * reading under --strict, resume, and refuse what does not apply.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../src/cli/command.js';
import { ENGINE_FILES } from '../src/output/files.js';
import { cli } from './support/cli.js';

const PROPERTY_CONTEXT = 'urn:reso:metadata:2.0:resource:property';

const folder = (): string => mkdtempSync(join(tmpdir(), 'engine-cli-rcf-'));

const inputOf = (files: Readonly<Record<string, unknown>>): string => {
  const dir = folder();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), JSON.stringify(content));
  }
  return dir;
};

const listings = (count: number, from = 1): ReadonlyArray<Record<string, unknown>> =>
  Array.from({ length: count }, (_, index) => ({ ListingKey: `L${from + index}`, City: 'Herndon' }));

describe('the command line on RESO Common Format files', () => {
  it('validates a clean input from the Data Dictionary reference its context names', async () => {
    const input = inputOf({ 'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(3) } });
    const out = folder();
    const run = await cli('validate', '--rcf', input, '--out', out, '--json');
    expect(run.code, run.err.join('\n')).toBe(EXIT.done);
    expect(run.result).toMatchObject({
      status: 'complete',
      walks: 1,
      recordsRead: 3,
      recordsHeld: 3,
      recordsWithErrors: 0,
      payloadsWithErrors: 0,
      payloads: 1,
      payloadsRefused: 0
    });
    for (const name of Object.values(ENGINE_FILES)) expect(existsSync(join(out, name)), name).toBe(true);
    expect(JSON.parse(readFileSync(join(out, ENGINE_FILES.requestSummary), 'utf8'))).toEqual([]);
  });

  it('fails validation on a payload error, and under --strict stops before reading a record', async () => {
    const input = inputOf({
      'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(2) },
      'b.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:nosuchresource', value: [{ X: 1 }] }
    });
    const run = await cli('validate', '--rcf', input, '--json');
    expect(run.code).toBe(EXIT.findings);
    expect(run.result).toMatchObject({ recordsRead: 2, recordsWithErrors: 0, payloadsWithErrors: 1, payloadsRefused: 1 });

    const strict = await cli('validate', '--rcf', input, '--strict', '--json');
    expect(strict.code).toBe(EXIT.stoppedStrict);
    expect(strict.result).toMatchObject({ status: 'stopped-strict', payloadsWithErrors: 1 });
    expect(strict.lines.filter(line => line.type === 'page')).toEqual([]);
  });

  it('reports an input none of whose payloads can be read, and fails a validation that read no record', async () => {
    const refused = inputOf({ 'a.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:nosuchresource', value: [{ X: 1 }] } });
    const run = await cli('validate', '--rcf', refused, '--json');
    expect(run.code).toBe(EXIT.findings);
    expect(run.result).toMatchObject({ status: 'complete', walks: 0, recordsRead: 0, payloadsRefused: 1, payloadsWithErrors: 1 });

    // An input that holds no payload is a failure of the input, whichever command reads it.
    const none = inputOf({ 'config.json': { providerUoi: 'x' } });
    const empty = await cli('validate', '--rcf', none);
    expect(empty.code).toBe(EXIT.failed);
    expect(empty.err[0]).toContain('holds no RCF payload');
    expect((await cli('replicate', '--rcf', none, '--json')).code).toBe(EXIT.failed);

    // A validation that skips every walk, as a resumed one can, read no record and does not pass.
    const input = inputOf({ 'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(1) } });
    const state = folder();
    expect((await cli('validate', '--rcf', input, '--state', state)).code).toBe(EXIT.done);
    const again = await cli('validate', '--rcf', input, '--state', state);
    expect(again.code).toBe(EXIT.findings);
    expect(again.out).toContain('No record was read, so nothing was validated.');
  });

  it('replicates without validating, still reporting a payload it could not read', async () => {
    const input = inputOf({
      'a.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:Property', value: listings(2) },
      'b.json': { '@reso.context': 'not a context', value: [{ X: 1 }] }
    });
    const run = await cli('replicate', '--rcf', input, '--json');
    expect(run.code).toBe(EXIT.done);
    // The malformed context of a.json is a validation finding; b.json, which was not read, is always reported.
    expect(run.result).toMatchObject({ recordsRead: 2, payloadsWithErrors: 1, payloadsRefused: 1 });
  });

  it('resumes into a state directory, and reads the version from --dd-version over the context', async () => {
    const input = inputOf({ 'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(5) } });
    const state = folder();
    const first = await cli('replicate', '--rcf', input, '--state', state, '--page-size', '2', '--json');
    expect(first.result).toMatchObject({ status: 'complete', resumed: false, recordsRead: 5, recordsHeld: 5 });
    const again = await cli('replicate', '--rcf', input, '--state', state, '--json');
    expect(again.result).toMatchObject({ status: 'complete', resumed: true, walksSkipped: 1, recordsRead: 0, recordsHeld: 5 });

    const mismatch = await cli('validate', '--rcf', input, '--dd-version', '2.1', '--json');
    expect(mismatch.code).toBe(EXIT.findings);
    expect(mismatch.result).toMatchObject({ payloadsWithErrors: 1 });
  });

  it('refuses options that read a Web API, both sources at once, and a version with no reference', async () => {
    const input = inputOf({ 'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(1) } });
    const strategies = await cli('replicate', '--rcf', input, '--strategies', 'next-link');
    expect(strategies.code).toBe(EXIT.usage);
    expect(strategies.err[0]).toContain('--strategies read a Web API');
    expect((await cli('replicate', '--rcf', input, '--url', 'http://localhost:1')).code).toBe(EXIT.usage);
    expect((await cli('replicate')).err[0]).toContain('--url or --rcf is required');
    const unknown = await cli('validate', '--rcf', input, '--dd-version', '9.9');
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err[0]).toContain('There is no Data Dictionary 9.9 reference');
  });
});
