/**
 * Submitting a variations report: the shared path the CLI and the desktop both call.
 *
 * What these pin is mostly the REFUSALS, because the happy path is a POST and the refusals are where
 * the design decisions live:
 *
 *   - A lock refusal is its own error code, not a generic failure, so a caller can say "Anna has this
 *     open until 14:30" instead of printing a status.
 *   - No flag reaches past a lock. `overwrite` is consent for a pending review with no lock, and a
 *     lock a stateless call could clear would not be a lock.
 *   - A 503 is reported as "nothing was written, retry" rather than as a failed report, because the
 *     service refuses rather than half-writing when it cannot verify lock state.
 *   - A dry run touches nothing at all -- not even a probe, since a dry run that contacted the
 *     service would be a different operation from the one it previews.
 *   - Every push carries its run's folder (Josh, 2026-11-06 and 2026-11-17). The folder is uploaded
 *     first and the push names it; a push is never sent unless the upload landed, so no review starts
 *     without the run it came from.
 *
 * And the identity: this sends none and reports back whatever the service issued. Deriving it here
 * would mean two implementations having to agree forever, because the service builds `endorsementId`
 * from it and scopes the pool sweep by that.
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockHolderOf } from '../../src/sdk/common.js';
import { submitVariationsReportViaService } from '../../src/variations/submit.js';

const REPORT = {
  version: '2.1',
  providerUoi: 'T00000076',
  providerUsi: '50009',
  recipientUoi: 'M00000100',
  changes: [
    { resourceName: 'Property', fieldName: 'Sprinklers' },
    { resourceName: 'Property', fieldName: 'Fencing' }
  ]
};

const COORDINATES = `${REPORT.version}/${REPORT.providerUoi}/${REPORT.providerUsi}/${REPORT.recipientUoi}`;
const ROUTE = `/v2/certification/variations-reports/${COORDINATES}`;
/** Where the slot is asked for: its own route, at the same coordinates, never one under the report's. */
const SLOT_ROUTE = `/v2/certification/variations-report-uploads/${COORDINATES}`;
const UPLOADS = 'https://uploads.example.org/';

const SLOT = {
  uploadId: '0b7e1f4c-3a52-4d0e-9c1b-2f6a8d9e0c11',
  url: UPLOADS,
  fields: { key: 'slot-key', policy: 'slot-policy' },
  expiresAt: '2026-11-17T20:00:00.000Z',
  maxBytes: 5_000_000
};

const ok = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, statusText: 'OK', json: async () => body, text: async () => '' }) as unknown as Response;

const fail = (status: number, body?: unknown) =>
  ({
    ok: false,
    status,
    statusText: 'Refused',
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? ''))
  }) as unknown as Response;

/** What each step answers. A test changes one; the others stay a success. */
let answers: { slot: Response; upload: Response; push: Response };
let fetchMock: ReturnType<typeof vi.fn>;
/** A run's folder, as a run leaves it. */
let folder: string;

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'submit-test-'));

