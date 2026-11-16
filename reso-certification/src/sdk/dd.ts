/**
 * Data Dictionary SDK pipeline.
 *
 * Replaces the Commander-based DD workflow with direct calls to
 * cert-utils inner functions (replicate, findVariations) using
 * our own metadata serializer and Lookup Resource fetcher.
 */

import { existsSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MetadataReport } from '@reso-standards/reso-metadata-utils';
import { runDdMetadataChecks } from '../metadata/dd-metadata-checks.js';
import type { DdReference } from '../metadata/dd-metadata-checks.js';
import { fetchAndMergeLookupResource } from '../metadata/lookup-resource.js';
import { createRecordKeySet } from '../state/record-key-set.js';
import { resolveAuthToken } from '../test-runner/auth.js';
import { fetchMetadataWithVersion, persistMetadataXml } from '../test-runner/metadata.js';
import { normalizeServiceRoot } from '../test-runner/service-root.js';
import { computeVariationsViaService } from '../variations/index.js';
import {
  CERTIFIABLE,
  RECORDS_TESTED,
  allOf,
  everyStepPassed,
  notCertifiable,
  testedAtLeastOneRecord,
  versionCertifies
} from './certification.js';
import { DD_DEFAULT_SAMPLE_LIMIT, DD_DEFAULT_SAMPLE_LIMIT_TEXT, isDDLimitBelowDefault } from './dd-sample-limit.js';
import { type DDVersion, whyDDVersionDoesNotCertify } from './dd-versions.js';
import { collectValidationErrors, formatValidationSummary, validateMetadata } from './metadata-validation.js';
import { createPipeline } from './pipeline.js';
import { generateMetadataReport, normalizeReportJson } from './report-field-types.js';
import {
  SOFTWARE_VERSION,
  createDetailedReportGenerator,
  createGenericReportGenerator,
  prepareOutputDir,
  withSoftwareVersion,
  writeReports
} from './reports.js';
import type { BaseTestContext, DDConfig, PipelineStep, StepOutput, StepResult, TestFunction, ValidForCertification } from './types.js';
import type { PipelineResult } from './types.js';

// ── Cert-utils imports (local copy for modification) ──

// @ts-expect-error — legacy CJS (reference metadata loader)
import certUtilsEtl from '../etl/index.cjs';
// @ts-expect-error — legacy CJS
import certUtilsCommon from '../legacy/common.js';
// @ts-expect-error — legacy CJS, no type declarations
import certUtils from '../legacy/index.js';
// @ts-expect-error — legacy CJS
import certUtilsReplicationUtils from '../legacy/lib/replication/utils.js';

const { replicate, replicateJobs } = certUtils;
const { createReplicationStateServiceInstance } = certUtilsCommon;
const { REPLICATION_STRATEGIES } = certUtilsReplicationUtils;
const { getReferenceMetadata } = certUtilsEtl as { getReferenceMetadata: (version: string) => DdReference };

// ── Constants ──

const DEFAULT_LIMIT = DD_DEFAULT_SAMPLE_LIMIT;
const DEFAULT_PAGE_SIZE_V17 = 100;
const DEFAULT_PAGE_SIZE_V20 = 1000;
const DEFAULT_YEARS_BACK = 3;

// ── Pipeline Context ──

interface DDContext extends BaseTestContext {
  readonly version: DDVersion;
  readonly metadataReportPath?: string;
  /** The merged metadata report, threaded so the DD metadata gate runs without re-reading the file. */
  readonly metadataReport?: MetadataReport;
  readonly ddMetadataValid?: boolean;
  readonly lookupResourceAvailable?: boolean;
  readonly lookupRecordCount?: number;
  readonly variationsFound?: boolean;
  readonly replicationResults?: unknown;
  readonly [key: string]: unknown;
}

// ── Pipeline Steps ──

/** OData service check — fetches the service document to confirm the server is reachable and speaks OData. */
const serviceCheck: PipelineStep<DDContext> = {
  name: 'Service check',
  run: async (ctx, onProgress) => {
    const url = ctx.serverUrl;
    // Identifying User-Agent + explicit Accept so servers behind WAFs
    // do not reject the request based on the unidentified default
    // User-Agent ('node') that undici emits.
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'RESO-Cert/0.11'
    };
    if (ctx.authToken) headers.Authorization = `Bearer ${ctx.authToken}`;
    const maxAttempts = 10;
    let lastStatus: number | undefined;
    let lastBody: string | undefined;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        const response = await fetch(url, { headers });
        if (response.ok) {
          return { context: ctx, summary: 'OData service is ready', requestDetails: [{ method: 'GET', url }] };
        }
        lastStatus = response.status;
        try {
          lastBody = (await response.text()).slice(0, 500);
        } catch {
          /* ignore body read errors */
        }
      } catch (err) {
        lastBody = err instanceof Error ? err.message : String(err);
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
      onProgress({ step: 'Service check', status: 'running', message: `Waiting for server (attempt ${i + 1})...` });
    }
    const errorDetail = lastStatus
      ? `HTTP ${lastStatus}${lastBody ? ` – ${lastBody}` : ''}`
      : `No response after ${maxAttempts} attempts${lastBody ? ` (last error: ${lastBody})` : ''}`;
    return {
      context: ctx,
      status: 'failed',
      errors: [`OData service did not respond: ${errorDetail}`],
      requestDetails: [{ method: 'GET', url, error: errorDetail }]
    };
  }
};

const resolveAuth = (config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Resolve authentication',
  run: async ctx => {
    const authToken = await resolveAuthToken(config.server.auth);
    const requestDetails = config.server.auth.mode === 'client_credentials' ? [{ method: 'POST', url: config.server.auth.tokenUrl }] : [];
    return { context: { ...ctx, authToken }, summary: 'Auth credentials present', requestDetails };
  }
});

