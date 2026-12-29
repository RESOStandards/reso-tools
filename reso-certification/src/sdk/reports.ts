import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthConfig } from '../test-runner/types.js';
import { coreAuthentication, coreReportParameters } from '../web-api-core/report-parameters.js';
import { type ResourceTestReport, optionalOutcome } from '../web-api-core/test-runner.js';
import { FETCH_METADATA, GENERATE_PAYLOADS, RUN_ADD_EDIT_SCENARIOS, RUN_CORE_SCENARIOS, RUN_ENTITY_EVENT_SCENARIOS } from './step-names.js';
import type { BaseComplianceConfig, PipelineContext, PipelineResult, ProgressCallback } from './types.js';

// ── Software version ──

/**
 * The RESO Tools version that produced a report, read from the package
 * manifest at module load. Stamped onto every report for provenance —
 * a certified result must record which tool version generated it.
 * Falls back to 'unknown' if the manifest can't be resolved (e.g. bundled).
 */
/**
 * Resolve the RESO Tools version from a package manifest. Returns the
 * manifest's `version`, or 'unknown' if the manifest can't be read or parsed
 * (e.g. a bundled context where the relative path misses) or carries no
 * version. Pure and side-effect-free so the fallback is directly testable.
 */
export const resolveSoftwareVersion = (manifestUrl: URL | string): string => {
  try {
    const pkgPath = fileURLToPath(manifestUrl);
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
};

/**
 * Build-time provenance injection. When this module is bundled (the desktop
 * cert-worker esbuild bundle), `import.meta.url` points at the bundle — not the
 * cert SDK — so the relative manifest read below resolves to the wrong package
 * (or none) and provenance silently becomes 'unknown'. The bundler defines
 * `__RESO_CERT_SDK_VERSION__` with the cert SDK version so the stamp is correct
 * regardless of bundle location. Non-bundled (source, tests) the symbol is
 * absent and we fall back to reading the manifest.
 * See reso-desktop-client/scripts/bundle-cert-worker.mjs.
 */
declare const __RESO_CERT_SDK_VERSION__: string | undefined;

// dist/sdk/reports.js → ../../package.json is the package root (non-bundled).
export const SOFTWARE_VERSION: string =
  typeof __RESO_CERT_SDK_VERSION__ !== 'undefined'
    ? __RESO_CERT_SDK_VERSION__
    : resolveSoftwareVersion(new URL('../../package.json', import.meta.url));

/**
 * A report file stamped with the software that wrote it, as `report.json` always is. The metadata and availability
 * reports go to the Cert API as a Data Dictionary result and feed the industry aggregates, which trace a value the
 * parser missed back to the code that missed it through this field.
 */
export const withSoftwareVersion = <T extends object>(report: T): T & { readonly softwareVersion: string } => ({
  ...report,
  softwareVersion: SOFTWARE_VERSION
});

// ── Output Path Builder ──

const DEFAULT_RESULTS_PATH = '.reso-cert';

/**
 * Build the standard nested output path for any endorsement.
 * Structure: {base}/{endorsement-version}/{providerUoi}-{providerUsi}/{recipientUoi}/current
 */
export const buildOutputPath = (endorsementSlug: string, version: string, config: BaseComplianceConfig): string => {
  const resultsPath = config.options?.outputDir ?? join(process.cwd(), DEFAULT_RESULTS_PATH);
  // A missing identifier falls back to its own PARAMETER NAME, so the path states which one was
  // not supplied: `T00000012-providerUsi` reads directly where `T00000012-LOCAL-SYSTEM` has to be
  // mapped back. The names carry no hyphen, so the `{providerUoi}-{providerUsi}` segment stays
  // parseable, and no segment is ever dropped. Successive runs that never fill the identifiers in
  // share one tree and rotate through `archived/`, which is what handles the collision.
  //
  // Not `??`, because blank must count as absent. `normalizeConfigEntry` fills a missing
  // identifier with '' rather than undefined, so '' is the common case rather than an exotic one,
  // and `??` would pass it through and collapse a path segment -- `T00000012-/current`, trailing
  // dash, recipient dropped by `join`. Whitespace-only is treated the same way. The mappers guard
  // this too; this is the backstop for any other caller of an exported function.
  //
  // The desktop client mirrors this function rather than importing it (reso-tools-private,
  // `resolveOutputPath`). These three strings must change on both sides together.
  const orName = (value: string | undefined, name: string): string => (value?.trim() ? value : name);
  const providerUoi = orName(config.providerUoi, 'providerUoi');
  const providerUsi = orName(config.providerUsi, 'providerUsi');
  const recipientUoi = orName(config.recipientUoi, 'recipientUoi');

  return join(resultsPath, `${endorsementSlug}-${version}`, `${providerUoi}-${providerUsi}`, recipientUoi, 'current');
};

/** Archive existing current results before a new run. */
export const archiveCurrentResults = async (currentPath: string): Promise<void> => {
  if (!existsSync(currentPath)) return;
  const archivedDir = join(dirname(currentPath), 'archived', new Date().toISOString().replace(/[:.]/g, ''));
  await mkdir(dirname(archivedDir), { recursive: true });
  await rename(currentPath, archivedDir);
};

/** errno codes that mean "you are not allowed to write here", as opposed to any other I/O failure. */
const PERMISSION_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS']);

/** True when this process is running inside a container, so the advice given is advice that applies. */
const inContainer = (): boolean => existsSync('/.dockerenv');

/**
 * Turn a permission failure on the output directory into an error that says what to do about it.
 *
 * Node reports this as `EACCES: permission denied, rename '<long path>' -> '<longer path>'`, which
 * names neither the cause nor the remedy, and the two ways to hit it produce near-identical
 * messages: the container runs as a user whose uid does not match the owner of a bind-mounted
 * directory, or Docker created a missing bind-mount target as root, which locks out even the host
 * user. Both are a one-line fix that the message never mentioned.
 *
 * The container advice is given only when actually in a container, because advice that does not
 * apply is worse than none: it sends someone looking at Docker when a local run simply lacks write
 * permission on the directory they chose.
 *
 * Anything that is not a permission problem passes through untouched. A disk-full or
 * name-too-long failure should not be explained as a uid mismatch.
 */
export const permissionAwareOutputError = (err: unknown, outputPath: string): unknown => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== 'string' || !PERMISSION_CODES.has(code)) return err;

  const remedy = inContainer()
    ? 'This is running in a container, whose user will not match the owner of a mounted directory. ' +
      'Run it with --user "$(id -u):$(id -g)", and create the directory on the host before the first ' +
      'run -- a missing bind-mount target is created as root, which locks out the host user too.'
    : 'Check that the directory exists and is writable by the user running this.';

  return new Error(`Cannot write reports to ${outputPath} (${code}). ${remedy}`, { cause: err });
};