beforeEach(async () => {
  process.env.RESO_SERVICES_URL = 'https://services.example.org';
  answers = { slot: ok(SLOT), upload: ok(undefined, 204), push: ok({ variationsReportId: 'issued-by-the-server' }) };
  fetchMock = vi.fn(async (url: unknown) => {
    const address = String(url);
    if (address.startsWith(UPLOADS)) return answers.upload;
    if (address.includes('/v2/certification/variations-report-uploads/')) return answers.slot;
    return answers.push;
  });
  vi.stubGlobal('fetch', fetchMock);

  folder = await scratch();
  await writeFile(join(folder, 'metadata-report.json'), '{ "version": "2.1", "fields": [] }\n');
  await writeFile(join(folder, 'report.json'), '{ "outcome": "passed" }\n');
  await writeFile(join(folder, 'variations-report.json'), `${JSON.stringify(REPORT)}\n`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  // `process.env.X = undefined` coerces to the STRING "undefined" and leaves the key present,
  // so every "throws when unset" assertion silently stops throwing. Only `delete` unsets.
  // biome-ignore lint/performance/noDelete: unsetting an env var requires `delete`.
  delete process.env.RESO_SERVICES_URL;
});

const submit = (over: Record<string, unknown> = {}) =>
  submitVariationsReportViaService({ report: REPORT, runFolder: folder, bearerToken: 'tok', fromCli: true, ...over });

const callsTo = (match: (url: string) => boolean) => fetchMock.mock.calls.filter(([url]) => match(String(url)));
const pushCalls = () => callsTo(url => url.endsWith(ROUTE));
const pushBody = () => JSON.parse(String((pushCalls()[0]?.[1] as RequestInit).body));

describe('the report’s size is read from its level buckets', () => {
  it('counts the five buckets, because an on-disk report has no changes array', async () => {
    // A run writes resources/fields/lookups/expansions/complexTypes. `changes` is what the SERVICE
    // stores, built on its side, and no report on disk carries one -- so reading it reported every
    // real submission as "0 change(s)", on the one line an operator reads to confirm the push.
    const bucketed = {
      version: '2.1',
      providerUoi: 'T00000045',
      providerUsi: '50013',
      recipientUoi: 'M00000574',
      fields: [{ level: 'field', resourceName: 'Property', fieldName: 'OKC_SoilType' }],
      lookups: [
        { level: 'lookup', resourceName: 'Property', fieldName: 'LeaseTerm', lookupValue: 'Months - 3' },
        { level: 'lookup', resourceName: 'Property', fieldName: 'LeaseTerm', lookupValue: 'Months - 4' }
      ]
    };
    const result = await submitVariationsReportViaService({ report: bucketed, runFolder: folder, bearerToken: 'tok', fromCli: true });
    expect(result.changeCount).toBe(3);
  });

  it('still honors a flat changes array, which a report fetched back from the service has', async () => {
    const result = await submit();
    expect(result.changeCount).toBe(2);
  });
});

describe('a submission is a full replace, declared explicitly', () => {
  it('declares replaceReviewRows so the service does not have to infer it', async () => {
    // A fresh run is a COMPLETE report, never a delta. Absence of the flag means delta, so the safe
    // reading is the default -- saying so explicitly is correct here, not merely cautious.
    await submit();
    expect(pushBody().replaceReviewRows).toBe(true);
  });

  it('sends NO variationsReportId — the service issues it', async () => {
    // Deriving it client-side is what this avoids: the service builds endorsementId from it and
    // scopes the pool sweep by that, so two implementations would have to agree byte-for-byte.
    await submit();
    expect(pushBody().variationsReportId).toBeUndefined();
  });

  it('reports back the identity the service issued, as the caller’s handle', async () => {
    const result = await submit();
    expect(result.variationsReportId).toBe('issued-by-the-server');
  });

  it('addresses the route by the report’s own coordinates', async () => {
    await submit();
    expect(pushCalls()).toHaveLength(1);
  });
});

describe('every push carries its run’s folder', () => {
  it('uploads the folder first, and the push names the upload', async () => {
    const result = await submit();
    const order = fetchMock.mock.calls.map(([url]) => {
      const address = String(url);
      if (address.startsWith(UPLOADS)) return 'upload';
      return address.endsWith(SLOT_ROUTE) ? 'slot' : 'push';
    });

    expect(order).toEqual(['slot', 'upload', 'push']);
    expect(pushBody().runFolder).toEqual({ uploadId: SLOT.uploadId, bytes: result.runFolder.bytes, sha256: result.runFolder.sha256 });
    expect(result.runFolder.files.map(file => file.path)).toEqual(['metadata-report.json', 'report.json', 'variations-report.json']);
    expect(result.runFolder.leftOut).toEqual([]);
  });

  it('asks for the slot on its own route at the report’s coordinates, with the size and digest it will send', async () => {
    const result = await submit();
    const [url, init] = callsTo(address => address.endsWith(SLOT_ROUTE))[0] ?? [];

    expect(String(url)).toBe(`https://services.example.org${SLOT_ROUTE}`);
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ bytes: result.runFolder.bytes, sha256: result.runFolder.sha256 });
  });

  it('sends no push when the upload fails', async () => {
    answers.upload = fail(403, '<Error><Code>AccessDenied</Code><Message>Policy expired</Message></Error>');
    await expect(submit()).rejects.toThrow(/Uploading the files failed: 403.*AccessDenied/);
    expect(pushCalls()).toHaveLength(0);
  });

  it('sends nothing more when the slot is refused', async () => {
    answers.slot = fail(500, { message: 'no bucket for this environment' });
    await expect(submit()).rejects.toThrow(/no bucket for this environment/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a report body with no folder, before anything is sent', async () => {
    await expect(submitVariationsReportViaService({ report: REPORT, bearerToken: 'tok', fromCli: true })).rejects.toThrow(
      /needs the run's folder/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a report copied out of its run’s folder, before anything is sent', async () => {
    // A report in Downloads would otherwise make Downloads the run's folder.
    const elsewhere = await scratch();
    await writeFile(join(elsewhere, 'variations-report.json'), `${JSON.stringify(REPORT)}\n`);
    await expect(
      submitVariationsReportViaService({ reportPath: join(elsewhere, 'variations-report.json'), bearerToken: 'tok' })
    ).rejects.toThrow(/is not a run's folder/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes the report’s own folder when none is named', async () => {
    const result = await submitVariationsReportViaService({ reportPath: join(folder, 'variations-report.json'), bearerToken: 'tok' });
    expect(result.runFolder.files).toHaveLength(3);
    expect(pushBody().runFolder.uploadId).toBe(SLOT.uploadId);
  });
});

describe('a lock refusal is actionable, not a generic failure', () => {
  const lockedBody = {
    message: 'locked',
    lock: { displayName: 'Anna Reviewer', email: 'anna@example.org', expiresAt: '2026-10-04T14:30:00.000Z', heldByProviderUoi: 'T00000076' }
  };

  it('throws LOCKED rather than SERVICE_ERROR', async () => {
    // Collapsing this into a generic failure would make "retry when they are done" indistinguishable
    // from "something is broken".
    answers.push = fail(409, lockedBody);
    await expect(submit()).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('carries the holder, so a caller can say who to ask', async () => {
    answers.push = fail(409, lockedBody);
    const error = await submit().catch((e: unknown) => e);
    expect(lockHolderOf(error)?.email).toBe('anna@example.org');
    expect(lockHolderOf(error)?.expiresAt).toBe('2026-10-04T14:30:00.000Z');
  });

  it('names the holder in the message too, for a plain terminal', async () => {
    answers.push = fail(409, lockedBody);
    await expect(submit()).rejects.toThrow(/Anna Reviewer/);
  });

  it('still refuses with --overwrite — no flag reaches past a lock', async () => {
    // The rule, in the owner's words: overwrite covers pending reviews with no locks. A lock a
    // stateless call could clear would not be a lock.
    answers.push = fail(409, lockedBody);
    await expect(submit({ overwrite: true })).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('degrades to a usable message when the service names no holder', async () => {
    answers.push = fail(409, { message: 'locked' });
    await expect(submit()).rejects.toThrow(/another user/);
  });

  it('is the same refusal when the service answers it at the slot', async () => {
    answers.slot = fail(409, lockedBody);
    await expect(submit()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(pushCalls()).toHaveLength(0);
  });
});

describe('an unverifiable lock state is not a failed report', () => {
  it('explains that nothing was written and a retry is the fix', async () => {
    // The service fails closed rather than half-writing. Reporting that as "your submission failed"
    // would send someone looking at their report, which is not where the problem is.
    answers.push = fail(503);
    await expect(submit()).rejects.toThrow(/wrote nothing|not a problem with your report/i);
  });
});

describe('a dry run touches nothing', () => {
  it('makes no request at all', async () => {
    const result = await submit({ dryRun: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.dryRun).toBe(true);
  });

  it('still reports what would be submitted, the folder included', async () => {
    const result = await submit({ dryRun: true });
    expect(result.changeCount).toBe(2);
    expect(result.providerUoi).toBe('T00000076');
    expect(result.runFolder.files).toEqual([
      { path: 'metadata-report.json', bytes: 35 },
      { path: 'report.json', bytes: 24 },
      { path: 'variations-report.json', bytes: Buffer.byteLength(`${JSON.stringify(REPORT)}\n`) }
    ]);
    expect(result.runFolder.totalBytes).toBe(result.runFolder.files.reduce((sum, file) => sum + file.bytes, 0));
    expect(result.runFolder.leftOut).toEqual([]);
  });

  it('needs no credentials, because it contacts nothing', async () => {
    // A dry run that demanded auth would be checking something it does not use.
    const result = await submitVariationsReportViaService({ report: REPORT, runFolder: folder, dryRun: true, fromCli: true });
    expect(result.dryRun).toBe(true);
  });

  it('refuses a folder the real push would refuse', async () => {
    await expect(submit({ dryRun: true, runFolder: await scratch() })).rejects.toThrow(/is not a run's folder/);
  });
});

describe('a report that is not a variations report is caught before anything is sent', () => {
  it('names the missing coordinates rather than failing at the service', async () => {
    // The likeliest mistake is pointing this at metadata-report.json, which carries none of them.
    await expect(
      submitVariationsReportViaService({ report: { version: '2.1' }, runFolder: folder, bearerToken: 'tok', fromCli: true })
    ).rejects.toThrow(/providerUoi, providerUsi, recipientUoi/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('auth wording follows the surface', () => {
  it('tells a CLI user to fix .env', async () => {
    answers.slot = fail(401);
    await expect(submit()).rejects.toThrow(/\.env/);
  });

  it('tells a session user to log in again', async () => {
    answers.slot = fail(401);
    await expect(submit({ fromCli: false })).rejects.toThrow(/log in again/i);
  });
});