/** Exported so the files it writes can be tested. */
export const generateMetadata = (_config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Generate metadata report',
  run: async (ctx, onProgress) => {
    // outputPath is prepped by runDDCompliance before the pipeline
    // starts (build + archive + mkdir via prepareOutputDir). No local
    // mkdir needed here.

    // Fetch and validate EDMX metadata (also detects OData version)
    onProgress({ step: 'sub:metadata', status: 'running', message: 'Fetching OData XML metadata...' });
    const { xml: edmxXml, odataVersion } = await fetchMetadataWithVersion(ctx.serverUrl, ctx.authToken!);
    if (odataVersion) {
      onProgress({ step: 'sub:metadata', status: 'running', message: `Detected OData version: ${odataVersion}` });
    }

    // XSD + semantic validation
    onProgress({ step: 'sub:metadata', status: 'running', message: 'Validating CSDL XML (XSD + semantic checks)...' });
    const validation = await validateMetadata(edmxXml);
    const validationErrors = collectValidationErrors(validation);

    onProgress({ step: 'sub:metadata', status: 'running', message: 'Generating metadata report...' });
    const baseReport = generateMetadataReport(edmxXml, ctx.version);
    onProgress({
      step: 'sub:metadata',
      status: 'running',
      message: `Found ${baseReport.resources.length} resources, ${baseReport.fields.length.toLocaleString()} fields, ${baseReport.lookups.length.toLocaleString()} lookups`
    });

    // Persist raw EDMX next to the report files (shared helper, same
    // semantics as every other compliance pipeline).
    const metadataXmlPath = await persistMetadataXml(ctx.outputPath, edmxXml);

    // Fetch Lookup Resource and merge if available
    const serviceRoot = normalizeServiceRoot(ctx.serverUrl);
    const lookupUrl = `${serviceRoot}/Lookup`;
    onProgress({ step: 'sub:metadata', status: 'running', message: 'Fetching Lookup Resource...' });
    const { report, lookupResourceAvailable, lookupRecordCount, rawRecords } = await fetchAndMergeLookupResource(
      baseReport,
      ctx.serverUrl,
      ctx.authToken!,
      count =>
        onProgress({ step: 'sub:metadata', status: 'running', message: `Fetching Lookup Resource... ${count.toLocaleString()} records` }),
      odataVersion
    );

    if (lookupResourceAvailable) {
      onProgress({
        step: 'sub:metadata',
        status: 'running',
        message: `Lookup Resource: ${lookupRecordCount.toLocaleString()} records found. Merging...`
      });
    } else {
      onProgress({ step: 'sub:metadata', status: 'running', message: 'Lookup Resource not available (HTTP 404)' });
    }

    // The canonical metadata report is ALWAYS metadata-report.json. `report` is the
    // merged result when a Lookup Resource is present, otherwise the base report
    // unchanged — so downstream always reads metadata-report.json and never has to
    // choose between a base file and a ".processed" file (this inverts the old scheme
    // where metadata-report.json was the base and metadata-report.processed.json the
    // merged variant). When a merge actually happens we also keep the pre-merge
    // snapshot as metadata-report.raw.json; with no Lookup Resource the two would be
    // byte-identical, so raw is written only when it differs.
    const metadataReportPath = join(ctx.outputPath, 'metadata-report.json');
    await writeFile(metadataReportPath, JSON.stringify(withSoftwareVersion(report), null, 2));

    if (lookupResourceAvailable && rawRecords) {
      // Write raw lookup resource data
      const { serializeLookupResourceDump } = await import('../metadata/lookup-resource.js');
      const lookupDump = serializeLookupResourceDump(rawRecords, ctx.version);
      await writeFile(join(ctx.outputPath, 'lookup-resource-lookup-metadata.json'), JSON.stringify(lookupDump, null, 2));

      // Pre-merge metadata report (provenance): the base before the Lookup Resource merge.
      await writeFile(join(ctx.outputPath, 'metadata-report.raw.json'), JSON.stringify(withSoftwareVersion(baseReport), null, 2));
    }

    const lookupMsg = lookupResourceAvailable
      ? ` + ${lookupRecordCount.toLocaleString()} Lookup Resource records merged`
      : ' (no Lookup Resource)';

    const artifacts = [
      { label: 'Metadata XML', path: metadataXmlPath },
      { label: 'Metadata report', path: metadataReportPath }
    ];

    return {
      context: { ...ctx, metadataReportPath, metadataReport: report, lookupResourceAvailable, lookupRecordCount, odataVersion },
      summary: `${report.resources.length} resources, ${report.fields.length.toLocaleString()} fields, ${report.lookups.length.toLocaleString()} lookups${lookupMsg}. ${formatValidationSummary(validation)}`,
      counts: { resources: report.resources.length, fields: report.fields.length, lookups: report.lookups.length },
      artifacts,
      requestDetails: [
        // Match what the wrapper actually fetches (useFormatParam: true).
        { method: 'GET', url: `${serviceRoot}/$metadata?$format=application/xml` },
        ...(lookupResourceAvailable ? [{ method: 'GET', url: lookupUrl }] : [])
      ],
      ...(validationErrors.length > 0 ? { errors: validationErrors } : {}),
      ...(!validation.xsdValid || !validation.semanticValid ? { status: 'failed' as const } : {})
    };
  }
});

/**
 * DD metadata gate — the fail-fast metadata-validation step. Runs AFTER the semantic/structural
 * OData validation (in generateMetadata) and BEFORE variations: metadata issues (wrong data types,
 * disallowed synonyms, closed-enum violations, Lookup Resource integrity) short-circuit the mapping
 * (variations) check, mirroring the Web API Commander. `error` findings fail the step (the pipeline
 * is fail-fast, so variations never runs); `warning` findings (the DD's SHOULD suggested-max
 * attributes) are surfaced as non-blocking messages.
 */
