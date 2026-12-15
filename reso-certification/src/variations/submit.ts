/**
 * Submit a variations report to the Variations Service.
 *
 * This is the SHARED path. The CLI calls it, and the desktop is meant to call the same function
 * rather than keeping its own copy -- a second implementation of this logic is exactly how the
 * report-id hash ended up duplicated across two repositories with a drift hazard nobody noticed.
 * Presentation differs per surface; the semantics live here.
 *
 * NO PROMPTING, NO TTY AWARENESS. Confirmation is a parameter. A caller decides how consent was
 * obtained -- a terminal prompt, a dialog, or an explicit flag -- and this function behaves
 * identically whichever it was. That matters because the alternative is a command that does
 * different things depending on where it runs, which is how automation quietly performs the
 * destructive act a human would have been warned about.
 *
 * THE REPORT'S IDENTITY IS NOT OURS TO MINT. The service issues `variationsReportId` on a first push
 * and returns the stored one thereafter, so this sends none and reports back whatever came. The
 * alternative -- deriving it here -- would require this implementation and the service's to agree
 * byte-for-byte forever, because the service builds `endorsementId` from it and scopes the pool
 * sweep by that. A one-character divergence means a push addresses a different endorsement and the
 * replace silently fails to replace.
 *
 * PUSHING A REPORT IS STARTING A REVIEW. The same request writes the review rows, so there is no
 * separate "start review" step to call first.
 *
 * EVERY PUSH CARRIES ITS RUN'S FOLDER (Josh, 2026-11-06 and 2026-11-17). The folder the run wrote is
 * packed (`run-folder.ts`), uploaded to a slot the service issues for these coordinates, and named in
 * the push, so a review always has the run it came from: the metadata report above all. The folder
 * can be far larger than a request may be, so it goes straight to storage through a presigned POST,
 * as an RCF cloud run's data does, and the push names the upload. The upload comes first and the push
 * is not sent unless it landed: a review is never started without its folder.
 *
 * The service's side (reso-certification-backend, `run-folders`):
 *   POST {UPLOADS_ROUTE}/{version}/{providerUoi}/{providerUsi}/{recipientUoi}
 *     body { bytes, sha256 } → 201 { uploadId, url, fields, expiresAt, maxBytes }
 *     The slot is for that report's results directory, for an organization the caller holds, in the
 *     token's environment. Its own path rather than one under REPORT_ROUTE, whose routes take a free
 *     fifth segment. The POST it signs fixes the key, the size and the SHA-256, which S3 checks.
 *     409 when someone else holds the report's lock, as the push would be.
 *   POST {REPORT_ROUTE}/{version}/{providerUoi}/{providerUsi}/{recipientUoi}
 *     body gains runFolder { uploadId, bytes, sha256 }; refused unless that upload is the report's
 *     current slot and S3 holds it at that size and SHA-256.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type UploadSlot, uploadSlotOf, uploadToSlot } from '../cloud/runs.js';
import {
  cliAuthRejectedMessage,
  cliAuthRequiredMessage,
  lockedError,
  mintProviderToken,
  resolveServicesUrl,
  serviceError
} from '../sdk/common.js';
import type { LockHolderInfo } from '../sdk/common.js';
import { countBucketedEntries } from './constants.js';
import type { LevelBuckets } from './constants.js';
import { type LeftOut, type PackedRunFolder, packRunFolder } from './run-folder.js';

const REPORT_ROUTE = '/v2/certification/variations-reports';
const UPLOADS_ROUTE = '/v2/certification/variations-report-uploads';

export interface SubmitVariationsReportInput {
  /** Path to the `variations-report.json` a DD or rcf run produced. */
  readonly reportPath?: string;
  /** The report body, when the caller already holds it. Takes precedence over `reportPath`. */
  readonly report?: Record<string, unknown>;
  /**
   * The folder the run wrote, which goes with the report. Defaults to the folder `reportPath` is in,
   * which is where a run writes its report. Required when only `report` is given.
   */
  readonly runFolder?: string;
  /** A session token (desktop/UI). Absent on the CLI, which mints from `.env`. */
  readonly bearerToken?: string;
  /** Shapes the auth-failure wording: a CLI user fixes `.env`, a UI user logs in again. */
  readonly fromCli?: boolean;
  /**
   * Proceed over an existing pending review.
   *
   * This is CONSENT, not a mode. It never overrides a lock: a lock means somebody is actively
   * working, and no flag on a stateless call outranks that. It covers a pending review with no lock
   * and nothing more.
   */
  readonly overwrite?: boolean;
  /** Report what would happen and write nothing. */
  readonly dryRun?: boolean;
}

