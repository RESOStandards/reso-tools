import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RunFilesIo, chooseFiles, defaultOutDir, formatBytes, formatRunFilesTable, runCloudFiles } from '../../src/cli/cloud-files.js';
import {
  type CloudRunFileLink,
  type CloudRunFiles,
  fetchCloudRunFile,
  linkCloudRunFile,
  listCloudRunFiles,
  saveCloudRunFile
} from '../../src/cloud/runs.js';

/**
 * A cloud run's stored files: listing them, linking one, saving it, and `cloud files` over all three.
 *
 * Identities here are synthetic.
 */

const SERVICES = 'https://services.example.org';
const TOKEN = 'test-token';
const ID = 'qa-T00000000-1700000000000';
const CONFIG = 'M00000123-50000';
const FILES_URL = `${SERVICES}/v2/certification/requests/${ID}/${CONFIG}/files`;
const NOT_VISIBLE = 'No run with that request id and recipient is visible to this token.';

const reply = (status: number, body: unknown, statusText = '') => ({
  ok: status >= 200 && status < 300,
  status,
  statusText,
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
});

const LISTING: CloudRunFiles = {
  certificationRequestId: ID,
  recipientConfigId: CONFIG,
  status: 'failed',
  files: [
    {
      fileName: 'data-availability-schema-validation-errors.json',
      bytes: 360,
      lastModified: '2026-12-18T00:30:01.000Z',
      label: 'Schema validation errors'
    },
    { fileName: 'metadata.xml', bytes: 2048, label: 'Server metadata (XML)' },
    { fileName: 'report.json', bytes: 100 }
  ]
};

const LINK: CloudRunFileLink = {
  fileName: 'metadata.xml',
  url: 'https://results.s3.example.test/run/metadata.xml?X-Amz-Signature=sentinel',
  expiresInSeconds: 300
};

const run = { bearerToken: TOKEN, certificationRequestId: ID, recipientConfigId: CONFIG };

beforeEach(() => {
  process.env.RESO_SERVICES_URL = SERVICES;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(process.env, 'RESO_SERVICES_URL');
});

describe('listCloudRunFiles', () => {
  it('reads the files route for the run and recipient, with the bearer, and returns the listing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, LISTING));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listCloudRunFiles(run)).resolves.toEqual(LISTING);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(FILES_URL);
    expect(init).toMatchObject({ method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } });
  });

  it("gives the service's reason when the run is not visible", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(404, { message: NOT_VISIBLE }, 'Not Found')));
    await expect(listCloudRunFiles(run)).rejects.toThrow(NOT_VISIBLE);
  });

  it('refuses a listing that names a file outside the run', async () => {
    const outside = { ...LISTING, files: [...LISTING.files, { fileName: '../elsewhere.json', bytes: 1 }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(200, outside)));
    await expect(listCloudRunFiles(run)).rejects.toThrow('without a list of files');
  });
});

describe('linkCloudRunFile', () => {
  it('asks for one file by name and returns its link', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, LINK));
    vi.stubGlobal('fetch', fetchMock);

    await expect(linkCloudRunFile({ ...run, fileName: 'metadata.xml' })).resolves.toEqual(LINK);
    expect(fetchMock.mock.calls[0][0]).toBe(`${FILES_URL}/metadata.xml`);
  });

  it('refuses a name that is not a file name, before anything is sent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(linkCloudRunFile({ ...run, fileName: '..' })).rejects.toThrow('not a file name');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an answer that links a different file', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(200, { ...LINK, fileName: 'report.json' })));
    await expect(linkCloudRunFile({ ...run, fileName: 'metadata.xml' })).rejects.toThrow('without a link to that file');
  });
});

describe('fetchCloudRunFile', () => {
  it('sends no credential with the link', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, '<xml/>'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchCloudRunFile(LINK);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(LINK.url);
    expect(init).toEqual({ method: 'GET', redirect: 'manual' });
  });

  it('refuses an address that is not https, before anything is sent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchCloudRunFile({ ...LINK, url: 'http://results.example.test/x' })).rejects.toThrow('is not https');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a redirect rather than following it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(302, '')));
    await expect(fetchCloudRunFile(LINK)).rejects.toThrow('a redirect, which is never followed');
  });
});

