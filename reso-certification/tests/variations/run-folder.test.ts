/**
 * The run's folder, packed to go with a submission (Josh, 2026-11-06 and 2026-11-17: every push stores its run's
 * folder, compressed, in the organization's results directory).
 *
 * What these pin: only what a run writes goes, so an RCF run started beside the provider's data never uploads that
 * data or a config; a folder that is not a run's is refused before anything is read, so a report copied into Downloads
 * never uploads Downloads; no credential is ever packed, because the request log is always left out and any other file
 * holding something shaped like one is left out whole and named; and every file that goes is byte for byte the run's.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openZip, openZipEntry, zipEntries } from '../../src/rcf/zip.js';
import {
  LEFT_OUT_NOT_WRITTEN_BY_A_RUN,
  LEFT_OUT_REQUEST_LOG,
  REQUEST_LOG_FILE,
  RUN_FOLDER_MANIFEST,
  RUN_FOLDER_MAX_BYTES,
  credentialIn,
  leftOutHolds,
  packRunFolder
} from '../../src/variations/run-folder.js';

/** Plainly not a credential, and long enough to be taken for one. */
const FAKE = 'fake-test-credential-000000';

/** A JSON Web Token's shape around plainly synthetic claims, built here so no token is written in the source. */
const FAKE_JWT = [{ alg: 'none' }, { sub: 'synthetic-test' }]
  .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
  .join('.');

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'run-folder-test-'));

const METADATA = `${JSON.stringify(
  {
    description: 'RESO Data Dictionary Metadata Report',
    version: '2.1',
    fields: [{ resourceName: 'Member', fieldName: 'MemberPassword', type: 'Edm.String' }],
    lookups: [{ lookupName: 'ConstructionMaterials', lookupValue: 'Load Bearer Walls' }]
  },
  null,
  2
)}\n`;

const TRACE = `${JSON.stringify(
  {
    serviceRootUri: 'https://api.example.org/odata',
    responses: [{ requestUri: `/Property?$top=100&access_token=${FAKE}&$skiptoken=page-2`, recordCount: 100 }]
  },
  null,
  2
)}\n`;