export interface SubmitVariationsReportResult {
  /** The identity the service issued or confirmed. Print it; it is the user's handle. */
  readonly variationsReportId?: string;
  readonly providerUoi: string;
  readonly providerUsi: string;
  readonly recipientUoi: string;
  readonly version: string;
  /** How many changes the report carried. */
  readonly changeCount: number;
  /** The run's folder as it went, or would go on a dry run. */
  readonly runFolder: RunFolderSummary;
  /** True when nothing was sent because `dryRun` was set. */
  readonly dryRun: boolean;
}

/** What of the run's folder went with the push, or would on a dry run. */
export interface RunFolderSummary {
  /** Each file packed, with its size on disk, exactly as the run wrote it. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>;
  /** The files' size on disk, together. */
  readonly totalBytes: number;
  /** The packed size: what is uploaded. */
  readonly bytes: number;
  readonly sha256: string;
  /** Entries in the folder that were not packed, each with why. */
  readonly leftOut: ReadonlyArray<LeftOut>;
}

const summaryOf = (packed: PackedRunFolder): RunFolderSummary => ({
  files: packed.files.map(({ path, bytes }) => ({ path, bytes })),
  totalBytes: packed.files.reduce((sum, file) => sum + file.bytes, 0),
  bytes: packed.bytes,
  sha256: packed.sha256,
  leftOut: packed.leftOut
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The two auth fields both write paths carry. Structural, so `resolveToken` serves either input. */
interface ServiceAuthInput {
  readonly bearerToken?: string;
  readonly fromCli?: boolean;
}

const resolveToken = async (input: ServiceAuthInput, what: string): Promise<string> => {
  const token = input.bearerToken ?? (await mintProviderToken());
  if (!token) {
    throw serviceError(
      'AUTH_REQUIRED',
      input.fromCli
        ? cliAuthRequiredMessage(what)
        : `${what} requires authentication. Pass a provider token (bearerToken) – e.g. the session token from logging in.`
    );
  }
  return token;
};

/** The four coordinates the route is addressed by, read off the report itself. */
const coordinatesOf = (
  report: Record<string, unknown>
): { version: string; providerUoi: string; providerUsi: string; recipientUoi: string } => {
  const version = typeof report.version === 'string' ? report.version : '';
  const providerUoi = typeof report.providerUoi === 'string' ? report.providerUoi : '';
  const providerUsi = typeof report.providerUsi === 'string' ? report.providerUsi : '';
  const recipientUoi = typeof report.recipientUoi === 'string' ? report.recipientUoi : '';

  const missing = Object.entries({ version, providerUoi, providerUsi, recipientUoi })
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw serviceError(
      'SERVICE_ERROR',
      `The report is missing ${missing.join(', ')}. A DD run's variations-report.json carries all four, as does an rcf run's when it is given --provider-uoi, --provider-usi and --recipient-uoi. This file may be the wrong artifact.`
    );
  }
  return { version, providerUoi, providerUsi, recipientUoi };
};

const lockFrom = (body: unknown): LockHolderInfo | undefined => {
  if (!isRecord(body) || !isRecord(body.lock)) return undefined;
  const { displayName, email, expiresAt, heldByProviderUoi } = body.lock;
  if (typeof displayName !== 'string' || typeof email !== 'string' || typeof expiresAt !== 'string') return undefined;
  return { displayName, email, expiresAt, ...(typeof heldByProviderUoi === 'string' ? { heldByProviderUoi } : {}) };
};

/** A report's four coordinates, as path segments. */
const coordinatePath = (c: ReturnType<typeof coordinatesOf>): string =>
  [c.version, c.providerUoi, c.providerUsi, c.recipientUoi].map(encodeURIComponent).join('/');

/** The route a report is addressed by: its four coordinates. */
const reportUrl = (servicesUrl: string, c: ReturnType<typeof coordinatesOf>): string =>
  `${servicesUrl}${REPORT_ROUTE}/${coordinatePath(c)}`;

/** The route a slot for the report's run folder is asked for at: the same coordinates. */
const uploadsUrl = (servicesUrl: string, c: ReturnType<typeof coordinatesOf>): string =>
  `${servicesUrl}${UPLOADS_ROUTE}/${coordinatePath(c)}`;

/**
 * The error a refusal stands for, or `undefined` for a success. Shared by the slot request and the push, so the two
 * read the service's answers the same way. `unavailable` is what a 503 means at that step.
 */
const refusalOf = async (
  response: Response,
  what: string,
  fromCli: boolean | undefined,
  unavailable: string
): Promise<Error | undefined> => {
  if (response.ok) return undefined;

  if (response.status === 401 || response.status === 403) {
    return serviceError(
      'AUTH_REJECTED',
      fromCli ? cliAuthRejectedMessage(what) : `${what}: your session token was rejected or has expired. Log in again to continue.`
    );
  }

  if (response.status === 409) {
    // Somebody is actively reviewing. No flag overrides this, by design: `overwrite` covers a
    // pending review with no lock, and a lock that a stateless call could clear would not be a lock.
    const body = await response.json().catch(() => undefined);
    const lock = lockFrom(body);
    const who = lock ? `${lock.displayName} (${lock.email})` : 'another user';
    const until = lock ? `, until ${lock.expiresAt}` : '';
    return lockedError(
      `${what} was refused: this report is locked for review by ${who}${until}. Submitting would replace what they have open. Ask them to release it, or ask an administrator to clear it.`,
      lock
    );
  }

  if (response.status === 503) return serviceError('SERVICE_ERROR', `${what} was refused: ${unavailable}`);

  // Include the service's own message. A bare status is not enough to act on: a 404 from the
  // gateway (no such route) and a 404 from the handler (unknown route) look identical otherwise,
  // and they need completely different fixes.
  const detail = await response.text().catch(() => '');
  const trimmed = detail.trim().slice(0, 300);
  return serviceError('SERVICE_ERROR', `${what} failed: ${response.status} ${response.statusText}${trimmed ? ` – ${trimmed}` : ''}`);
};

/** Ask for somewhere to upload the run's folder, for these coordinates. */
const requestRunFolderSlot = async (
  url: string,
  token: string,
  packed: PackedRunFolder,
  fromCli: boolean | undefined
): Promise<UploadSlot> => {
  const what = "Asking where to upload the run's folder";
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bytes: packed.bytes, sha256: packed.sha256 })
  });
  const refusal = await refusalOf(
    response,
    what,
    fromCli,
    'the service is not taking uploads right now, so nothing was sent. Retry shortly.'
  );
  if (refusal) throw refusal;
  const slot = uploadSlotOf(await response.json().catch(() => undefined));
  if (slot === undefined) throw serviceError('SERVICE_ERROR', `${what}: the service answered ${response.status} without an upload slot.`);
  return slot;
};

