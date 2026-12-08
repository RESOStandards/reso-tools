/**
 * Variations Service client.
 *
 * POSTs a metadata report to the cert-backend `/compute` endpoint and returns
 * the variations report. This replaces the local `findVariations` matcher: the
 * canonical + in-review blend and the machine matching now run in RESO's
 * Variations Service. Both clients call this one function —
 *  - Desktop / web UI (members): pass the logged-in session bearer obtained
 *    from the cert endpoint at login;
 *  - CLI (non-members, the free path): omit the bearer and a provider token is
 *    minted from `.env` credentials, exactly as `findVariations` did.
 *
 * A host that runs the SDK inside RESO's own backend sets `RESO_VARIATIONS_HANDLER`
 * to a module that computes variations in place of the HTTP call (see
 * `VARIATIONS_HANDLER_ENV`). The CLI and the desktop never set it.
 *
 * It throws rather than silently degrading. Auth failures carry a `code` so
 * callers can react — the UI catches an auth code to prompt re-login; the CLI
 * surfaces the `.env` setup instructions. The `fromCli` flag (threaded from the
 * Commander CLI helper, as the legacy did) tailors the not-configured message.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  cliAuthRejectedMessage,
  cliAuthRequiredMessage,
  isServiceAuthError,
  mintProviderToken,
  resolveServicesUrl,
  serviceError
} from '../sdk/common.js';
import type { ServiceErrorCode } from '../sdk/common.js';
import { MAX_COMPUTE_PAYLOAD_BYTES, PAYLOAD_TOO_LARGE_MESSAGE } from './constants.js';
import type { VariationSuggestionItem } from './csv.js';

export interface ComputeVariationsViaServiceInput {
  readonly metadataReportJson: unknown;
  readonly version: string;
  readonly fuzziness?: number;
  /** Logged-in session bearer (Desktop / UI). Omit to mint from `.env` (CLI). */
  readonly bearerToken?: string;
  /** True when invoked from the CLI — points the not-configured error at the
   *  `.env` credentials rather than passing a token programmatically. */
  readonly fromCli?: boolean;
  /**
   * The report was inferred from RESO Common Format data. The service then accepts a lookup value written in the
   * Legacy OData form of a standard value (`ComingSoon` for `Coming Soon`) until DD 3.0, and lists it under
   * `deprecations` instead of as a variation. Only `rcf` sets it.
   */
  readonly isRCF?: boolean;
}

/** A value that is standard today, in a form a later Data Dictionary drops. Never a variation. */
export interface VariationDeprecation {
  readonly level: 'lookup';
  readonly reason: string;
  readonly resourceName: string;
  readonly fieldName: string;
  /** The value as served. */
  readonly lookupValue: string;
  /** The same standard value in the form that stays. */
  readonly standardLookupValue: string;
  readonly deprecatedInVersion: string;
}

/** The one kind of warning a variations report carries today. */
export const RELATED_ELEMENT_NOT_DECLARED = 'RELATED_ELEMENT_NOT_DECLARED';

/**
 * Something worth knowing about a report that is never a variation and never changes the result.
 *
 * Today there is one kind. Some suggested mappings name a related element as well as the suggested one
 * (PropertySubType = Farm with PropertyType = Land). A provider meets the suggestion by declaring the
 * suggested element; when the related element is not declared too, this says so. Related elements are not
 * part of the certification testing rules.
 *
 * Not the `enforcement: 'warning'` of a variation, which marks an entry INSIDE `variations` whose every
 * suggestion targets a later major version.
 */
export interface VariationWarning {
  readonly code: typeof RELATED_ELEMENT_NOT_DECLARED;
  /** The level of the provider's element whose suggestion was met. */
  readonly level: 'resource' | 'field' | 'lookup';
  readonly resourceName: string;
  readonly fieldName?: string;
  readonly lookupValue?: string;
  readonly legacyODataValue?: string;
  /** The suggestion the provider met. */
  readonly suggestedResourceName?: string;
  readonly suggestedFieldName?: string;
  readonly suggestedLookupValue?: string;
  readonly suggestedLegacyODataValue?: string;
  /** The related element that is not declared: the value when one is named, else the field, else the resource. */
  readonly suggestedRelatedResourceName: string;
  readonly suggestedRelatedFieldName?: string;
  readonly suggestedRelatedLookupValue?: string;
  /** The warning in a sentence, naming the related resource, field and value. */
  readonly message: string;
}

