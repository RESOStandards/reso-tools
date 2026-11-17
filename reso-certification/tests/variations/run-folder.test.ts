/**
 * The run's folder, packed to go with a submission (Josh, 2026-11-06 and 2026-11-17: every push stores its run's
 * folder, compressed, in the organization's results directory).
 *
 * What these pin: only what a run writes goes, so an RCF run started beside the provider's data never uploads that
 * data; a folder that is not a run's is refused before anything is read, so a report copied into Downloads never
 * uploads Downloads; and a credential in a request's address is masked in the copy, never in the folder on disk.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openZip, openZipEntry, zipEntries } from '../../src/rcf/zip.js';
import { MASKED, RUN_FOLDER_MANIFEST, maskCredentials, packRunFolder } from '../../src/variations/run-folder.js';

/** Plainly not a credential, and long enough to be taken for one. */
const FAKE = 'fake-test-credential-000000';

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'run-folder-test-'));

const METADATA = `${JSON.stringify(
  {
    description: 'RESO Data Dictionary Metadata Report',
    version: '2.1',
    fields: [{ resourceName: 'Member', fieldName: 'MemberPassword', type: 'Edm.String' }]
  },
  null,
  2
)}\n`;

const TRACE = `${JSON.stringify(
  {
    serviceRootUri: 'https://api.example.org/odata',
    responses: [{ requestUri: `https://api.example.org/odata/Property?$top=100&access_token=${FAKE}&$skiptoken=page-2`, recordCount: 100 }]
  },
  null,
  2
)}\n`;

/** A DD run's folder as a run leaves it, plus whatever else a test puts there. */
const runFolder = async (extra: Readonly<Record<string, string>> = {}): Promise<string> => {
  const dir = await scratch();
  const files = {
    'metadata-report.json': METADATA,
    'data-availability-responses.json': TRACE,
    'variations-report.json': '{ "version": "2.1" }\n',
    'report.json': '{ "outcome": "passed" }\n',
    ...extra
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
};

const unzip = async (zipPath: string): Promise<Readonly<Record<string, string>>> => {
  const zip = await openZip(zipPath);
  const out: Record<string, string> = {};
  try {
    for await (const entry of zipEntries(zip)) {
      const chunks: Buffer[] = [];
      for await (const chunk of await openZipEntry(zip, entry)) chunks.push(Buffer.from(chunk));
      out[entry.fileName] = Buffer.concat(chunks).toString('utf8');
    }
  } finally {
    zip.close();
  }
  return out;
};

const pack = async (folder: string) => {
  const result = await packRunFolder(folder, join(await scratch(), 'current.zip'));
  if ('refused' in result) throw new Error(result.refused);
  return result.packed;
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('masking credentials in the copy', () => {
  it.each([
    ['a token in a query string', `?$top=10&access_token=${FAKE}`, `?$top=10&access_token=${MASKED}`],
    ['the first query parameter', `/Property?api_key=${FAKE}`, `/Property?api_key=${MASKED}`],
    ["XML's escaped ampersand", `/Property?$top=1&amp;token=${FAKE}`, `/Property?$top=1&amp;token=${MASKED}`],
    ["JSON's escaped ampersand", `/Property?$top=1\\u0026client_secret=${FAKE}`, `/Property?$top=1\\u0026client_secret=${MASKED}`],
    ['a bearer token', `Authorization: Bearer ${FAKE}`, `Authorization: Bearer ${MASKED}`],
    ['a credential-named JSON value', `{ "clientSecret": "${FAKE}" }`, `{ "clientSecret": "${MASKED}" }`]
  ])('masks %s', (_label, input, expected) => {
    expect(maskCredentials(input)).toEqual({ text: expected, masked: 1 });
  });

  it('leaves paging cursors, field names, ordinary words and empty values alone', () => {
    const text = [
      '"requestUri": "https://api.example.org/odata/Property?$skiptoken=abc123def456ghi789"',
      '"fieldName": "MemberPassword"',
      '"lookupValue": "Load Bearer Walls"',
      '"password": ""'
    ].join('\n');
    expect(maskCredentials(text)).toEqual({ text, masked: 0 });
  });
});

describe('packing a run folder', () => {
  it('packs the files a run writes, and the manifest says what each was stored as', async () => {
    const packed = await pack(await runFolder());
    const stored = await unzip(packed.path);

    expect(Object.keys(stored).sort()).toEqual([
      'data-availability-responses.json',
      'metadata-report.json',
      'report.json',
      RUN_FOLDER_MANIFEST,
      'variations-report.json'
    ]);
    // The metadata report, the file this exists for, goes byte for byte.
    expect(stored['metadata-report.json']).toBe(METADATA);

    const manifest = JSON.parse(stored[RUN_FOLDER_MANIFEST] ?? '{}');
    expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(packed.files.map(file => file.path));
    for (const file of manifest.files as ReadonlyArray<{ path: string; sha256: string; bytes: number }>) {
      expect(file.sha256).toBe(sha256(stored[file.path] ?? ''));
      expect(file.bytes).toBe(Buffer.byteLength(stored[file.path] ?? '', 'utf8'));
    }
    expect(packed.sha256).toBe(
      createHash('sha256')
        .update(await readFile(packed.path))
        .digest('hex')
    );
  });

  it('masks a token in the copy and never in the folder, and counts it', async () => {
    const folder = await runFolder();
    const packed = await pack(folder);
    const trace = (await unzip(packed.path))['data-availability-responses.json'] ?? '';

    expect(trace).toContain(`access_token=${MASKED}`);
    expect(trace).not.toContain(FAKE);
    expect(trace).toContain('$skiptoken=page-2');
    expect(await readFile(join(folder, 'data-availability-responses.json'), 'utf8')).toBe(TRACE);
    expect(packed.masked).toBe(1);
    expect(packed.files.find(file => file.path === 'data-availability-responses.json')?.masked).toBe(1);
  });

  it('masks a credential that falls across a read boundary', async () => {
    // A file is read 64 KiB at a time; the token starts six bytes before the first boundary.
    const line = `${'x'.repeat(65_530)}&access_token=${FAKE}&$top=1\n`;
    const packed = await pack(await runFolder({ 'data-availability-responses.json': `${line}after\n` }));
    const trace = (await unzip(packed.path))['data-availability-responses.json'] ?? '';

    expect(trace).toBe(`${'x'.repeat(65_530)}&access_token=${MASKED}&$top=1\nafter\n`);
  });

  it('leaves out anything a run does not write, and names it', async () => {
    // An RCF run writes into the folder it was started from, beside the provider's own data and maybe a config.
    const folder = await runFolder({ 'listings.json': '[]\n', 'config.json': `{ "clientSecret": "${FAKE}" }\n`, '.env': 'X=1\n' });
    await mkdir(join(folder, 'records'));
    const packed = await pack(folder);
    const stored = await unzip(packed.path);

    expect(packed.leftOut).toEqual(['.env', 'config.json', 'listings.json', 'records']);
    for (const name of packed.leftOut) expect(stored[name]).toBeUndefined();
    expect(JSON.parse(stored[RUN_FOLDER_MANIFEST] ?? '{}').leftOut).toEqual(packed.leftOut);
  });

  it("refuses a folder that is not a run's, and writes nothing", async () => {
    // A report copied into Downloads would otherwise make Downloads the run's folder.
    const folder = await scratch();
    await writeFile(join(folder, 'variations-report.json'), '{}\n');
    await writeFile(join(folder, 'config.json'), '{}\n');
    const zipPath = join(await scratch(), 'current.zip');

    const result = await packRunFolder(folder, zipPath);
    expect(result).toEqual({ refused: expect.stringContaining("is not a run's folder: it has no metadata-report.json") });
    expect(existsSync(zipPath)).toBe(false);
  });

  it('refuses a folder that is not there', async () => {
    const result = await packRunFolder(join(await scratch(), 'missing'), join(await scratch(), 'current.zip'));
    expect(result).toEqual({ refused: expect.stringContaining('does not exist') });
  });

  it('refuses a pack over the limit, and removes it', async () => {
    const zipPath = join(await scratch(), 'current.zip');
    const result = await packRunFolder(await runFolder(), zipPath, { maxBytes: 10 });
    expect(result).toEqual({ refused: expect.stringContaining('over the') });
    expect(existsSync(zipPath)).toBe(false);
  });
});