/** A DD run's folder as a run leaves it, plus whatever else a test puts there. */
const runFolder = async (extra: Readonly<Record<string, string>> = {}): Promise<string> => {
  const dir = await scratch();
  const files = {
    'metadata-report.json': METADATA,
    [REQUEST_LOG_FILE]: TRACE,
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

describe('what counts as a credential', () => {
  it.each([
    ['a token in a query string', `/Property?$top=10&access_token=${FAKE}`, 'a credential in a query string'],
    ['the first query parameter', `/Property?api_key=${FAKE}`, 'a credential in a query string'],
    ["XML's escaped ampersand", `/Property?$top=1&amp;token=${FAKE}`, 'a credential in a query string'],
    ["JSON's escaped ampersand", `/Property?$top=1\\u0026client_secret=${FAKE}`, 'a credential in a query string'],
    ['a signed address', `https://files.example.org/x.zip?X-Amz-Signature=${FAKE}`, 'a credential in a query string'],
    ['a user and password in an address', `https://someone:${FAKE}@api.example.org/odata`, 'a user name and password in an address'],
    ['a basic Authorization header', `"Authorization": "Basic ${FAKE}"`, 'an Authorization header'],
    ['an Authorization header line', `authorization: Bearer ${FAKE}`, 'an Authorization header'],
    ['a bearer token in a message', `token rejected: Bearer ${FAKE}`, 'a bearer token'],
    ['a JSON Web Token', `rejected ${FAKE_JWT}.`, 'a JSON Web Token'],
    ['a credential-named JSON value', `{ "clientSecret": "${FAKE}" }`, 'a credential-named value'],
    ['a password value', `{ "password": "${FAKE}" }`, 'a credential-named value']
  ])('finds %s', (_label, text, kind) => {
    expect(credentialIn(text)).toBe(kind);
  });

  it('leaves paging cursors, Data Dictionary names, ordinary words, empty values and plain addresses alone', () => {
    const text = [
      '"requestUri": "/Property?$skiptoken=abc123def456ghi789&$top=100"',
      '"fieldName": "MemberPassword"',
      '"lookupValue": "Load Bearer Walls"',
      '"password": ""',
      '"ddWikiUrl": "https://ddwiki.reso.org/pages/viewpage.action?pageId=30474445"',
      '"serviceRoot": "https://api.example.org:8443/odata"'
    ].join('\n');
    expect(credentialIn(text)).toBeUndefined();
  });
});

describe('packing a run folder', () => {
  it('packs the files a run writes byte for byte, and the manifest gives each one’s size and SHA-256', async () => {
    const folder = await runFolder();
    const packed = await pack(folder);
    const stored = await unzip(packed.path);

    expect(Object.keys(stored).sort()).toEqual(['metadata-report.json', 'report.json', RUN_FOLDER_MANIFEST, 'variations-report.json']);
    for (const file of packed.files) {
      const onDisk = await readFile(join(folder, file.path), 'utf8');
      expect(stored[file.path]).toBe(onDisk);
      expect(file.sha256).toBe(sha256(onDisk));
      expect(file.bytes).toBe(Buffer.byteLength(onDisk, 'utf8'));
    }
    const manifest = JSON.parse(stored[RUN_FOLDER_MANIFEST] ?? '{}');
    expect(manifest.files).toEqual(packed.files);
    expect(packed.sha256).toBe(
      createHash('sha256')
        .update(await readFile(packed.path))
        .digest('hex')
    );
  });

  it('always leaves out the request log, even with no credential in it, and says why', async () => {
    const clean = await pack(await runFolder({ [REQUEST_LOG_FILE]: '{ "responses": [] }\n' }));
    expect(clean.leftOut).toEqual([{ name: REQUEST_LOG_FILE, reason: LEFT_OUT_REQUEST_LOG }]);
    expect((await unzip(clean.path))[REQUEST_LOG_FILE]).toBeUndefined();
  });

  it('leaves out whole any other file holding a credential, names the kind and never the value, and changes nothing on disk', async () => {
    const detailed = `{ "steps": [{ "error": "GET https://api.example.org/odata/Property?access_token=${FAKE} failed" }] }\n`;
    const folder = await runFolder({ 'report-detailed.json': detailed });
    const packed = await pack(folder);
    const stored = await unzip(packed.path);

    expect(packed.leftOut).toContainEqual({ name: 'report-detailed.json', reason: leftOutHolds('a credential in a query string') });
    expect(stored['report-detailed.json']).toBeUndefined();
    for (const body of Object.values(stored)) expect(body).not.toContain(FAKE);
    expect(await readFile(join(folder, 'report-detailed.json'), 'utf8')).toBe(detailed);
  });

  it('finds a credential that falls across a read boundary', async () => {
    // A file is read 64 KiB at a time; the token starts six bytes before the first boundary.
    const body = `${'x'.repeat(65_530)}&access_token=${FAKE}&$top=1\n`;
    const packed = await pack(await runFolder({ 'report-detailed.json': body }));
    expect(packed.leftOut).toContainEqual({ name: 'report-detailed.json', reason: leftOutHolds('a credential in a query string') });
  });

  it('leaves out anything a run does not write, unread, and names it', async () => {
    // An RCF run writes into the folder it was started from, beside the provider's own data and maybe a config.
    const folder = await runFolder({ 'listings.json': '[]\n', 'config.json': `{ "clientSecret": "${FAKE}" }\n`, '.env': 'X=1\n' });
    await mkdir(join(folder, 'records'));
    const packed = await pack(folder);
    const stored = await unzip(packed.path);

    expect(packed.leftOut).toEqual([
      { name: '.env', reason: LEFT_OUT_NOT_WRITTEN_BY_A_RUN },
      { name: 'config.json', reason: LEFT_OUT_NOT_WRITTEN_BY_A_RUN },
      { name: REQUEST_LOG_FILE, reason: LEFT_OUT_REQUEST_LOG },
      { name: 'listings.json', reason: LEFT_OUT_NOT_WRITTEN_BY_A_RUN },
      { name: 'records', reason: LEFT_OUT_NOT_WRITTEN_BY_A_RUN }
    ]);
    for (const { name } of packed.leftOut) expect(stored[name]).toBeUndefined();
    expect(JSON.parse(stored[RUN_FOLDER_MANIFEST] ?? '{}').leftOut).toEqual(packed.leftOut);
  });

  it('never follows a link named like a report', async () => {
    const outside = await scratch();
    await writeFile(join(outside, 'secrets.txt'), `password=${FAKE}\n`);
    const folder = await runFolder();
    await symlink(join(outside, 'secrets.txt'), join(folder, 'report-detailed.json'));
    const packed = await pack(folder);

    expect(packed.leftOut).toContainEqual({ name: 'report-detailed.json', reason: LEFT_OUT_NOT_WRITTEN_BY_A_RUN });
    expect((await unzip(packed.path))['report-detailed.json']).toBeUndefined();
  });

  it('packs nothing when a file takes on a credential after it was checked', async () => {
    const folder = await runFolder({ 'report-detailed.json': '{ "steps": [] }\n' });
    const zipPath = join(await scratch(), 'current.zip');
    const changeIt = async (): Promise<void> => writeFile(join(folder, 'report-detailed.json'), `{ "token": "${FAKE}" }\n`);

    await expect(packRunFolder(folder, zipPath, { betweenReads: changeIt })).rejects.toThrow(/changed while it was packed/);
    expect(existsSync(zipPath)).toBe(false);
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

  it('refuses a pack over the limit, and removes it; the limit is the service’s, 1 GiB', async () => {
    expect(RUN_FOLDER_MAX_BYTES).toBe(1024 ** 3);
    const zipPath = join(await scratch(), 'current.zip');
    const result = await packRunFolder(await runFolder(), zipPath, { maxBytes: 10 });
    expect(result).toEqual({ refused: expect.stringContaining('over the') });
    expect(existsSync(zipPath)).toBe(false);
  });
});