export interface VariationsServiceReport {
  readonly description: string;
  readonly version: string;
  readonly fuzziness: number;
  readonly variations: Record<string, unknown>;
  /** Present when the request set `isRCF` and the service understands it. */
  readonly deprecations?: ReadonlyArray<VariationDeprecation>;
  /** Present when the service found something to warn about. Never part of `variations`, never a failure. */
  readonly warnings?: ReadonlyArray<VariationWarning>;
}

/** @deprecated Alias of `ServiceErrorCode` in `../sdk/common` — kept for back-compat. */
export type VariationsServiceErrorCode = ServiceErrorCode;

/** True for the two auth failures — the UI uses this to decide to prompt login. Alias of `isServiceAuthError`. */
export const isVariationsAuthError = isServiceAuthError;

/**
 * The variable naming a module that computes variations in place of the HTTP service.
 *
 * A host that runs the SDK inside RESO's own backend sets it; the CLI and the desktop never do, and without it
 * nothing changes. It is an explicit setting: nothing here infers where the SDK is running. The module exports
 * `computeVariations(request)`, takes what the `/compute` route takes and answers what that route answers. No
 * token is passed to it: the host's module authenticates however its own environment allows.
 */
export const VARIATIONS_HANDLER_ENV = 'RESO_VARIATIONS_HANDLER';

/** What the `/compute` route takes, and what a handler module is handed. */
export interface ComputeVariationsRequest {
  readonly metadataReportJson: unknown;
  readonly version: string;
  readonly fuzziness?: number;
  readonly isRCF?: boolean;
}

type VariationsHandler = (request: ComputeVariationsRequest) => unknown;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isHandler = (value: unknown): value is VariationsHandler => typeof value === 'function';

/** An answer in the shape the `/compute` route answers: at least a report with its variations. */
const isReport = (value: unknown): value is VariationsServiceReport => isRecord(value) && isRecord(value.variations);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The module a host configured, or undefined. A blank value is no value. */
const configuredHandler = (): string | undefined => {
  const value = process.env[VARIATIONS_HANDLER_ENV]?.trim();
  return value ? value : undefined;
};

/** Compute through the host's module. Every failure names the variable, so a misconfigured host says where to look. */
const computeViaHandler = async (modulePath: string, request: ComputeVariationsRequest): Promise<VariationsServiceReport> => {
  const loaded: unknown = await import(pathToFileURL(resolve(modulePath)).href).catch((error: unknown): never => {
    throw serviceError('SERVICE_ERROR', `${VARIATIONS_HANDLER_ENV} names a module that could not be loaded: ${messageOf(error)}`);
  });
  const handler = isRecord(loaded) ? loaded.computeVariations : undefined;
  if (!isHandler(handler)) {
    throw serviceError('SERVICE_ERROR', `${VARIATIONS_HANDLER_ENV} names a module that exports no computeVariations function`);
  }
  const answer: unknown = await Promise.resolve()
    .then(() => handler(request))
    .catch((error: unknown): never => {
      throw serviceError('SERVICE_ERROR', `Variations check failed in the module ${VARIATIONS_HANDLER_ENV} names: ${messageOf(error)}`);
    });
  if (!isReport(answer)) {
    throw serviceError('SERVICE_ERROR', `The module ${VARIATIONS_HANDLER_ENV} names answered without a variations report`);
  }
  return answer;
};