describe('saveCloudRunFile', () => {
  const body = (text: string) => ({ ...reply(200, text), body: new Blob([text]).stream() });

  it('writes the file, and never overwrites one already there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'run-files-'));
    try {
      const path = join(dir, 'nested', 'metadata.xml');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => body('<edmx/>'))
      );
      await saveCloudRunFile(LINK, path);
      expect(await readFile(path, 'utf8')).toBe('<edmx/>');

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => body('replacement'))
      );
      await expect(saveCloudRunFile(LINK, path)).rejects.toThrow('is already there and was left as it was');
      expect(await readFile(path, 'utf8')).toBe('<edmx/>');

      const existing = join(dir, 'report.json');
      await writeFile(existing, 'mine');
      await expect(saveCloudRunFile({ ...LINK, fileName: 'report.json' }, existing)).rejects.toThrow('already there');
      expect(await readFile(existing, 'utf8')).toBe('mine');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('cloud files', () => {
  const io = (over: Partial<RunFilesIo> = {}) => {
    const said: string[] = [];
    const saved: string[] = [];
    const value: RunFilesIo = {
      list: async () => LISTING,
      link: async fileName => ({ ...LINK, fileName }),
      save: async (_link, path) => {
        saved.push(path);
      },
      say: line => {
        said.push(line);
      },
      ...over
    };
    return { value, said, saved };
  };

  it('sizes files as a person reads them', () => {
    expect([0, 360, 1024, 2048, 6.1 * 1024 * 1024, 5 * 1024 ** 3].map(formatBytes)).toEqual([
      '0 B',
      '360 B',
      '1.0 KiB',
      '2.0 KiB',
      '6.1 MiB',
      '5.0 GiB'
    ]);
  });

  it('lists the files with what each is, and says so when there are none', () => {
    const table = formatRunFilesTable(LISTING);
    expect(table.split('\n')[0]).toBe(`${ID} for ${CONFIG} (failed)`);
    expect(table).toContain('Schema validation errors');
    expect(table).toContain('2026-12-18T00:30:01');
    expect(formatRunFilesTable({ ...LISTING, files: [] })).toContain('This run stored no files.');
  });

  it('chooses the files asked for, once each, and names any the run did not store', () => {
    expect(chooseFiles(LISTING, { get: ['metadata.xml', 'metadata.xml', 'nope.json'], all: false })).toEqual({
      chosen: [LISTING.files[1]],
      unknown: ['nope.json']
    });
    expect(chooseFiles(LISTING, { get: [], all: true }).chosen).toEqual(LISTING.files);
  });

  it('only lists when nothing is asked for', async () => {
    const { value, saved } = io();
    const link = vi.spyOn(value, 'link');
    await expect(runCloudFiles({ certificationRequestId: ID, recipientConfigId: CONFIG, get: [], all: false }, value)).resolves.toBe(0);
    expect(link).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('saves every file under ./<request>/<recipient> by default', async () => {
    const { value, saved } = io();
    await expect(runCloudFiles({ certificationRequestId: ID, recipientConfigId: CONFIG, get: [], all: true }, value)).resolves.toBe(0);
    expect(defaultOutDir({ certificationRequestId: ID, recipientConfigId: CONFIG })).toBe(join(ID, CONFIG));
    expect(saved).toEqual(LISTING.files.map(file => join(ID, CONFIG, file.fileName)));
  });

  it('keeps going past a file it cannot save, and exits 1', async () => {
    const { value, said, saved } = io({
      save: async (link, path) => {
        if (link.fileName === 'metadata.xml') throw new Error('already there');
        saved.push(path);
      }
    });
    const code = await runCloudFiles({ certificationRequestId: ID, recipientConfigId: CONFIG, get: [], all: true, outDir: 'out' }, value);
    expect(code).toBe(1);
    expect(saved).toEqual([join('out', 'data-availability-schema-validation-errors.json'), join('out', 'report.json')]);
    expect(said).toContain('Could not save metadata.xml: already there');
  });

  it('exits 1 when asked for a file the run did not store', async () => {
    const { value, said } = io();
    const code = await runCloudFiles({ certificationRequestId: ID, recipientConfigId: CONFIG, get: ['nope.json'], all: false }, value);
    expect(code).toBe(1);
    expect(said).toContain('Not stored by this run: nope.json');
  });
});