const validateDdMetadata = (_config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Validate DD metadata',
  run: async (ctx, onProgress) => {
    const report = ctx.metadataReport;
    if (!report) {
      return { context: ctx, status: 'skipped', summary: 'No metadata report available for DD metadata validation' };
    }

    // Skip gracefully if this version ships no reference metadata.
    const reference = (() => {
      try {
        return getReferenceMetadata(ctx.version);
      } catch {
        return undefined;
      }
    })();
    if (!reference) {
      return { context: ctx, status: 'skipped', summary: `No DD reference metadata for version ${ctx.version}` };
    }

    const findings = runDdMetadataChecks(report, reference);
    const errors = findings.filter(f => f.severity === 'error');
    const warnings = findings.filter(f => f.severity === 'warning');

    // Write the per-field findings alongside the other artifacts so a provider receives the same
    // per-field detail the Commander returned (MUST errors + SHOULD warnings) — rather than flooding
    // progress with hundreds of individual warning messages.
    const findingsPath = ctx.outputPath ? join(ctx.outputPath, 'metadata-validation-report.json') : undefined;
    if (findingsPath && findings.length > 0) {
      await writeFile(
        findingsPath,
        JSON.stringify(
          {
            version: ctx.version,
            generatedOn: new Date().toISOString(),
            errorCount: errors.length,
            warningCount: warnings.length,
            findings
          },
          null,
          2
        )
      );
    }
    const artifacts = findingsPath && findings.length > 0 ? [{ label: 'Metadata validation report', path: findingsPath }] : undefined;

    if (warnings.length > 0) {
      onProgress({
        step: 'sub:dd-metadata',
        status: 'running',
        message: `${warnings.length} Suggested Max (SHOULD) deviation${warnings.length === 1 ? '' : 's'} – see metadata-validation-report.json`
      });
    }
    const warningSuffix = warnings.length ? ` (${warnings.length} warning${warnings.length === 1 ? '' : 's'})` : '';

    if (errors.length > 0) {
      return {
        context: { ...ctx, ddMetadataValid: false },
        status: 'failed',
        errors: errors.map(e => e.message),
        summary: `Metadata validation failed: ${errors.length} issue${errors.length === 1 ? '' : 's'}${warningSuffix}`,
        ...(artifacts ? { artifacts } : {})
      };
    }

    return {
      context: { ...ctx, ddMetadataValid: true },
      summary: `Metadata validation passed${warningSuffix}`,
      ...(artifacts ? { artifacts } : {})
    };
  }
});

/**
 * Exported so the skip path can be tested without a Variations Service. The two behaviors worth
 * pinning are opposites: an explicit --skip-variations must skip, and an absent RESO_SERVICES_URL
 * must still throw.
 */
export const runVariations = (config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Check variations',
  run: async (ctx, _onProgress) => {
    // An operator asked for this step not to run. It is reported as `skipped` and the step stays in
    // the pipeline, rather than being omitted the way DD 1.7 omits it, because an omitted step
    // produces no StepResult and so is absent from report-detailed.json entirely. A reader could not
    // then tell that variations went unchecked. Present-and-skipped is what makes the run visibly
    // ineligible under the DD certification rule, which requires every step to have passed.
    //
    // Never inferred from a missing RESO_SERVICES_URL. That absence still throws, exactly as before:
    // treating it as a skip would mean a misconfigured machine quietly stopped checking variations
    // and reported a run that looked complete.
    if (config.runVariations === false) {
      return {
        context: ctx,
        status: 'skipped',
        summary:
          'Variations not checked, requested with --skip-variations. A run that did not check variations is not eligible for certification.'
      };
    }

    if (Number.parseFloat(ctx.version) < 2.0) {
      return { context: ctx, status: 'skipped', summary: 'Variations are only checked for DD 2.0 and higher' };
    }

    // Read the merged metadata report (threaded by the gate, else from
    // disk) and POST it to the backend /compute service, which runs the
    // canonical + in-review blend and the matcher server-side. Forward the
    // caller's session bearer (UI/Desktop); the CLI path mints from .env.
    const metadataReportJson =
      ctx.metadataReport ??
      (ctx.metadataReportPath ? normalizeReportJson(JSON.parse(await readFile(ctx.metadataReportPath, 'utf8'))) : undefined);
    const {
      variations,
      fuzziness,
      warnings: reportWarnings
    } = await computeVariationsViaService({
      metadataReportJson,
      version: ctx.version,
      ...(config.servicesAuthToken ? { bearerToken: config.servicesAuthToken } : {}),
      ...(config.fromCli ? { fromCli: true } : {})
    });

    // Warnings are never variations: they are counted apart from `total`, so the step passes or fails
    // exactly as it would without them. They are said in the summary and kept in the file, nothing more.
    const warnings = Array.isArray(reportWarnings) ? reportWarnings : [];
    const warningNote =
      warnings.length > 0 ? `${warnings.length} warning${warnings.length === 1 ? '' : 's'} (do not change the result)` : undefined;

    const v = variations as Record<string, unknown[]>;
    const counts = {
      resources: v.resources?.length ?? 0,
      fields: v.fields?.length ?? 0,
      lookups: v.lookups?.length ?? 0,
      expansions: v.expansions?.length ?? 0,
      complexTypes: v.complexTypes?.length ?? 0
    };
    const total = counts.resources + counts.fields + counts.lookups + counts.expansions + counts.complexTypes;
    const hasVariations = total > 0;

    const parts = [
      counts.resources > 0 && `${counts.resources} resource${counts.resources !== 1 ? 's' : ''}`,
      counts.fields > 0 && `${counts.fields} field${counts.fields !== 1 ? 's' : ''}`,
      counts.lookups > 0 && `${counts.lookups} lookup${counts.lookups !== 1 ? 's' : ''}`,
      counts.expansions > 0 && `${counts.expansions} expansion${counts.expansions !== 1 ? 's' : ''}`
    ].filter(Boolean);
    const summaryDetail = parts.length > 0 ? `: ${parts.join(', ')}` : '';

    // Write variations report alongside other artifacts. Wrap the
    // raw buckets with provenance metadata so the file is durable
    // even if the surrounding SQLite job record is lost — admins can
    // still tell which provider/recipient/version produced these
    // variations by reading the file directly. The blender accepts
    // either shape (top-level buckets or a `{ variations: {...} }`
    // wrapper), so both old and new files load cleanly.
    if (hasVariations && ctx.outputPath) {
      const variationsPath = join(ctx.outputPath, 'variations-report.json');
      const reportBody = {
        version: ctx.version,
        providerUoi: config.providerUoi,
        providerUsi: config.providerUsi,
        recipientUoi: config.recipientUoi,
        generatedOn: new Date().toISOString(),
        // findVariations returns fuzziness alongside the buckets; surface
        // it on the file so the UI can display "Match Sensitivity: N%".
        // Without this, the blender's `fuzziness ?? 0` fallback shows 0%.
        fuzziness: fuzziness as number | undefined,
        ...(variations as Record<string, unknown>),
        // Additive, beside the buckets and never among them, and only present when there is one.
        ...(warnings.length > 0 ? { warnings } : {})
      };
      await writeFile(variationsPath, JSON.stringify(reportBody, null, 2));
    }

    if (hasVariations) {
      return {
        context: { ...ctx, variationsFound: true, variationsReport: variations },
        status: 'failed',
        errors: [`Found ${total} variation${total !== 1 ? 's' : ''} during testing${summaryDetail}`],
        ...(warningNote ? { summary: warningNote } : {}),
        counts: { total, ...counts }
      };
    }

    return {
      context: { ...ctx, variationsFound: false },
      summary: warningNote ? `No variations found; ${warningNote}` : 'No variations found'
    };
  }
});