/**
 * One-shot output-dir preparation for a compliance pipeline run:
 * build the canonical nested path, archive any previous `current/`,
 * then mkdir the new one. Returns the path so the caller can stash
 * it on `BaseTestContext.outputPath` before the pipeline starts —
 * downstream steps then have a writable location for artifacts
 * (metadata.xml, downloaded payloads, etc.) without each runner
 * reimplementing this prelude.
 */
export const prepareOutputDir = async (endorsementSlug: string, version: string, config: BaseComplianceConfig): Promise<string> => {
  const outputPath = buildOutputPath(endorsementSlug, version, config);
  try {
    await archiveCurrentResults(outputPath);
    await mkdir(outputPath, { recursive: true });
  } catch (err) {
    throw permissionAwareOutputError(err, outputPath);
  }
  return outputPath;
};

// ── Report Types ──

/** Base fields shared by all report formats (required by the Cert API). */
export type BaseReport = {
  readonly description: string;
  readonly version: string;
  readonly softwareVersion: string;
  readonly generatedOn: string;
  readonly remarks: string;
  /**
   * The run's verdict, machine-readable.
   *
   * `report.json` shipped without this, carrying the verdict only inside the English `remarks`
   * sentence. A consumer had to pattern-match prose to learn whether a run passed, and on a real
   * failed run that sentence said "passed" — the one signal the file offered was the wrong one.
   * `report-detailed.json` at least carried a contradictory steps array a reader could catch it on.
   */
  readonly outcome: PipelineResult['status'];
  /**
   * Present ONLY when the run is not eligible for certification, carrying the reasons.
   *
   * Same argument as `outcome` above, one level up: eligibility and the verdict are different
   * questions, and a run can pass everything it ran while still being uncertifiable — a --no-strict
   * run is exactly that, and reports `outcome: 'passed'`. A consumer reading only this file would
   * see the pass and nothing else, which is the shape of the bug this whole change was about.
   *
   * Omitted entirely when the run IS eligible, so a certifiable run's report.json is unchanged.
   */
  readonly certification?: Extract<PipelineResult['certification'], { valid: false }>;
};