export const computeVariationsViaService = async (input: ComputeVariationsViaServiceInput): Promise<VariationsServiceReport> => {
  const body: ComputeVariationsRequest = {
    metadataReportJson: input.metadataReportJson,
    version: input.version,
    ...(input.fuzziness !== undefined ? { fuzziness: input.fuzziness } : {}),
    ...(input.isRCF === true ? { isRCF: true } : {})
  };

  // A host's module, when one is configured, replaces the HTTP call and everything it needs: no
  // services address and no token. A bearer passed in is not handed to the module.
  const handlerPath = configuredHandler();
  if (handlerPath !== undefined) {
    return computeViaHandler(handlerPath, body);
  }

  const servicesUrl = resolveServicesUrl();

  const token = input.bearerToken ?? (await mintProviderToken());
  if (!token) {
    throw serviceError(
      'AUTH_REQUIRED',
      input.fromCli
        ? cliAuthRequiredMessage('Variations check')
        : 'Variations check requires authentication. Pass a provider token (bearerToken) – e.g. the session token from logging in.'
    );
  }

  // text/plain + gzip+base64 mirrors the legacy /search call: large metadata
  // reports compress well, and the handler compresses its response in kind.
  const compressedBody = gzipSync(JSON.stringify(body)).toString('base64');

  // Rough pre-check: reject an obviously-oversized compressed body before the
  // upload. `>=` because the 6 MB cap is on the whole event (body + envelope), so
  // an exactly-6 MB body already can't fit. The gateway 413 below is the precise
  // backstop for the envelope edge; both hand back the same message. Large-provider
  // reports (~45 MB raw → ~3.2 MB compressed) clear this easily.
  if (compressedBody.length >= MAX_COMPUTE_PAYLOAD_BYTES) {
    const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);
    throw serviceError(
      'SERVICE_ERROR',
      `Compressed request is ${mb(compressedBody.length)} MB (limit ~${mb(MAX_COMPUTE_PAYLOAD_BYTES)} MB). ${PAYLOAD_TOO_LARGE_MESSAGE}`
    );
  }

  const response = await fetch(`${servicesUrl}/v2/certification/variations/compute`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: compressedBody
  });

  if (response.status === 401 || response.status === 403) {
    throw serviceError(
      'AUTH_REJECTED',
      input.fromCli
        ? cliAuthRejectedMessage('Variations check')
        : 'Variations check: your session token was rejected or has expired. Log in again to continue.'
    );
  }
  if (response.status === 413) {
    // Gateway rejected the payload (event exceeded Lambda's 6 MB ceiling despite the
    // client pre-check). Hand back the same graceful message as the local guard.
    throw serviceError('SERVICE_ERROR', PAYLOAD_TOO_LARGE_MESSAGE);
  }
  if (!response.ok) {
    throw serviceError('SERVICE_ERROR', `Variations Service /compute failed: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  return JSON.parse(gunzipSync(Buffer.from(text, 'base64')).toString('utf-8')) as VariationsServiceReport;
};

/** Suggestions per POST. The store serializes admin writes on its ETag, so
 *  chunks go sequentially; this bounds each request body. Mirrors the v2
 *  re-importer (cert-backend utils/variations-import.mjs). */
const DEFAULT_CHUNK_SIZE = 1000;

export interface UpdateVariationsViaServiceInput {
  readonly items: ReadonlyArray<VariationSuggestionItem>;
  /** Logged-in session bearer (Desktop / UI). Omit to mint from `.env` (CLI). */
  readonly bearerToken?: string;
  /** Optional elevated-privilege credential for the admin write path. Leave
   *  unset unless you have been issued one. */
  readonly adminSecret?: string;
  /** Flag the whole submission as admin-review. Mutually exclusive with `fastTrack`. */
  readonly adminReview?: boolean;
  /** Flag the whole submission as fast-track. Mutually exclusive with `adminReview`. */
  readonly fastTrack?: boolean;
  /** Allow overwriting existing canonical entries. */
  readonly overwrite?: boolean;
  /** Suggestions per POST (default 1000). */
  readonly chunkSize?: number;
  /** True when invoked from the CLI — tailors the not-configured error. */
  readonly fromCli?: boolean;
}

export interface UpdateVariationsResult {
  readonly submitted: number;
  readonly chunks: number;
  /** Numeric stats returned by the service (e.g. `updatedFields`), summed across chunks. */
  readonly stats: Readonly<Record<string, number>>;
  /** Items the service refused on permission, rejected on validation, or corrected,
   *  summed across chunks. Surfaced so a run that submits N but lands fewer is visible
   *  rather than reading as clean. Mirrors the reference caller's rollup. */
  readonly permissionDenied: number;
  /** Denial reason to the number of items refused under it, so a caller can say WHY
   *  a submission did not land rather than only how many did not. */
  readonly permissionDeniedReasons: Readonly<Record<string, number>>;
  /** Items left unchanged because they already exist and the caller did not pass
   *  `overwrite`. Not a permission failure: the caller held the authority and did
   *  not ask to replace what was there, so it is reported on its own. */
  readonly overwriteRequired: number;
  readonly validationFailed: number;
  readonly corrections: number;
}

const chunk = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

/** True for a permission-denied group carrying an `items` array. */
const hasItemsArray = (value: unknown): value is { readonly items: ReadonlyArray<unknown> } =>
  typeof value === 'object' && value !== null && Array.isArray((value as { items?: unknown }).items);

/**
 * Submit human-reviewed variation suggestions to the v2 admin endpoint
 * (`POST /v2/certification/variations`). This is the admin-write counterpart to
 * `computeVariationsViaService`: it replaces the legacy `updateVariations`,
 * repointed to v2 with OAuth2 bearer auth.
 *
 * The submission's review flags are batch-level: `adminReview` XOR `fastTrack`
 * (mutually exclusive, as the service requires) and `overwrite` apply to every
 * item. Chunks POST sequentially. Throws with a coded error — auth failures
 * carry `AUTH_REQUIRED` / `AUTH_REJECTED` so the CLI and UI can react.
 */
export const updateVariationsViaService = async (input: UpdateVariationsViaServiceInput): Promise<UpdateVariationsResult> => {
  const servicesUrl = resolveServicesUrl();
  if (input.adminReview && input.fastTrack) {
    throw serviceError('SERVICE_ERROR', 'A submission cannot be both admin-review and fast-track; the two flags are mutually exclusive.');
  }
  if (input.items.length === 0) {
    throw serviceError('SERVICE_ERROR', 'No variation suggestions to submit.');
  }
  // A fast-track submission asserts Fast Track authority, so refuse to send one
  // without the credential that carries it. Checked before a token is minted, so
  // a refusal makes no request.
  if (input.fastTrack && !input.adminSecret) {
    throw serviceError(
      'AUTH_REQUIRED',
      input.fromCli
        ? 'A fast-track submission requires FT_ADMIN_SECRET to be set in your .env.'
        : 'A fast-track submission requires the Fast Track admin credential (adminSecret).'
    );
  }

  const token = input.bearerToken ?? (await mintProviderToken());
  if (!token) {
    throw serviceError(
      'AUTH_REQUIRED',
      input.fromCli
        ? cliAuthRequiredMessage('Updating variations')
        : 'Updating variations requires authentication. Pass a provider token (bearerToken).'
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
  if (input.adminSecret) headers['x-ft-admin-secret'] = input.adminSecret;
  if (input.overwrite) headers.Overwrite = 'true';
  if (input.fastTrack) headers.isFastTrack = 'true';
  else if (input.adminReview) headers.isAdminReview = 'true';

  const size = input.chunkSize && input.chunkSize > 0 ? input.chunkSize : DEFAULT_CHUNK_SIZE;
  const chunks = chunk(input.items, size);
  const url = `${servicesUrl}/v2/certification/variations`;

  const stats: Record<string, number> = {};
  const rejected = { permissionDenied: 0, overwriteRequired: 0, validationFailed: 0, corrections: 0 };
  const deniedReasons: Record<string, number> = {};

  // Sequential by design: concurrent admin writes race on the store's ETag.
  for (const [index, batch] of chunks.entries()) {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(batch) });
    // Name how much already landed so a mid-run failure is reconcilable.
    const committed = index > 0 ? ` – ${index} of ${chunks.length} chunk(s) already committed to the store` : '';

    if (response.status === 401 || response.status === 403) {
      throw serviceError(
        'AUTH_REJECTED',
        (input.fromCli
          ? 'Update variations: the provider token or admin secret was rejected. Re-check your .env credentials.'
          : 'Update variations: your session token was rejected or has expired. Log in again to continue.') + committed
      );
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw serviceError(
        'SERVICE_ERROR',
        `Update variations chunk ${index + 1}/${chunks.length} failed: ${response.status} ${response.statusText}${detail ? ` – ${detail.slice(0, 500)}` : ''}${committed}`
      );
    }

    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'number') stats[key] = (stats[key] ?? 0) + value;
    }
    if (Array.isArray(body.permissionDenied)) {
      for (const group of body.permissionDenied) {
        if (!hasItemsArray(group)) continue;
        rejected.permissionDenied += group.items.length;
        const raw = (group as { reason?: unknown }).reason;
        const reason = typeof raw === 'string' && raw.trim() !== '' ? raw : 'unspecified';
        deniedReasons[reason] = (deniedReasons[reason] ?? 0) + group.items.length;
      }
    }
    if (Array.isArray(body.overwriteRequired)) {
      rejected.overwriteRequired += body.overwriteRequired.reduce<number>(
        (n, group) => n + (hasItemsArray(group) ? group.items.length : 0),
        0
      );
    }
    if (Array.isArray(body.validationFailed)) rejected.validationFailed += body.validationFailed.length;
    if (Array.isArray(body.corrections)) rejected.corrections += body.corrections.length;
  }

  return {
    submitted: input.items.length,
    chunks: chunks.length,
    stats,
    permissionDenied: rejected.permissionDenied,
    permissionDeniedReasons: deniedReasons,
    overwriteRequired: rejected.overwriteRequired,
    validationFailed: rejected.validationFailed,
    corrections: rejected.corrections
  };
};