/** Build common replication settings from pipeline context. */
const buildReplicationSettings = (ctx: DDContext, config: DDConfig) => ({
  bearerToken: ctx.authToken,
  serviceRootUri: normalizeServiceRoot(ctx.serverUrl),
  shouldGenerateReports: true,
  version: ctx.version,
  // Strict by default. A certification run that does not enforce what it validates reports a pass
  // next to the errors that should have stopped it, so the safe value is the default and relaxing
  // it is the explicit act (--no-strict), not the other way round.
  strictMode: config.strictMode ?? true,
  pathToMetadataReportJson: ctx.metadataReportPath,
  REPLICATION_STATE_SERVICE: ctx.replicationStateService,
  softwareVersion: SOFTWARE_VERSION,
  fromCli: true,
  limit: config.limit ?? DEFAULT_LIMIT,
  // Deliberately NOT tied to strictMode. Validating and enforcing are different decisions: relaxing
  // strict means "keep going and show me everything to fix", which is only possible if validation
  // still runs. Tying them made an explicit `strictMode: false` switch validation off entirely, so
  // the one mode that exists to produce a full error list produced none.
  jsonSchemaValidation: true,
  batchExpand: config.batchExpand ?? false,
  outputPath: ctx.outputPath,
  throwOnError: true,
  secondsDelayBetweenRequests: config.requestDelay ?? 1,
  rateLimitedWaitTimeMinutes: config.rateLimitWait ?? 15,
  // Optional OriginatingSystem filter — passed straight to legacy
  // cert-utils' prepareFilterExpression, which appends
  // `OriginatingSystemName eq '<v>'` (preferred) or
  // `OriginatingSystemID eq '<v>'` (fallback) to every replication query.
  originatingSystemName: config.originatingSystemName,
  originatingSystemId: config.originatingSystemId
});

// ── Replication test functions ──
// These are individual async functions that can be composed into a step.
// Run sequentially by default, or in parallel when concurrency > 1.

/** Initialize replication state service and copy schema validation settings. */
const initReplicationState =
  (config: DDConfig): TestFunction<DDContext> =>
  async ctx => {
    if (!ctx.replicationStateService) {
      const settingsFile = 'schema-validation-settings.json';
      if (!existsSync(settingsFile)) {
        const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
        const sourcePaths = [join(packageRoot, settingsFile), join(packageRoot, 'src', 'legacy', settingsFile)];
        const sourcePath = sourcePaths.find(p => existsSync(p));
        if (sourcePath) {
          await copyFile(sourcePath, settingsFile);
        }
      }
      // The run owns its record set and its memory ceiling; the replication state is handed it and never builds one.
      const recordKeySet = createRecordKeySet(config.recordDeduplicationMaxBytes);
      return { context: { ...ctx, replicationStateService: createReplicationStateServiceInstance({ recordKeySet }) } };
    }
    return { context: ctx };
  };

/**
 * Format replication progress as structured JSON for the UI bar chart.
 * The UI detects JSON detail strings and renders them as a real-time chart.
 * Falls back to a plain text summary for non-UI consumers.
 */
