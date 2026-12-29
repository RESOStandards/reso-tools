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
import { resolveAuthToken } from '../test-runner/auth.js';
import { fetchMetadataWithVersion, persistMetadataXml } from '../test-runner/metadata.js';
import { computeVariationsViaService } from '../variations/index.js';
import { CERTIFIABLE, allOf, everyStepPassed, notCertifiable } from './certification.js';
import type { DDVersion } from './dd-versions.js';
import { collectValidationErrors, formatValidationSummary, validateMetadata } from './metadata-validation.js';
import { createPipeline } from './pipeline.js';
import { generateMetadataReport, normalizeReportJson } from './report-field-types.js';
import { createDetailedReportGenerator, createGenericReportGenerator, prepareOutputDir, writeReports } from './reports.js';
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

const DEFAULT_LIMIT = 100000;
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

const generateMetadata = (_config: DDConfig): PipelineStep<DDContext> => ({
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
    const lookupUrl = `${ctx.serverUrl}/Lookup`;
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
    await writeFile(metadataReportPath, JSON.stringify(report, null, 2));

    if (lookupResourceAvailable && rawRecords) {
      // Write raw lookup resource data
      const { serializeLookupResourceDump } = await import('../metadata/lookup-resource.js');
      const lookupDump = serializeLookupResourceDump(rawRecords, ctx.version);
      await writeFile(join(ctx.outputPath, 'lookup-resource-lookup-metadata.json'), JSON.stringify(lookupDump, null, 2));

      // Pre-merge metadata report (provenance): the base before the Lookup Resource merge.
      await writeFile(join(ctx.outputPath, 'metadata-report.raw.json'), JSON.stringify(baseReport, null, 2));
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
        { method: 'GET', url: `${ctx.serverUrl}/$metadata?$format=application/xml` },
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
    const { variations, fuzziness } = await computeVariationsViaService({
      metadataReportJson,
      version: ctx.version,
      ...(config.servicesAuthToken ? { bearerToken: config.servicesAuthToken } : {}),
      ...(config.fromCli ? { fromCli: true } : {})
    });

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
        ...(variations as Record<string, unknown>)
      };
      await writeFile(variationsPath, JSON.stringify(reportBody, null, 2));
    }

    if (hasVariations) {
      return {
        context: { ...ctx, variationsFound: true, variationsReport: variations },
        status: 'failed',
        errors: [`Found ${total} variation${total !== 1 ? 's' : ''} during testing${summaryDetail}`],
        counts: { total, ...counts }
      };
    }

    return {
      context: { ...ctx, variationsFound: false },
      summary: 'No variations found'
    };
  }
});