/** A report generator produces a report object from pipeline results. */
export interface ReportGenerator<TContext extends PipelineContext = PipelineContext> {
  readonly name: string;
  readonly filename: string;
  readonly generate: (result: PipelineResult<TContext>) => Record<string, unknown>;
}

// ── Remarks Serializers ──

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What became of the records an Add/Edit run created, in counts, for the remarks. */
const cleanupRemarks = (cleanup: unknown): ReadonlyArray<string> => {
  if (typeof cleanup !== 'object' || cleanup === null) return [];
  const {
    removed = [],
    notRemoved = [],
    left = []
  } = cleanup as {
    readonly removed?: ReadonlyArray<unknown>;
    readonly notRemoved?: ReadonlyArray<unknown>;
    readonly left?: ReadonlyArray<unknown>;
  };
  return [
    ...(removed.length > 0 ? [`Removed the ${plural(removed.length, 'record')} it created`] : []),
    ...(notRemoved.length > 0 ? [`Could not remove ${plural(notRemoved.length, 'record')} it created`] : []),
    ...(left.length > 0 ? [`Left ${plural(left.length, 'record')} it created on the server, because delete was not tested`] : [])
  ];
};

/** Serialize Add/Edit pipeline results into a human-readable remarks string. */
export const serializeAddEditRemarks = (result: PipelineResult): string => {
  const testStep = result.steps.find(s => s.name === RUN_ADD_EDIT_SCENARIOS);
  if (!testStep?.counts) {
    // Refused before any test ran: the reason is the payload step's, and the reader needs it.
    const refusal = result.steps.find(s => s.name === GENERATE_PAYLOADS && s.status === 'failed')?.errors ?? [];
    return refusal.length > 0 ? `No test ran. ${refusal.join(' ')}` : `Add/Edit compliance test ${result.status}.`;
  }

  const { total = 0, passed = 0, failed = 0 } = testStep.counts;

  const metadataStep = result.steps.find(s => s.name === FETCH_METADATA);
  const fieldCount = metadataStep?.counts?.fields ?? 0;
  const resource = (result.context as Record<string, unknown>).resource ?? 'Property';

  // Pair the count with the matching word — a failed run reports its FAILED count, otherwise the passed
  // count (#258: the remark previously read "<passed> of <total> scenarios failed", using the passed count
  // with the run's status word).
  const headline = failed > 0 ? `${failed} of ${total} scenarios failed` : `${passed} of ${total} scenarios passed`;
  // What was tested, which RCP-010 has the report show: the actions, and the formats for each that has them.
  const tested = typeof testStep.params?.tested === 'string' ? testStep.params.tested : undefined;
  const parts = [headline, ...(tested ? [`Tested ${tested}`] : [])];
  if (fieldCount > 0) parts.push(`${fieldCount} fields validated against ${resource} metadata`);
  if (testStep.params?.payloads === 'auto') parts.push('The tool wrote the payloads');
  // Counts only: remarks reach the Cert API and its pages. The keys are in the detailed report, for the provider.
  parts.push(...cleanupRemarks(testStep.params?.cleanup));
  if (failed > 0) {
    const errors = testStep.errors ?? [];
    if (errors.length > 0) parts.push(`Failures: ${errors.join(', ')}`);
  }

  return `${parts.join('. ')}.`;
};