const formatReplicationProgress = (info: Record<string, unknown>, currentStrategy: string): string => {
  const resourceStats = info.resourceStats as ReadonlyArray<Record<string, unknown>> | undefined;
  const totalFetched = Number(info.totalRecordsFetched ?? 0);
  const throughput = info.throughput != null ? Number(info.throughput) : null;
  const meanMs = info.meanResponseMs != null ? Number(info.meanResponseMs) : null;
  const totalBytes = info.totalBytes != null ? Number(info.totalBytes) : null;
  const anomalies = Number(info.anomalyCount ?? 0);

  const resources = (resourceStats ?? []).map(r => ({
    name: String(r.resourceName ?? ''),
    records: Number(r.recordCount ?? 0),
    bytes: Number(r.bytes ?? 0),
    // Per-resource anomaly metadata for the chart tooltip (#206).
    // Absent on rows where no timed responses have arrived yet.
    meanMs: r.meanMs != null ? Number(r.meanMs) : null,
    anomalyCount: r.anomalyCount != null ? Number(r.anomalyCount) : 0,
    maxAnomalyMs: r.maxAnomalyMs != null ? Number(r.maxAnomalyMs) : null,
    maxAnomalyDelta: r.maxAnomalyDelta != null ? Number(r.maxAnomalyDelta) : null
  }));

  return JSON.stringify({
    _type: 'replication-progress',
    currentStrategy,
    resources,
    totalRecords: totalFetched,
    totalBytes,
    throughput,
    meanResponseMs: meanMs,
    anomalyCount: anomalies
  });
};

/** Build the onProgress adapter for a replication run. */
const replicationProgressAdapter = (onProgress: import('./types.js').ProgressCallback, currentStrategy: string) => ({
  callback: (info: Record<string, unknown>) => {
    onProgress({ step: 'sub:replicate', status: 'running', message: formatReplicationProgress(info, currentStrategy) });
  }
});

/** The file the replicator writes its schema validation findings to; named in the failure message so an
 *  operator is pointed at the detail rather than shown it. Not re-exported by the legacy module. */
const SCHEMA_VALIDATION_ERRORS_FILENAME = 'data-availability-schema-validation-errors.json';

/** The validation summary the legacy replicator attaches to the error it throws in strict mode. */
interface SchemaValidationFailure {
  readonly stats?: { readonly totalErrors?: number; readonly totalWarnings?: number };
}

/** Narrow an unknown error to the strict-mode schema failure, or undefined when it is anything else. */
const schemaValidationFailureOf = (err: unknown): SchemaValidationFailure | undefined => {
  if (typeof err !== 'object' || err === null) return undefined;
  const attached = (err as { schemaValidationResults?: unknown }).schemaValidationResults;
  return typeof attached === 'object' && attached !== null ? (attached as SchemaValidationFailure) : undefined;
};

const plural = (n: number, word: string): string => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

/** The replicator's log of responses, read from its state service. Anything else reads as no responses. */
const responsesOf = (service: unknown): ReadonlyArray<unknown> => {
  if (typeof service !== 'object' || service === null || !('getResponses' in service)) return [];
  if (typeof service.getResponses !== 'function') return [];
  const responses: unknown = service.getResponses();
  return Array.isArray(responses) ? responses : [];
};

/** One logged response's record count, or zero when it carries none. */
const recordCountOf = (response: unknown): number => {
  if (typeof response !== 'object' || response === null || !('recordCount' in response)) return 0;
  const count = response.recordCount;
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
};

/**
 * The records replication received, across every strategy, from the replicator's own log. A page with no records is
 * never logged, so this counts the records the run tested. The progress callback's total is not used: it is debounced,
 * and it is the last strategy's alone.
 */
const recordsReceived = (ctx: Readonly<DDContext>): number =>
  responsesOf(ctx.replicationStateService).reduce<number>((total, response) => total + recordCountOf(response), 0);

/** Why a Data Dictionary run that received no records failed, in the words the provider sees. */
export const NO_RECORDS_RECEIVED =
  'The server returned no records for any resource, so there was nothing to check against the Data Dictionary. A system can only be certified on records it serves.';

/**
 * Fail the replication step when it received no records (Josh, 2026-11-04: "no Cert should work with 0 records across
 * the board"). A Data Dictionary 2.1 cloud run made one request, received nothing, and passed every step. Exported so
 * the check can be tested without a server.
 */
export const checkRecordsReceived: TestFunction<DDContext> = async ctx => {
  const received = recordsReceived(ctx);
  return received > 0
    ? { context: ctx as DDContext, summary: `${plural(received, 'record')} received`, counts: { [RECORDS_TESTED]: received } }
    : {
        context: ctx as DDContext,
        status: 'failed',
        summary: NO_RECORDS_RECEIVED,
        errors: [NO_RECORDS_RECEIVED],
        counts: { [RECORDS_TESTED]: 0 }
      };
};

/**
 * Run a replication strategy, reporting a strict-mode schema failure as a failed step rather than
 * letting it escape as an exception.
 *
 * A provider's payloads failing validation is an expected outcome of a certification run, not a
 * fault in the tool. Thrown, it reached the terminal as a stack trace with the entire validation
 * result inspected beneath it, which reads as a crash — and now that strict is the default, that is
 * what every provider with schema errors would see. The step list already models this outcome: the
 * variations step returns `status: 'failed'` for a finding of the same kind.
 *
 * The counts are carried into the message and the detail is left in the report file, which the run
 * has already written and named on stdout. Repeating the whole object in the terminal told an
 * operator nothing the file does not hold.
 *
 * Only this one error is converted. Anything else still throws, because anything else IS a fault.
 */
const replicateReportingSchemaFailures = async (
  ctx: Readonly<DDContext>,
  settings: Parameters<typeof replicate>[0],
  summary: string
): Promise<StepOutput<DDContext>> => {
  try {
    await replicate(settings);
  } catch (err) {
    const failed = schemaFailureOutput(ctx, err, summary);
    if (!failed) throw err;
    return failed;
  }
  return { context: ctx as DDContext, summary };
};