/** Build common replication settings from pipeline context. */
const buildReplicationSettings = (ctx: DDContext, config: DDConfig) => ({
  bearerToken: ctx.authToken,
  serviceRootUri: ctx.serverUrl,
  shouldGenerateReports: true,
  version: ctx.version,
  // Strict by default. A certification run that does not enforce what it validates reports a pass
  // next to the errors that should have stopped it, so the safe value is the default and relaxing
  // it is the explicit act (--no-strict), not the other way round.
  strictMode: config.strictMode ?? true,
  pathToMetadataReportJson: ctx.metadataReportPath,
  REPLICATION_STATE_SERVICE: ctx.replicationStateService,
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
const initReplicationState: TestFunction<DDContext> = async ctx => {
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
    return { context: { ...ctx, replicationStateService: createReplicationStateServiceInstance() } };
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

/**
 * Build the onProgress adapter and a stats collector for a replication run. `labelFor` names the
 * strategy the chart shows for a progress payload: a constant for a single-strategy run, a lookup
 * on the payload's `jobLabel` for a run of several jobs.
 */
const createReplicationProgressAdapter = (
  onProgress: import('./types.js').ProgressCallback,
  labelFor: (info: Readonly<Record<string, unknown>>) => string
) => {
  let lastInfo: Record<string, unknown> = {};
  return {
    callback: (info: Record<string, unknown>) => {
      lastInfo = info;
      onProgress({ step: 'sub:replicate', status: 'running', message: formatReplicationProgress(info, labelFor(info)) });
    },
    getLastStats: () => ({
      totalRecordsFetched: Number(lastInfo.totalRecordsFetched ?? 0),
      meanResponseMs: Number(lastInfo.meanResponseMs ?? 0),
      throughput: Number(lastInfo.throughput ?? 0),
      anomalyCount: Number(lastInfo.anomalyCount ?? 0),
      totalRequests: Number(lastInfo.totalRequests ?? 0)
    })
  };
};

const replicationProgressAdapter = (onProgress: import('./types.js').ProgressCallback, currentStrategy: string) =>
  createReplicationProgressAdapter(onProgress, () => currentStrategy);

/**
 * One strategy's pass in a run of several. `label` is what the step reports for the job and what the
 * engine echoes back on progress and on a rethrown error; `chartLabel` is the short name the live
 * chart shows while the job runs. Both texts are the ones the separate per-strategy steps used, so
 * the step summary, the failure text and the chart read exactly as before.
 */
interface DdReplicationJob {
  readonly strategy: string;
  readonly top?: number;
  readonly maxPageSize?: number;
  readonly filter?: string;
  readonly orderby?: string;
  readonly label: string;
  readonly chartLabel: string;
}

/** The jobs of a DD run: Timestamp Descending alone on 1.7, plus the two NextLink walks from 2.0. */
const ddReplicationJobs = (version: DDVersion): ReadonlyArray<DdReplicationJob> => {
  const pageSize = version === '1.7' ? DEFAULT_PAGE_SIZE_V17 : DEFAULT_PAGE_SIZE_V20;
  const cutoffDate = new Date(new Date().getFullYear() - DEFAULT_YEARS_BACK, 0).toISOString();
  return [
    {
      strategy: REPLICATION_STRATEGIES.TIMESTAMP_DESC,
      top: pageSize,
      label: `Timestamp Descending with $top=${pageSize}`,
      chartLabel: 'Timestamp Descending'
    },
    ...(version !== '1.7'
      ? [
          {
            strategy: REPLICATION_STRATEGIES.NEXT_LINK,
            maxPageSize: DEFAULT_PAGE_SIZE_V20,
            label: `NextLink with maxPageSize=${DEFAULT_PAGE_SIZE_V20}`,
            chartLabel: 'NextLink'
          },
          {
            strategy: REPLICATION_STRATEGIES.NEXT_LINK,
            maxPageSize: DEFAULT_PAGE_SIZE_V20,
            filter: `ModificationTimestamp ge ${cutoffDate}`,
            orderby: 'ModificationTimestamp asc',
            label: `NextLink (modified-since filter, ${DEFAULT_YEARS_BACK}yr lookback)`,
            chartLabel: 'NextLink (modified-since filter)'
          }
        ]
      : [])
  ];
};

const replicationJobsProgressAdapter = (onProgress: import('./types.js').ProgressCallback, jobs: ReadonlyArray<DdReplicationJob>) => {
  const chartLabels = new Map(jobs.map(job => [job.label, job.chartLabel]));
  return createReplicationProgressAdapter(onProgress, info => chartLabels.get(String(info.jobLabel)) ?? String(info.strategy ?? ''));
};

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

/** The job the engine names on an error it rethrows from a run of several, or undefined for a single-strategy run. */
const replicationJobOf = (err: unknown): { readonly label?: string } | undefined => {
  if (typeof err !== 'object' || err === null) return undefined;
  const attached = (err as { replicationJob?: unknown }).replicationJob;
  return typeof attached === 'object' && attached !== null ? (attached as { readonly label?: string }) : undefined;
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
  summary: string,
  getCounts: () => Record<string, number> | undefined
): Promise<StepOutput<DDContext>> => {
  try {
    // A settings object carrying `jobs` is a run of several strategies over one state; anything
    // else is the single-strategy call.
    await ('jobs' in settings ? replicateJobs(settings) : replicate(settings));
  } catch (err) {
    const failure = schemaValidationFailureOf(err);
    if (!failure) throw err;
    const { totalErrors = 0, totalWarnings = 0 } = failure.stats ?? {};
    const counted = [plural(totalErrors, 'error'), ...(totalWarnings > 0 ? [plural(totalWarnings, 'warning')] : [])];
    const message = err instanceof Error ? err.message : 'Schema validation failed';
    // A run of several jobs names the one that stopped it; a single-strategy run's summary already is that name.
    const stoppedBy = replicationJobOf(err)?.label ?? summary;
    return {
      context: ctx as DDContext,
      // The summary states the problem, not the strategy. It is what the step line and the
      // not-eligible reason both render, and naming the strategy there described how the run was
      // reading the server at the moment it stopped rather than why it stopped.
      status: 'failed',
      summary: message,
      errors: [`${message} – ${counted.join(' and ')} recorded in ${SCHEMA_VALIDATION_ERRORS_FILENAME}. Strategy: ${stoppedBy}.`]
    };
  }
  return { context: ctx as DDContext, summary, counts: getCounts() };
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
      `Timestamp Descending with $top=${pageSize}`,
      () => progress.getLastStats()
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
      `NextLink with maxPageSize=${DEFAULT_PAGE_SIZE_V20}`,
      () => progress.getLastStats()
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
      `NextLink (modified-since filter, ${DEFAULT_YEARS_BACK}yr lookback)`,
      () => progress.getLastStats()
    );
  };

/**
 * Every strategy of the run under one driver, sharing one preparation and one state. The strategies
 * still run one after the other, each to completion, in the order the separate steps ran them; what
 * changes is that the engine now holds all of them in one call, which is the seam the interleaved
 * walk (#386) replaces the loop behind. The step summary is the three summaries joined as the
 * sequential runner joined them, so the report text is unchanged.
 *
 * Exported so the step can be run against a local server in a test; `createPipeline` returns only
 * `{ run }`, and the full pipeline needs a metadata endpoint and a Variations Service to reach it.
 */
export const replicateAllStrategies =
  (config: DDConfig): TestFunction<DDContext> =>
  async (ctx, onProgress) => {
    const jobs = ddReplicationJobs(ctx.version);
    const progress = replicationJobsProgressAdapter(onProgress, jobs);
    return replicateReportingSchemaFailures(
      ctx,
      {
        ...buildReplicationSettings(ctx, config),
        // DD 1.7 predates the schema the validator is generated from, so it stays off there. For
        // every other version validation always runs; strictMode decides whether errors fail the run.
        jsonSchemaValidation: ctx.version !== '1.7',
        jobs: jobs.map(({ chartLabel: _chartLabel, ...job }) => job),
        onProgress: progress.callback
      },
      jobs.map(job => job.label).join('; '),
      () => progress.getLastStats()
    );
  };

/** Build the replication step with all strategies as test functions. */
const replicateAndValidate = (config: DDConfig): PipelineStep<DDContext> => ({
  name: 'Replicate and validate',
  // Init must run first (sequential), then replication strategies can run
  // in parallel if enabled. Default is sequential to avoid overloading servers.
  mode: 'sequential',
  functions: [
    initReplicationState,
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
          }
        ]
      : [replicateAllStrategies(config)])
  ]
});

/** Serialize DD pipeline results into a human-readable remarks string. */
const serializeDDRemarks = (result: PipelineResult): string => {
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
      // Relaxing strict is a legitimate thing to do while fixing a feed: the run keeps going and
      // accumulates every schema error instead of stopping at the first. What it cannot do is
      // certify, because nothing enforced what it validated. The config is closed over here rather
      // than inferred from a step status because no step fails in this mode — that is the point of
      // it — so the step list alone cannot see the difference.
      config.strictMode === false
        ? notCertifiable([
            'Strict mode was disabled with --no-strict. Schema validation errors were recorded but not enforced, so this run is not eligible for certification.'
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