/** Serialize EntityEvent pipeline results into a human-readable remarks string. */
export const serializeEntityEventRemarks = (result: PipelineResult): string => {
  const testStep = result.steps.find(s => s.name === RUN_ENTITY_EVENT_SCENARIOS);
  if (!testStep?.counts) return `EntityEvent compliance test ${result.status}.`;

  const { total = 0, passed = 0, failed = 0 } = testStep.counts;
  const mode = (result.context as Record<string, unknown>).mode ?? 'observe';

  // Pair the count with the matching word, as the Add/Edit remark does since #258: the remark read
  // "<passed> of <total> scenarios failed" on a failed run, using the passed count with the run's status word.
  const headline =
    failed > 0 ? `${failed} of ${total} scenarios failed in ${mode} mode.` : `${passed} of ${total} scenarios passed in ${mode} mode.`;
  // A run can fail with every scenario passing (no event validated). The reason is the step's, in the provider's words.
  const why = result.status === 'failed' && failed === 0 ? (testStep.errors ?? []) : [];
  return [headline, ...why].join(' ');
};

/** Serialize Web API Core pipeline results into a human-readable remarks string. */
export const serializeCoreRemarks = (result: PipelineResult): string => {
  // Target the scenario step by name, as the Add/Edit and EntityEvent serializers do. The prior
  // `find(s => s.counts)` matched the earlier "Fetch metadata" step first — its counts are
  // {entityTypes, resources}, with no passed/failed/skipped — so every tally defaulted to 0 and
  // the persisted report's remarks always read "0 passed, 0 failed, 0 skipped out of 0 required
  // tests", regardless of the run's real result.
  const testStep = result.steps.find(s => s.name === RUN_CORE_SCENARIOS);
  if (!testStep?.counts) return `Web API Core compliance test ${result.status}.`;

  const {
    passed = 0,
    failed = 0,
    skipped = 0,
    warnings = 0,
    optionalPassed = 0,
    optionalNotSupported = 0,
    optionalNotTested = 0
  } = testStep.counts;
  const requiredTotal = passed + failed + skipped;
  const optionalTotal = optionalPassed + optionalNotSupported + optionalNotTested;
  const warnSuffix = warnings > 0 ? ` ${warnings} warning${warnings === 1 ? '' : 's'} (non-gating).` : '';
  const base = `${passed} passed, ${failed} failed, ${skipped} skipped out of ${requiredTotal} required tests.${warnSuffix}`;
  return optionalTotal > 0
    ? `${base} Optional: ${optionalPassed} passed, ${optionalNotSupported} not supported, ${optionalNotTested} not tested.`
    : base;
};

// ── Generic Report Generator ──

/** Create a generic report generator for any endorsement (Cert API compatible). */
export const createGenericReportGenerator = (
  description: string,
  version: string,
  serializeRemarks: (result: PipelineResult) => string,
  /** Fields one endorsement adds to its `report.json`, each a key the Cert API's report route accepts. */
  extraFields: (result: PipelineResult) => Record<string, unknown> = () => ({})
): ReportGenerator => ({
  name: 'Generic',
  filename: 'report.json',
  // Annotated `BaseReport` rather than left to infer. `ReportGenerator.generate` is typed
  // `Record<string, unknown>`, so a dropped field would otherwise type-check cleanly and the only
  // control would be a test. With the annotation, removing `outcome` here fails the build.
  generate: (result): BaseReport => ({
    description,
    version,
    softwareVersion: SOFTWARE_VERSION,
    generatedOn: new Date().toISOString(),
    remarks: serializeRemarks(result),
    outcome: result.status,
    ...(result.certification.valid ? {} : { certification: result.certification }),
    ...extraFields(result)
  })
});

// ── Detailed Report Generator ──

/**
 * Per-resource sampling evidence. Field selection ranks the standard set on fill rate within the sample, so a
 * thin sample quietly weakens selection; recording what the sample actually was makes "did we sample this
 * resource adequately" answerable from the report rather than by re-reading source. Omitted when the params
 * carry none, so an older report shape stays valid.
 */
const sampleEvidence = (params: unknown): Record<string, unknown> => {
  const p = params as Record<string, unknown> | undefined;
  if (p?.sampleRecordCount === undefined) return {};
  return {
    sample: {
      recordCount: p.sampleRecordCount,
      pagesFetched: p.samplePagesFetched,
      stopReason: p.sampleStopReason,
      complete: p.sampleComplete
    }
  };
};