/**
 * The failed step a strict-mode schema failure is reported as, or undefined when the error is anything else.
 *
 * `strategySummary` names the strategy that was running when the run stopped. `summariesBefore` are the summaries of
 * the strategies that finished before it: when the strategies were separate functions of the step, the pipeline
 * joined those in front of the failure's own summary, so a function that runs them all does the same.
 */
const schemaFailureOutput = (
  ctx: Readonly<DDContext>,
  err: unknown,
  strategySummary: string,
  summariesBefore: ReadonlyArray<string> = []
): StepOutput<DDContext> | undefined => {
  const failure = schemaValidationFailureOf(err);
  if (!failure) return undefined;
  const { totalErrors = 0, totalWarnings = 0 } = failure.stats ?? {};
  const counted = [plural(totalErrors, 'error'), ...(totalWarnings > 0 ? [plural(totalWarnings, 'warning')] : [])];
  const message = err instanceof Error ? err.message : 'Schema validation failed';
  return {
    context: ctx as DDContext,
    // The summary states the problem, not the strategy. It is what the step line and the
    // not-eligible reason both render, and naming the strategy there described how the run was
    // reading the server at the moment it stopped rather than why it stopped.
    status: 'failed',
    summary: [...summariesBefore, message].join('; '),
    errors: [`${message} – ${counted.join(' and ')} recorded in ${SCHEMA_VALIDATION_ERRORS_FILENAME}. Strategy: ${strategySummary}.`],
    // The records it received before stopping were tested, and a failed step reports them like a passing one.
    counts: { [RECORDS_TESTED]: recordsReceived(ctx) }
  };
};

const replicateTimestampDesc =
  (config: DDConfig): TestFunction<DDContext> =>
  async (ctx, onProgress) => {
    const pageSize = ctx.version === '1.7' ? DEFAULT_PAGE_SIZE_V17 : DEFAULT_PAGE_SIZE_V20;
    const progress = replicationProgressAdapter(onProgress, 'Timestamp Descending');
    return replicateReportingSchemaFailures(
      ctx,
      {
        ...buildReplicationSettings(ctx, config),
        // DD 1.7 predates the schema the validator is generated from, so it stays off there. For
        // every other version validation always runs; strictMode decides whether errors fail the run.
        jsonSchemaValidation: ctx.version !== '1.7',
        top: pageSize,
        strategy: REPLICATION_STRATEGIES.TIMESTAMP_DESC,
        onProgress: progress.callback
      },
      `Timestamp Descending with $top=${pageSize}`
    );
  };

const replicateNextLink =
  (config: DDConfig): TestFunction<DDContext> =>
  async (ctx, onProgress) => {
    const progress = replicationProgressAdapter(onProgress, 'NextLink');
    return replicateReportingSchemaFailures(
      ctx,
      {
        ...buildReplicationSettings(ctx, config),
        maxPageSize: DEFAULT_PAGE_SIZE_V20,
        strategy: REPLICATION_STRATEGIES.NEXT_LINK,
        onProgress: progress.callback
      },
      `NextLink with maxPageSize=${DEFAULT_PAGE_SIZE_V20}`
    );
  };

const replicateNextLinkFiltered =
  (config: DDConfig): TestFunction<DDContext> =>
  async (ctx, onProgress) => {
    const cutoffDate = new Date(new Date().getFullYear() - DEFAULT_YEARS_BACK, 0).toISOString();
    const progress = replicationProgressAdapter(onProgress, 'NextLink (modified-since filter)');
    return replicateReportingSchemaFailures(
      ctx,
      {
        ...buildReplicationSettings(ctx, config),
        maxPageSize: DEFAULT_PAGE_SIZE_V20,
        strategy: REPLICATION_STRATEGIES.NEXT_LINK,
        filter: `ModificationTimestamp ge ${cutoffDate}`,
        orderby: 'ModificationTimestamp asc',
        onProgress: progress.callback
      },
      `NextLink (modified-since filter, ${DEFAULT_YEARS_BACK}yr lookback)`
    );
  };

/** One strategy of the run: what the replication driver is given, and what the step says about it. */
interface DDReplicationJob {
  readonly strategy: string;
  readonly top?: number;
  readonly maxPageSize?: number;
  readonly filter?: string;
  readonly orderby?: string;
  /** The strategy named in the live progress while this job runs. The desktop shows it. */
  readonly label: string;
  /** This job's part of the step summary, and the strategy named when a strict run stops in it. */
  readonly summary: string;
}

/**
 * The strategies a Data Dictionary run replicates with, in the order they run: ModificationTimestamp descending, and
 * from Data Dictionary 2.0 on, NextLink in the server's natural order and NextLink from three years back going
 * forward. The labels and summaries are the ones the three separate strategy functions used.
 *
 * The lookback's cutoff is worked out here, when the step starts, not when its job does. It is a year boundary, so
 * the two differ only for a run in progress as the year changes.
 *
 * Two versions are read, as before: the page size follows the run's version (the context's), and which strategies
 * run follows the configured one. A Data Dictionary run sets both from the same value.
 */