/**
 * Submit the report with its run's folder, or report what submitting would do.
 *
 * A fresh run is a COMPLETE report, so this is a full replace of whatever is on record. That is the
 * destructive shape the service's lock gate guards, which is why `overwrite` exists and why it
 * cannot reach past a lock.
 */
export const submitVariationsReportViaService = async (input: SubmitVariationsReportInput): Promise<SubmitVariationsReportResult> => {
  const what = 'Submitting the variations report';

  if (!input.report && !input.reportPath) {
    throw serviceError('SERVICE_ERROR', `${what} needs either a report body or a path to one.`);
  }

  const report = input.report ?? (JSON.parse(await readFile(input.reportPath as string, 'utf8')) as Record<string, unknown>);

  if (!isRecord(report)) throw serviceError('SERVICE_ERROR', `${what} failed: the report is not an object.`);

  const coordinates = coordinatesOf(report);
  // THE REPORT'S SIZE COMES FROM ITS BUCKETS. A run writes `resources`, `fields`, `lookups`,
  // `expansions` and `complexTypes`; the flat `changes` array is the shape the SERVICE stores,
  // built on its side. None of the reports on disk carry one, so reading `changes` reported every
  // real submission as "0 change(s)" -- a figure that looks like a clean no-op on the single line
  // an operator reads to confirm what they just pushed.
  //
  // `changes` is still honored when present, because a report fetched back from the service has one
  // and no buckets.
  const changeCount = Array.isArray(report.changes) ? report.changes.length : countBucketedEntries(report as LevelBuckets);

  const folder = input.runFolder ?? (input.reportPath ? dirname(resolve(input.reportPath)) : undefined);
  if (folder === undefined) {
    throw serviceError('SERVICE_ERROR', `${what} needs the run's folder, which goes with every submission. Name it with runFolder.`);
  }

  const workDir = await mkdtemp(join(tmpdir(), 'reso-run-folder-'));
  try {
    const packing = await packRunFolder(resolve(folder), join(workDir, 'current.zip'));
    if ('refused' in packing) throw serviceError('SERVICE_ERROR', `${what} was refused: ${packing.refused} Nothing was sent.`);
    const { packed } = packing;
    const base = { ...coordinates, changeCount, runFolder: summaryOf(packed) };

    if (input.dryRun) {
      // Nothing is sent. Deliberately not a HEAD or a probe either: a dry run that touched the service
      // would be a different operation from the one it claims to preview. The folder IS packed, locally,
      // so the preview says what would go and a folder that would be refused is refused here too.
      return { ...base, dryRun: true };
    }

    const servicesUrl = resolveServicesUrl();
    const token = await resolveToken(input, what);
    const url = reportUrl(servicesUrl, coordinates);

    // The folder first. The push is not sent unless it landed, so no review starts without its run.
    const slot = await requestRunFolderSlot(uploadsUrl(servicesUrl, coordinates), token, packed, input.fromCli);
    await uploadToSlot(slot, packed.path);

    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      // `replaceReviewRows` declares the full replace explicitly. Its ABSENCE means a delta, so an
      // omission is the safe reading rather than the destructive one -- and a fresh run is never a
      // delta, so saying so is correct and not merely cautious.
      //
      // No `variationsReportId` is sent: the service issues it. See the file header.
      body: JSON.stringify({
        ...report,
        replaceReviewRows: true,
        runFolder: { uploadId: slot.uploadId, bytes: packed.bytes, sha256: packed.sha256 }
      })
    });

    const refusal = await refusalOf(
      response,
      what,
      input.fromCli,
      'the service could not verify whether this report is being reviewed, so it wrote nothing. This is not a problem with your report – retry shortly.'
    );
    if (refusal) throw refusal;

    const body: unknown = await response.json().catch(() => undefined);
    const variationsReportId = isRecord(body) && typeof body.variationsReportId === 'string' ? body.variationsReportId : undefined;

    return { ...(variationsReportId ? { variationsReportId } : {}), ...base, dryRun: false };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};