/** Create a detailed report generator that extends the generic format with step results. */
export const createDetailedReportGenerator = (
  description: string,
  version: string,
  serializeRemarks: (result: PipelineResult) => string
): ReportGenerator => ({
  name: 'Detailed',
  filename: 'report-detailed.json',
  generate: result => {
    // Extract resource-level test reports if available (Core, Add/Edit, EntityEvent)
    const ctx = result.context as Record<string, unknown>;
    const resourceReports = ctx.resourceReports as ReadonlyArray<Record<string, unknown>> | undefined;
    // Field overrides decide WHAT WAS TESTED, so an overridden run says so in its report. Absent on an
    // ordinary run rather than present and empty, so the key's presence is itself the signal. The value
    // carries `requested`, `applied` and (when they differ) `unmatched` and `malformed` — the presence of
    // the key means an override was GIVEN, never that one took effect; `applied` is what answers that.
    const fieldOverrides = ctx.fieldOverrides as { readonly requested: ReadonlyArray<string> } | undefined;
    // Web API Core: whether full type coverage was achieved, which is always required: every type the server has met and
    // its required tests passed; a type it has nowhere is not required (Josh, 2026-11-15). Here and not in `report.json`,
    // whose key set the Cert API pins.
    const coverageMatrix = ctx.coverageMatrix as
      | {
          readonly coveredTypes: ReadonlyArray<string>;
          readonly missingTypes: ReadonlyArray<string>;
          readonly notDeclared?: ReadonlyArray<string>;
          readonly fullCoverage: boolean;
          readonly declaredNotMet?: ReadonlyArray<{
            readonly type: string;
            readonly fields: ReadonlyArray<{ readonly field: string; readonly populated?: number; readonly sampled?: number }>;
          }>;
          readonly testsNotPassed?: ReadonlyArray<{
            readonly type: string;
            readonly tag: string;
            readonly name: string;
            readonly reason: string;
          }>;
        }
      | undefined;

    return {
      description,
      version,
      softwareVersion: SOFTWARE_VERSION,
      generatedOn: new Date().toISOString(),
      ...(fieldOverrides && fieldOverrides.requested.length > 0 ? { fieldOverrides } : {}),
      ...(coverageMatrix
        ? {
            typeCoverage: {
              achieved: coverageMatrix.fullCoverage,
              coveredTypes: coverageMatrix.coveredTypes,
              missingTypes: coverageMatrix.missingTypes,
              // Missing types the server does not declare on any resource: not part of full coverage, so not required.
              notDeclared: coverageMatrix.notDeclared ?? [],
              // Missing types the server declares, with the fields to name for them, most populated first: each one
              // fails the run until the server names a field. A type it never declares is not required.
              declaredNotMet: coverageMatrix.declaredNotMet ?? [],
              // Required tests of a type the server has that passed on no resource tested: each fails the run.
              testsNotPassed: coverageMatrix.testsNotPassed ?? []
            }
          }
        : {}),
      remarks: serializeRemarks(result),
      outcome: result.status,
      /**
       * Whether the run is eligible for certification, with the reasons when it is not.
       *
       * Distinct from `outcome`: that says what happened while the run executed, this says whether
       * what happened is enough to certify. A run can pass every step it ran and still not be
       * certifiable because a required step never ran.
       *
       * Carried on the DETAILED report only. `report.json`'s key set is pinned by a test as the
       * Cert API compatible shape, and widening a contract with the backend's ingestion path is not
       * something to do on the assumption that unknown keys are tolerated. This file is also where
       * the `steps` array lives, so the skipped step and the reason for ineligibility sit together.
       */
      certification: result.certification,
      endorsement: result.endorsement,
      duration: result.duration,
      steps: result.steps.map(({ name, status, duration, summary, params, counts, artifacts, errors }) => ({
        name,
        status,
        duration,
        ...(summary ? { summary } : {}),
        ...(params ? { params } : {}),
        ...(counts ? { counts } : {}),
        ...(artifacts ? { artifacts } : {}),
        ...(errors && errors.length > 0 ? { errors } : {})
      })),
      // Include per-resource scenario results for test-running endorsements
      ...(resourceReports
        ? {
            resourceReports: resourceReports.map((r: Record<string, unknown>) => ({
              resource: r.resource,
              ...sampleEvidence(r.params),
              summary: r.summary,
              scenarios: ((r.scenarios as ReadonlyArray<Record<string, unknown>>) ?? []).map(s => ({
                name: s.name ?? s.scenario,
                tag: s.tag,
                passed: s.passed,
                skipped: s.skipped ?? false,
                // Non-gating warnings (single-enum ne, $expand RRK, later Fast Track / DD 3.0 suggestions) — carried so
                // the CLI and the desktop UI can surface them; they never affect `passed` or the verdict.
                ...(Array.isArray(s.warnings) && s.warnings.length > 0 ? { warnings: s.warnings } : {}),
                // Optional ("Optional Tests") scenarios carry their rendered
                // outcome (Passed / Not Supported / Not Tested) so the report
                // is self-describing; required scenarios use passed/skipped.
                ...(s.optional
                  ? {
                      optional: true,
                      outcome: optionalOutcome({
                        passed: Boolean(s.passed),
                        skipped: Boolean(s.skipped),
                        errored: Boolean(s.errored)
                      })
                    }
                  : {}),
                duration: s.duration,
                requestUrl: s.requestUrl,
                assertions: ((s.assertions as ReadonlyArray<Record<string, unknown>>) ?? []).map(a => ({
                  description: a.description ?? a.message,
                  passed: a.passed ?? a.status === 'pass',
                  ...(a.expected !== undefined ? { expected: a.expected } : {}),
                  ...(a.actual !== undefined ? { actual: a.actual } : {}),
                  ...(a.status ? { status: a.status } : {})
                }))
              }))
            }))
          }
        : {})
    };
  }
});