const ddReplicationJobs = (version: DDVersion, configuredVersion: DDVersion): ReadonlyArray<DDReplicationJob> => {
  const pageSize = version === '1.7' ? DEFAULT_PAGE_SIZE_V17 : DEFAULT_PAGE_SIZE_V20;
  const cutoffDate = new Date(new Date().getFullYear() - DEFAULT_YEARS_BACK, 0).toISOString();
  return [
    {
      strategy: REPLICATION_STRATEGIES.TIMESTAMP_DESC,
      top: pageSize,
      label: 'Timestamp Descending',
      summary: `Timestamp Descending with $top=${pageSize}`
    },
    ...(configuredVersion !== '1.7'
      ? [
          {
            strategy: REPLICATION_STRATEGIES.NEXT_LINK,
            maxPageSize: DEFAULT_PAGE_SIZE_V20,
            label: 'NextLink',
            summary: `NextLink with maxPageSize=${DEFAULT_PAGE_SIZE_V20}`
          },
          {
            strategy: REPLICATION_STRATEGIES.NEXT_LINK,
            maxPageSize: DEFAULT_PAGE_SIZE_V20,
            filter: `ModificationTimestamp ge ${cutoffDate}`,
            orderby: 'ModificationTimestamp asc',
            label: 'NextLink (modified-since filter)',
            summary: `NextLink (modified-since filter, ${DEFAULT_YEARS_BACK}yr lookback)`
          }
        ]
      : [])
  ];
};

/** The position of the job a replication error came from, which the driver attaches to what it throws. */
const stoppedJobIndexOf = (err: unknown): number | undefined => {
  if (typeof err !== 'object' || err === null || !('replicationJob' in err)) return undefined;
  const job = err.replicationJob;
  if (typeof job !== 'object' || job === null || !('index' in job)) return undefined;
  return typeof job.index === 'number' ? job.index : undefined;
};

/**
 * Replicate with every strategy of the run, as jobs of one call to the replication driver.
 *
 * The driver runs the jobs one after another, each to its end, as the separate strategy functions did, so the
 * reports are the same. What the step says is kept the same here: the live progress names the running job by its
 * label, the summary is the strategies' summaries joined as the pipeline joined them, and a strict failure names the
 * strategy it stopped in, after the summaries of the ones that had finished.
 */
const replicateAllStrategies =
  (config: DDConfig): TestFunction<DDContext> =>
  async (ctx, onProgress) => {
    const jobs = ddReplicationJobs(ctx.version, config.version);
    const summaries = jobs.map(job => job.summary);
    try {
      await replicateJobs({
        ...buildReplicationSettings(ctx, config),
        // DD 1.7 predates the schema the validator is generated from, so it stays off there. For
        // every other version validation always runs; strictMode decides whether errors fail the run.
        jsonSchemaValidation: ctx.version !== '1.7',
        jobs,
        onProgress: (info: Record<string, unknown>) =>
          onProgress({
            step: 'sub:replicate',
            status: 'running',
            message: formatReplicationProgress(info, typeof info.jobLabel === 'string' ? info.jobLabel : '')
          })
      });
    } catch (err) {
      const stoppedAt = stoppedJobIndexOf(err);
      const failed =
        stoppedAt === undefined
          ? schemaFailureOutput(ctx, err, summaries.join('; '))
          : schemaFailureOutput(ctx, err, summaries[stoppedAt], summaries.slice(0, stoppedAt));
      if (!failed) throw err;
      return failed;
    }
    return { context: ctx as DDContext, summary: summaries.join('; ') };
  };

/**
 * Build the replication step. In sequence, the default, the strategies are jobs of one function. With
 * `parallelReplicate` they are still three calls run at once; that branch goes when the driver rotates its jobs.
 * Exported so a test can see it ends with the record check.
 */
export const replicateAndValidate = (config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Replicate and validate',
  // Init must run first (sequential), then replication strategies can run
  // in parallel if enabled. Default is sequential to avoid overloading servers.
  mode: 'sequential',
  functions: [
    initReplicationState(config),
    ...(config.parallelReplicate
      ? [
          async (ctx: Readonly<DDContext>, onProgress: import('./types.js').ProgressCallback) => {
            // Run all replication strategies in parallel
            const fns = [
              replicateTimestampDesc(config),
              ...(config.version !== '1.7' ? [replicateNextLink(config), replicateNextLinkFiltered(config)] : [])
            ];
            const results = await Promise.all(fns.map(fn => fn(ctx, onProgress)));
            const summaries = results.map(r => r.summary).filter(Boolean);
            return { context: ctx, summary: summaries.join('; ') };
          },
          checkRecordsReceived
        ]
      : [replicateAllStrategies(config), checkRecordsReceived])
  ]
});

/** Serialize DD pipeline results into a human-readable remarks string. */
export const serializeDDRemarks = (result: PipelineResult): string => {
  const metaStep = result.steps.find(s => s.name === 'Generate metadata report');
  const parts: string[] = [];
  if (metaStep?.counts) {
    parts.push(
      `${metaStep.counts.resources} resources, ${(metaStep.counts.fields ?? 0).toLocaleString()} fields, ${(metaStep.counts.lookups ?? 0).toLocaleString()} lookups`
    );
  }
  parts.push(`Data Dictionary compliance test ${result.status}`);
  return `${parts.join('. ')}.`;
};

/** Create DD report generators. */
const ddReportGenerators = (version: string) => [
  createGenericReportGenerator('Data Dictionary', version, serializeDDRemarks),
  createDetailedReportGenerator('Data Dictionary', version, serializeDDRemarks)
];

/**
 * The verdict for a report written from inside the pipeline.
 *
 * `Write reports` is an `alwaysRun` finalizer, and `createPipeline` does not compute its own status
 * until after the step loop, so this step cannot read it. It has to reach the same conclusion from
 * the steps recorded so far, and the precedence mirrors `pipeline.ts` exactly: a real failure
 * outranks an incomplete (deadline-truncated) run, which outranks passed. A skipped step is not a
 * defect — DD runs failFast, so a skip is either a step after a break or one that did not apply.
 *
 * Hardcoding `'passed'` here, as this did until 2026-10-04, made every DD report assert compliance.
 * The CDL DD 2.1 run carried `outcome: "passed"` and "Data Dictionary compliance test passed." in
 * the same document as the failed `Validate DD metadata` step that produced two conformance errors.
 */
const deriveStatus = (steps: ReadonlyArray<StepResult>): 'passed' | 'failed' | 'incomplete' =>
  steps.some(s => s.status === 'failed') ? 'failed' : steps.some(s => s.status === 'incomplete') ? 'incomplete' : 'passed';

/**
 * The Data Dictionary's own certification rule: every step must have passed.
 *
 * Nothing in a DD run is optional. The two steps that can be absent are absent by omission rather
 * than skipped — `Service check` under an SDK-only `skipHealthCheck`, and `Check variations` below
 * DD 2.0, which RESO does not certify — so neither reaches this predicate.
 *
 * What this does catch is the reverse case, and it is not hypothetical. `getReferenceMetadata`
 * returns null rather than throwing when its JSON cannot be loaded, which makes `Validate DD
 * metadata` return `skipped`; since `deriveStatus` does not consider `skipped`, such a run was
 * reported `passed` having validated no metadata at all.
 */
export const ddValidForCertification =
  (config: DDConfig): ValidForCertification =>
  steps =>
    allOf(
      everyStepPassed(steps),
      testedAtLeastOneRecord(steps),
      versionCertifies(whyDDVersionDoesNotCertify(config.version)),
      // Relaxing strict is a legitimate thing to do while fixing a feed: the run keeps going and
      // accumulates every schema error instead of stopping at the first. What it cannot do is
      // certify, because nothing enforced what it validated. The config is closed over here rather
      // than inferred from a step status because no step fails in this mode — that is the point of
      // it — so the step list alone cannot see the difference.
      config.strictMode === false
        ? notCertifiable([
            'Strict mode was disabled with --no-strict. Schema validation errors were recorded but not enforced, so this run is not eligible for certification.'
          ])
        : CERTIFIABLE,
      // A sample limit below the default is for local testing: the run measured less than certification samples, so
      // it certifies nothing. A limit at or above the default is a larger sample, which certifies (see
      // `dd-sample-limit.ts`). Only a limit the configuration set counts. `config.limit` is undefined when neither
      // `--limit` nor the entry's `ddOptions.limit` set one, and `buildReplicationSettings` applies `DEFAULT_LIMIT`
      // then; the CLI leaves it unset rather than filling the default in, which is how the two are told apart here.
      isDDLimitBelowDefault(config.limit)
        ? notCertifiable([
            `The run used a sample limit of ${config.limit} records per resource, from --limit or the config entry's ddOptions.limit, below the ${DD_DEFAULT_SAMPLE_LIMIT_TEXT} that certification samples. A smaller sample is for local testing, so this run is not eligible for certification and no cloud run can start from it. Remove the limit, or raise it to ${DD_DEFAULT_SAMPLE_LIMIT_TEXT} or more, and run it again.`
          ])
        : CERTIFIABLE
    );

/**
 * Exported so the report's verdict can be tested against the steps it reports on. `createPipeline`
 * returns only `{ run }`, so a test cannot otherwise reach this step, and the verdict is decided
 * here rather than in the generators.
 */
export const writeComplianceReports = (config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Write reports',
  // DD runs with failFast: true, so an earlier step failure (e.g.,
  // variations detected) breaks the pipeline. Without alwaysRun, Write
  // reports would never run and the failure-mode reports would never
  // hit disk. With it, Write reports always emits — capturing whatever
  // partial state exists for the failed run — and steps in between
  // remain marked 'skipped' to reflect what actually happened.
  alwaysRun: true,
  run: async (ctx, onProgress) => {
    const generators = ddReportGenerators(config.version);
    const steps = (ctx.pipelineSteps as ReadonlyArray<StepResult>) ?? [];
    const pipelineResult = {
      status: deriveStatus(steps),
      endorsement: 'dd',
      steps,
      context: ctx,
      // The finalizer computes this itself rather than reading the pipeline's, because it runs
      // inside the pipeline and the returned result does not exist yet. It is the same pure
      // function over the same step list, so the report and the returned result cannot disagree.
      certification: ddValidForCertification(config)(steps),
      // Summed from the recorded steps for the same reason the status is derived: the pipeline's own
      // wall clock is not available to a finalizer. DD steps run in sequence, so the sum tracks wall
      // clock closely, short by the between-step overhead and by this step's own time, which is not
      // recorded until after it returns. `pipelineSteps` arrives through an unchecked cast, so a
      // missing number is coerced rather than allowed to turn the total into NaN.
      duration: steps.reduce((total, s) => total + (s.duration ?? 0), 0)
    };
    const written = await writeReports(pipelineResult, generators, ctx.outputPath, onProgress);
    return {
      context: { ...ctx, reports: written },
      summary: `${written.length} reports written`
    };
  }
});

// ── Pipeline Assembly ──

/** Create the DD compliance test pipeline. */
export const createDDPipeline = (config: DDConfig) =>
  createPipeline<DDContext>(
    'dd',
    [
      resolveAuth(config),
      ...(config.options?.skipHealthCheck ? [] : [serviceCheck]),
      generateMetadata(config),
      validateDdMetadata(config),
      ...(config.version !== '1.7' ? [runVariations(config)] : []),
      replicateAndValidate(config),
      writeComplianceReports(config)
    ],
    ddValidForCertification(config)
  );

/** Run DD compliance tests with a single function call. */
export const runDDCompliance = async (config: DDConfig, onProgress?: (progress: import('./types.js').StepProgress) => void) => {
  const outputPath = await prepareOutputDir('data-dictionary', config.version, config);

  const pipeline = createDDPipeline(config);
  const initialContext: DDContext = {
    serverUrl: config.server.url,
    version: config.version,
    outputPath
  };

  return pipeline.run(initialContext, onProgress, { failFast: config.options?.failFast ?? true });
};