// ── Report Writer ──

/** Write all reports from the given generators to the output directory. */
export const writeReports = async (
  result: PipelineResult,
  generators: ReadonlyArray<ReportGenerator>,
  outputDir: string,
  _onProgress?: ProgressCallback
): Promise<ReadonlyArray<{ readonly name: string; readonly path: string }>> => {
  await mkdir(outputDir, { recursive: true });

  const written: Array<{ name: string; path: string }> = [];

  for (const generator of generators) {
    const report = generator.generate(result);
    const reportPath = join(outputDir, generator.filename);
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    written.push({ name: generator.name, path: reportPath });
  }

  return written;
};

// ── Pre-built Report Generator Sets ──

/** Report generators for Add/Edit endorsement. */
export const addEditReportGenerators = (version: string): ReadonlyArray<ReportGenerator> => [
  createGenericReportGenerator('Web API Add/Edit', version, serializeAddEditRemarks),
  createDetailedReportGenerator('Web API Add/Edit', version, serializeAddEditRemarks)
];

/** Report generators for EntityEvent endorsement. */
export const entityEventReportGenerators = (version: string): ReadonlyArray<ReportGenerator> => [
  createGenericReportGenerator('EntityEvent (RCP-027)', version, serializeEntityEventRemarks),
  createDetailedReportGenerator('EntityEvent (RCP-027)', version, serializeEntityEventRemarks)
];

/**
 * What a Core `report.json` names that the Commander's did and the certification site renders: the OData version the
 * server declared, the authentication method (never the credential), and the eleven parameters, each the field a test
 * actually queried (`coreReportParameters`). Each is left out when the run did not establish it.
 */
const coreReportFields =
  (auth: AuthConfig | undefined) =>
  (result: PipelineResult): Record<string, unknown> => {
    const ctx = result.context as Record<string, unknown>;
    const parameters = coreReportParameters((ctx.resourceReports as ReadonlyArray<ResourceTestReport> | undefined) ?? []);
    return {
      ...(typeof ctx.odataVersion === 'string' ? { odataVersion: ctx.odataVersion } : {}),
      ...(auth === undefined ? {} : { authentication: coreAuthentication(auth) }),
      ...(parameters.length > 0 ? { parameters } : {})
    };
  };

/** Report generators for Web API Core endorsement. */
export const coreReportGenerators = (version: string, auth?: AuthConfig): ReadonlyArray<ReportGenerator> => [
  createGenericReportGenerator('Web API Server Core', version, serializeCoreRemarks, coreReportFields(auth)),
  createDetailedReportGenerator('Web API Server Core', version, serializeCoreRemarks)
];
