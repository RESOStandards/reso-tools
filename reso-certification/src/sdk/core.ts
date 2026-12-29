/**
 * Web API Core SDK pipeline.
 *
 * Runs all Core compliance scenarios per resource using the same
 * pipeline pattern as Add/Edit and EntityEvent.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeadlineError, runSettled } from '@reso-standards/reso-client';
import { resolveAuthToken } from '../test-runner/auth.js';
import { fetchMetadata, getEntityType, loadMetadataFromFile, parseMetadataXml, persistMetadataXml } from '../test-runner/metadata.js';
import { createCapturingRequester } from '../test-runner/payload-capture.js';
import { type ODataRequester, createCertSession, createSessionRequester } from '../test-runner/requester.js';
import type { ParsedMetadata } from '../test-runner/types.js';
import { declaredTypesOf } from '../web-api-core/declared-types.js';
import { type FieldOverrideSummary, parseFieldOverrides, summarizeFieldOverrides } from '../web-api-core/field-override.js';
import { NO_KEY_DECLARED, NO_RECORDS_SAMPLED, buildStandardMap, createLookupCache, resolveTestParams } from '../web-api-core/index.js';
import { hasTopLevelRecord, isNotTestedByCore, notTestedReason } from '../web-api-core/not-tested.js';
import {
  type CoverageScan,
  coverageScanAdvice,
  coverageScanReason,
  resourceTypesOf,
  scanResourceCoverage
} from '../web-api-core/resource-coverage.js';
import { scenariosForVersion } from '../web-api-core/scenarios.js';
import { resolveNoRecordsOutcome, resolveServingDecision } from '../web-api-core/serving.js';
import { ddResourcesFor } from '../web-api-core/standard-map.js';
import {
  type ResourceTestReport,
  runCoreResourceScenarios,
  runProviderScenarios,
  summarizeScenarios
} from '../web-api-core/test-runner.js';
import { coverageFails, coverageFailureReasons, typeCoverageOf } from '../web-api-core/type-coverage.js';
import { RECORDS_TESTED, allOf, everyStepPassed, testedAtLeastOneRecord, versionCertifies } from './certification.js';
import { coerceCoreVersion, isCore21OrLater, whyCoreVersionDoesNotCertify } from './core-versions.js';
import { createExpandSchemaValidator, isEnumerationIgnored, loadValidationConfig } from './expand-schema.js';
import { collectValidationErrors, formatValidationSummary, validateMetadata } from './metadata-validation.js';
import { createPipeline } from './pipeline.js';
import { generateMetadataReport } from './report-field-types.js';
import { coreReportGenerators, prepareOutputDir, writeReports } from './reports.js';
import { FETCH_METADATA, RUN_CORE_SCENARIOS } from './step-names.js';
import type { BaseTestContext, CoreConfig, PipelineStep, StepResult, ValidForCertification } from './types.js';

// ── Pipeline Context ──

interface CoreContext extends BaseTestContext {
  readonly version: '2.0.0' | '2.1.0';
  readonly enumMode: 'auto' | 'isflags' | 'collections' | 'string';
  readonly resources: ReadonlyArray<string>;
  /** Whether the run named its resources. When it did not, the fetch step chooses them from the metadata. */
  readonly resourcesNamed?: boolean;
  /** Every resource the server declares at the top level, for the reasons a run gives. Set by the fetch step. */
  readonly declaredResources?: ReadonlyArray<string>;
  /** The resources the run asked for that the metadata does not declare. Set by the fetch step. */
  readonly resourcesNotInMetadata?: ReadonlyArray<string>;
  /** The quick coverage scan: types the resources tested cannot meet, and resources that have every type. Fetch step. */
  readonly coverageScan?: CoverageScan;
  readonly resourceReports?: ReadonlyArray<ResourceTestReport>;
  /** Field-selection overrides for this run: requested, applied, what matched nothing, and what was not
   *  well-formed. Recorded because an override changes WHAT WAS TESTED, so a reviewer has to be able to see
   *  both that a run was overridden and whether the override actually landed. */
  readonly fieldOverrides?: FieldOverrideSummary;
  readonly [key: string]: unknown;
}

// ── Pipeline Steps ──

/** OData service check — fetches the service document to confirm the server is reachable and speaks OData. */
const serviceCheck: PipelineStep<CoreContext> = {
  name: 'Service check',
  run: async (ctx, onProgress) => {
    const url = ctx.serverUrl;
    const headers: Record<string, string> = ctx.authToken ? { Authorization: `Bearer ${ctx.authToken}` } : {};
    const maxAttempts = 10;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        const response = await fetch(url, { headers });
        if (response.ok) {
          return { context: ctx, summary: 'OData service is ready', requestDetails: [{ method: 'GET', url }] };
        }
      } catch {
        /* network error — retry */
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
      onProgress({ step: 'Service check', status: 'running', message: `Waiting for server (attempt ${i + 1})...` });
    }
    return {
      context: ctx,
      status: 'failed',
      errors: ['OData service did not respond'],
      requestDetails: [{ method: 'GET', url, error: `No response after ${maxAttempts} attempts` }]
    };
  }
};

const resolveAuth = (config: CoreConfig): PipelineStep<CoreContext> => ({
  name: 'Resolve authentication',
  run: async ctx => {
    const authToken = await resolveAuthToken(config.server.auth);
    return { context: { ...ctx, authToken }, summary: 'Auth credentials present' };
  }
});

const fetchAndParseMetadata = (config: CoreConfig): PipelineStep<CoreContext> => ({
  name: FETCH_METADATA,
  run: async (ctx, onProgress) => {
    onProgress({ step: FETCH_METADATA, status: 'running', message: 'Fetching $metadata...' });
    const metadataXml = config.metadataPath
      ? await loadMetadataFromFile(config.metadataPath)
      : await fetchMetadata(ctx.serverUrl, ctx.authToken!);

    // Persist raw EDMX next to the report files so CLI users can grep
    // it and the desktop client's "Download Metadata XML" button
    // (job.reports.metadataXml) lights up automatically.
    await persistMetadataXml(ctx.outputPath, metadataXml);

    const metadata = parseMetadataXml(metadataXml);

    // XSD + semantic validation
    const validation = await validateMetadata(metadataXml);
    const validationErrors = collectValidationErrors(validation);

    // The resources to test (Josh, 2026-11-12): the ones the run names, else every resource the server declares that
    // the Data Dictionary defines. "It should be every RESO resource, we can't expect their local ones to be
    // compliant", and a provider may name a subset: "anyone can choose a subset anyway". Before, a run that named none
    // tested six listing resources, and a server serving none of those was asked for nothing.
    const declaredResources = declaredResourcesOf(metadata);
    const ddResources = ctx.resourcesNamed ? undefined : ddResourcesFor(ctx.version);
    const noReference = !ctx.resourcesNamed && ddResources === undefined;
    const isDdResource = (resource: string): boolean => ddResources?.has(resource) ?? false;
    const requested = ctx.resourcesNamed ? ctx.resources : declaredResources.filter(isDdResource);
    const leftOut = ctx.resourcesNamed ? [] : declaredResources.filter(resource => !isDdResource(resource));
    const availableResources = requested.filter(r => getEntityType(metadata, r));
    const missingResources = requested.filter(r => !getEntityType(metadata, r));

    // Eligibility is the server's, whatever the run names: what the metadata declares.
    const lacksCertifyingResource = !declaredResources.some(resource => CERTIFYING_RESOURCES.includes(resource));
    // Full type coverage is read across every resource the server declares (resource-coverage.ts). A type declared only
    // on resources this run will not test cannot be met, so say so now, with how to reach it, rather than after testing.
    // A resource Core does not test (not-tested.ts) is left out on both sides: its types are neither met nor required,
    // since naming it would not reach them.
    const coverageScan =
      availableResources.length > 0
        ? scanResourceCoverage(
            declaredResources
              .filter(resource => !isNotTestedByCore(resource))
              .flatMap(resource => {
                const entityType = getEntityType(metadata, resource);
                return entityType ? [resourceTypesOf(resource, entityType.properties, metadata.enumTypes)] : [];
              }),
            availableResources.filter(resource => !isNotTestedByCore(resource))
          )
        : undefined;
    const coverageUnreachable = coverageScan ? coverageScanReason(coverageScan) : undefined;
    const allErrors = [
      ...validationErrors,
      ...(noReference ? [NO_DD_REFERENCE] : []),
      ...(lacksCertifyingResource ? [NO_CERTIFYING_RESOURCE] : []),
      ...(missingResources.length > 0 ? [`Resources not found in metadata: ${missingResources.join(', ')}`] : []),
      ...(coverageUnreachable ? [coverageUnreachable] : [])
    ];
    const notTestedByCore = availableResources.filter(isNotTestedByCore);
    const selection = `${
      ctx.resourcesNamed
        ? `${availableResources.length}/${requested.length} resources available`
        : `testing the ${availableResources.length} RESO resources it declares${
            leftOut.length > 0 ? `, not ${leftOut.join(', ')}, which the Data Dictionary does not define (name them to test them)` : ''
          }`
    }${notTestedByCore.length > 0 ? `; ${notTestedByCore.join(' and ')} reported as not tested by Web API Core` : ''}`;

    return {
      context: {
        ...ctx,
        metadataXml,
        resources: availableResources,
        metadata,
        declaredResources,
        resourcesNotInMetadata: missingResources,
        ...(coverageScan ? { coverageScan } : {})
      },
      summary: `Parsed metadata: ${metadata.entityTypes.length} entity types, ${selection}. ${formatValidationSummary(validation)}`,
      counts: { entityTypes: metadata.entityTypes.length, resources: availableResources.length },
      ...(allErrors.length > 0 ? { errors: allErrors } : {}),
      ...(!validation.xsdValid || !validation.semanticValid || noReference || lacksCertifyingResource || coverageUnreachable
        ? { status: 'failed' as const }
        : {})
    };
  }
});

/**
 * A resource that could not be sampled or tested is reported as SKIPPED, not failed —
 * the tests couldn't run, so it is inconclusive rather than a compliance failure.
 * Continue-on-error keeps the run going; this keeps the unsampled resource visible in
 * the verdict as a skip rather than being silently dropped.
 */
export const skippedResourceReport = (resource: string, error: unknown): ResourceTestReport => {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    resource,
    params: { resource, keyField: '', keyValue: '', enumMode: 'string', integerValueHigh: 0, skippedTypes: [], sampleComplete: false },
    scenarios: [
      {
        tag: 'resource-skipped',
        name: `${resource} could not be sampled or tested: ${detail}`,
        passed: false,
        skipped: true,
        assertions: [],
        duration: 0
      }
    ],
    coverage: [],
    summary: { total: 1, passed: 0, failed: 0, skipped: 1, optional: { passed: 0, notSupported: 0, notTested: 0 } }
  };
};

/**
 * A resource we never reached because the run's total-timeout budget was already spent —
 * reported as SKIPPED (not failed) with a deadline reason, and flagged so the run's verdict
 * becomes `incomplete`. Distinct from skippedResourceReport, which means "could not sample".
 */
export const deadlineResourceReport = (resource: string): ResourceTestReport => ({
  resource,
  params: { resource, keyField: '', keyValue: '', enumMode: 'string', integerValueHigh: 0, skippedTypes: [], sampleComplete: false },
  scenarios: [
    {
      tag: 'resource-not-tested',
      name: `${resource} not tested – run deadline reached`,
      passed: true,
      skipped: true,
      assertions: [{ passed: true, message: 'Not tested – run deadline reached' }],
      duration: 0
    }
  ],
  coverage: [],
  summary: { total: 1, passed: 0, failed: 0, skipped: 1, optional: { passed: 0, notSupported: 0, notTested: 0 } },
  deadlineReached: true
});

/** The synthetic resource label under which the once-per-provider structural scenarios are reported. */
export const PROVIDER_WIDE_LABEL = 'Service (provider-wide)';

/** A minimal params stub for a report that never sampled (masked / provider-wide). */
const stubParams = (resource: string): ResourceTestReport['params'] => ({
  resource,
  keyField: '',
  keyValue: '',
  enumMode: 'string',
  integerValueHigh: 0,
  skippedTypes: [],
  sampleComplete: false
});

/**
 * A REQUIRED resource (Property/Member/Office/Field/Lookup) that is determinately declared-but-not-served at
 * the top level (Core 2.1.0 carve-out). One clean FAIL — NOT a 40-scenario 404 cascade — and no sampling
 * request was issued. The single failed scenario drives the Core verdict to `failed`; it never sets
 * `deadlineReached`.
 */
export const requiredResourceNotServedReport = (resource: string): ResourceTestReport => ({
  resource,
  params: stubParams(resource),
  scenarios: [
    {
      tag: 'required-resource-not-served',
      name: `${resource} is declared in $metadata but not served as a top-level resource`,
      passed: false,
      skipped: false,
      assertions: [
        {
          passed: false,
          message: `Required resource not served top level – ${resource} is declared in the metadata but is absent from both the service document and the served EntitySets, so it cannot be queried at the top level`
        }
      ],
      duration: 0
    }
  ],
  coverage: [],
  summary: { total: 1, passed: 0, failed: 1, skipped: 0, optional: { passed: 0, notSupported: 0, notTested: 0 } }
});

/**
 * A resource whose EntityType declares no key property.
 *
 * OData requires at least one (a compound key is several), so this is a metadata defect, and the CSDL validator
 * already reports it with the spec citation. Core reads the key from the provider's own `<Key>` and substitutes
 * nothing, so without one there is no way to project the key or address a single entity — and anything requiring
 * a key FAILS rather than running against a fabricated one (Josh, 2026-10-01). Standard or local resource alike.
 * No sample request was issued, so this never sets `deadlineReached`.
 */
export const noKeyDeclaredReport = (resource: string): ResourceTestReport => ({
  resource,
  params: stubParams(resource),
  scenarios: [
    {
      tag: 'no-key-declared',
      name: `${resource} declares no key property in $metadata`,
      passed: false,
      skipped: false,
      assertions: [
        {
          passed: false,
          message: `No key declared – the EntityType for ${resource} defines no key property, which OData requires of every entity type (at least one; a compound key is several). Core certifies against the key in the provider's own <Key> element and never substitutes a conventional name, so every scenario that projects or addresses by the key is untestable here. See the metadata validation report for the CSDL violation and its spec reference.`
        }
      ],
      duration: 0
    }
  ],
  coverage: [],
  summary: { total: 1, passed: 0, failed: 1, skipped: 0, optional: { passed: 0, notSupported: 0, notTested: 0 } }
});

/**
 * A non-required well-known resource (Media, OpenHouse, Showing, …) that is determinately declared-but-
 * served at the top level (Core 2.1.0 carve-out). Reported Not Applicable — a single SKIPPED scenario with a
 * passed:true assertion (the clean-render skip pattern, so it shows as NA, not a failure). No sampling request
 * was issued; it counts 0 failed and never sets `deadlineReached`.
 */
export const notServedNotApplicableReport = (resource: string): ResourceTestReport => ({
  resource,
  params: stubParams(resource),
  scenarios: [
    {
      tag: 'resource-not-applicable',
      name: `${resource} declared but not served at the top level – Not Applicable`,
      passed: true,
      skipped: true,
      assertions: [
        {
          passed: true,
          message: `Not Applicable – ${resource} is declared in the metadata but not served as a top-level resource; per the Core 2.1.0 carve-out this is permitted (it may be available only via $expand)`
        }
      ],
      duration: 0
    }
  ],
  coverage: [],
  summary: { total: 1, passed: 0, failed: 0, skipped: 1, optional: { passed: 0, notSupported: 0, notTested: 0 } }
});

/**
 * A resource Web API Core does not sample or test (web-api-core/not-tested.ts): one SKIPPED scenario with a passed
 * assertion, the clean-render skip pattern, so it reads as not tested and never as a failure. No scenario ran on it, so
 * it counts 0 failed, adds no records and no types, and never sets `deadlineReached`. `checked` names what Core did
 * check, when it checked something.
 */
export const notTestedByCoreReport = (resource: string, checked?: string): ResourceTestReport => ({
  resource,
  params: stubParams(resource),
  scenarios: [
    {
      tag: 'resource-not-tested-by-core',
      name: `${resource} is not tested by Web API Core`,
      passed: true,
      skipped: true,
      assertions: [
        {
          passed: true,
          message: `Not tested by Web API Core – ${notTestedReason(resource) ?? `${resource} is not sampled or tested by Web API Core.`}${checked ? ` ${checked}` : ''}`
        }
      ],
      duration: 0
    }
  ],
  coverage: [],
  summary: { total: 1, passed: 0, failed: 0, skipped: 1, optional: { passed: 0, notSupported: 0, notTested: 0 } }
});

/** What Core checks on a required resource it does not test, once the resource has passed the check. */
const SERVED_WITH_RECORDS = 'It is a required resource, and it is served at the top level with records.';

/** Why a Web API Core run that sampled no records failed, in the words the provider sees. */
export const NO_RESOURCE_RECORDS =
  'No resource returned any records, so no scenario was tested on a record. A system can only be certified on records it serves.';

const CERTIFIED_ON_SERVED = 'A system can only be certified on records it serves.';

/** Why a run that named no resources has none to test when the Data Dictionary reference does not load. */
export const NO_DD_REFERENCE =
  'The Data Dictionary reference could not be loaded, so the RESO resources to test are not known. Name the resources to test.';

/**
 * Core specification Section 3.2: "Web API Servers MUST expose at least one Property, Member, Office, Media, or
 * InternetTracking Data Dictionary resource in order to be certified." That is eligibility, separate from which resources
 * are tested (Josh, 2026-11-12: "the server just MUST have at least one of those resources, but those aren't the only
 * ones we test"). Before every RESO resource was tested by default, the six-resource default happened to stop a server
 * with none of these, by testing nothing; the rule is now checked by name.
 */
export const CERTIFYING_RESOURCES: ReadonlyArray<string> = ['Property', 'Member', 'Office', 'Media', 'InternetTracking'];

/** Why a server with none of the CERTIFYING_RESOURCES cannot be certified, in the words the provider sees. */
export const NO_CERTIFYING_RESOURCE =
  'Web API Core certification requires the server to expose at least one Property, Member, Office, Media or InternetTracking resource (Section 3.2 of the specification), and its metadata declares none. Every RESO resource it declares is still tested.';

/** The resources a server declares at the top level: its EntitySets, else (no EntityContainer) its EntityTypes. */
export const declaredResourcesOf = (metadata: ParsedMetadata): ReadonlyArray<string> =>
  metadata.entitySets && metadata.entitySets.length > 0
    ? metadata.entitySets.map(set => set.name)
    : metadata.entityTypes.map(type => type.name);

/**
 * Why a run sampled no records, naming the cause when it is that nothing could be requested. A run that asked for
 * nothing read before as a server that served nothing ("No resource returned any records"), with the cause left on a
 * step that passed (RESO's own Web API, 2026-11-12).
 */
export const noRecordsReason = (ctx: {
  readonly resources: ReadonlyArray<string>;
  readonly resourcesNamed?: boolean;
  readonly declaredResources?: ReadonlyArray<string>;
  readonly resourcesNotInMetadata?: ReadonlyArray<string>;
}): string => {
  if (ctx.resources.length > 0) return NO_RESOURCE_RECORDS;
  const declared = ctx.declaredResources && ctx.declaredResources.length > 0 ? ctx.declaredResources.join(', ') : 'none';
  return ctx.resourcesNamed
    ? `None of the resources named for this run is in the server's metadata (${(ctx.resourcesNotInMetadata ?? []).join(', ')}), so no records were requested. Resources the metadata declares: ${declared}. ${CERTIFIED_ON_SERVED}`
    : `The server's metadata declares no Data Dictionary resource, so no records were requested. Resources it declares: ${declared}. Name the resources to test. ${CERTIFIED_ON_SERVED}`;
};

/**
 * The Core run verdict from the aggregate counts — the single source of truth for the run's
 * status, used by both the test step and the report writer so they can never diverge.
 *
 * Precedence: a real failure (a failed required scenario OR a failed coverage gate) is
 * DEFINITIVE and outranks an `incomplete` (deadline-truncated) run, which outranks `passed`.
 * Running out of time AFTER observing a real failure does not soften it to "incomplete"; and
 * not-tested work (skipped) is never a failure. Mirrors the pipeline's failed > incomplete > passed.
 */
export const coreVerdict = (args: {
  readonly totalFailed: number;
  readonly coverageFailed: boolean;
  readonly deadlineReached: boolean;
}): 'passed' | 'failed' | 'incomplete' =>
  args.totalFailed > 0 || args.coverageFailed ? 'failed' : args.deadlineReached ? 'incomplete' : 'passed';

/**
 * The report's HEADLINE outcome — coreVerdict plus the "the run did not complete cleanly"
 * signals the testing counts alone can't see, so a certification report never reads as a clean
 * PASS for a run whose process verdict is 'failed':
 *   - `priorStepFailed` — a failed upstream step (service check, metadata validation) that a
 *     non-failFast run continued past;
 *   - `testingAborted` — the testing phase produced no results at all (e.g. a fatal-auth abort
 *     mid-run), so there is nothing to certify.
 * Either forces 'failed'; otherwise the testing verdict stands. A normal run trips neither and
 * behaves exactly as coreVerdict.
 */
export const reportVerdict = (args: {
  readonly priorStepFailed: boolean;
  readonly testingAborted: boolean;
  readonly totalFailed: number;
  readonly coverageFailed: boolean;
  readonly deadlineReached: boolean;
}): 'passed' | 'failed' | 'incomplete' =>
  args.priorStepFailed || args.testingAborted
    ? 'failed'
    : coreVerdict({
        totalFailed: args.totalFailed,
        coverageFailed: args.coverageFailed,
        deadlineReached: args.deadlineReached
      });

const sampleAndTest = (config: CoreConfig): PipelineStep<CoreContext> => ({
  name: RUN_CORE_SCENARIOS,
  run: async (ctx, onProgress) => {
    // Backstop: if metadata never loaded (e.g. a valid but unreachable serviceRootUri — the Fetch metadata
    // step already reported the real failure), fail cleanly instead of parsing `undefined` and surfacing a raw
    // "Cannot read properties of undefined (reading 'toString')" from the XML parser.
    if (!ctx.metadataXml) {
      throw new Error(
        'metadata unavailable – the server did not return a valid $metadata document (see the Fetch metadata failure above); cannot run Core scenarios'
      );
    }
    const metadata = parseMetadataXml(ctx.metadataXml);
    const version = ctx.version;
    // Standard map (DD reference) built once per run — field/value membership for standard-first selection.
    // Parse the operator's field overrides once for the run: config (`coreOptions.fieldOverrides`, which the
    // desktop writes) and the CLI flag land in the same place by the time they reach here.
    const fieldOverrides = parseFieldOverrides(config.fieldOverrides);
    const standardMap = buildStandardMap(version);

    // Lookup Resource validation dependencies, built ONCE per run and shared across resources:
    //   - a cache keyed by LookupName so a LookupName referenced by several fields is fetched/paged once;
    //   - the committee-approved ignore-enumerations predicate (schema-validation-settings.json).
    // The cache resolves a (resource, field) to its provider LookupName off a per-resource registry populated
    // from each resource's sampled `lookupNameByField` as params resolve below — never a module-level global.
    const lookupNamesByResource = new Map<string, Readonly<Record<string, string>>>();
    const lookupCache = createLookupCache({
      lookupNameFor: (resource, field) => lookupNamesByResource.get(resource)?.[field]
    });
    const validationConfig = await loadValidationConfig();
    const isEnumIgnored = (resource: string, field: string): boolean => isEnumerationIgnored(validationConfig, version, resource, field);
    // One resilience session shared across the whole run (see createCertSession for the full
    // rationale): cert retries only 429/503 (twice), records every other response and moves on,
    // with no breaker or pacing and a 15-min per-request timeout. A total run budget bounds the
    // whole run; when it is spent the run stops gracefully and remaining work is marked NOT TESTED
    // (status → incomplete), so a partial report is still written rather than the process being killed.
    const session = createCertSession(config.totalTimeoutMs);
    // Wrap the run's requester so every request emits its URL as a structured progress detail — the CLI shows
    // it (dimmed) as the "currently testing" line. Report-only; the request itself is unchanged.
    const baseRequester = createSessionRequester(session);
    const progressRequester: ODataRequester = {
      request: options => {
        onProgress({
          step: RUN_CORE_SCENARIOS,
          status: 'running',
          message: '',
          detail: { kind: 'core-progress', event: 'request', method: options.method, url: options.url }
        });
        return baseRequester.request(options);
      }
    };
    // Capture is off unless a directory was asked for. It writes the provider's data to disk, so it
    // is opt-in rather than something a run does by default. A write failure is reported and does
    // not fail the run: instrumentation must not turn a passing certification into a failing one.
    const requester: ODataRequester = config.savePayloadsDir
      ? createCapturingRequester(
          progressRequester,
          async (fileName, contents) => {
            await mkdir(config.savePayloadsDir as string, { recursive: true });
            await writeFile(join(config.savePayloadsDir as string, fileName), contents, 'utf-8');
          },
          (fileName, error) =>
            console.error(`  payload capture: could not write ${fileName} – ${error instanceof Error ? error.message : String(error)}`)
        )
      : progressRequester;

    // Core 2.1.0 $expand is GATING and schema-validates each expanded child item against its target entity
    // type. Build the validator ONCE per run from the provider's metadata report (generated from the EDMX we
    // already fetched — no extra request). Best-effort: report generation OR schema build can throw on wonky
    // metadata; either way the run continues and each $expand nav gates on the 200 response alone (a compliant
    // server never false-fails). 2.0.0 has no $expand scenario, so the validator is only built for 2.1.0.
    const buildExpandValidator = async (): Promise<import('../web-api-core/index.js').ExpandItemValidator | undefined> => {
      try {
        const metadataReport = generateMetadataReport(ctx.metadataXml!, version);
        return await createExpandSchemaValidator({ metadataReport, version });
      } catch (err) {
        onProgress({
          step: RUN_CORE_SCENARIOS,
          status: 'running',
          message: `$expand schema validation unavailable – ${err instanceof Error ? err.message : String(err)}`
        });
        return undefined;
      }
    };
    const expandValidator = isCore21OrLater(version) ? await buildExpandValidator() : undefined;

    // Provider-wide structural pass — run ONCE for the whole provider, BEFORE the per-resource gate, so the
    // metadata + service-document scenarios are always recorded even if every resource ends up masked. The
    // service document doubles as Surface 1 of the serving detection, and the metadata response gives the
    // OData version threaded into each resource's 4.01 gate.
    const provider = await runProviderScenarios(ctx.serverUrl, ctx.authToken!, version, requester);

    // Surface the provider-wide structural pass as its own grid row (it folds into the report below as a
    // prepended synthetic resource). Emit it BEFORE the init seed so it reads first, matching report order,
    // and so the grid's passed/total columns reconcile with the run-header tally.
    const providerSummary = summarizeScenarios(provider.scenarios);
    onProgress({
      step: RUN_CORE_SCENARIOS,
      status: 'running',
      message: `${PROVIDER_WIDE_LABEL}: ${providerSummary.passed} passed, ${providerSummary.failed} failed, ${providerSummary.skipped} skipped`,
      detail: {
        kind: 'core-progress',
        event: 'phase',
        resource: PROVIDER_WIDE_LABEL,
        phase: 'done',
        outcome: providerSummary.failed > 0 ? 'failed' : 'passed',
        counts: providerSummary
      }
    });

    // Seed the interactive per-resource view — every resource starts queued.
    onProgress({
      step: RUN_CORE_SCENARIOS,
      status: 'running',
      message: `Testing ${ctx.resources.length} resource(s)...`,
      detail: { kind: 'core-progress', event: 'init', resources: ctx.resources }
    });

    // Continue-on-error across resources: one bad resource (e.g. a sampling network
    // failure) is captured and the run keeps going, so a walk-away run still yields a
    // full report. A fatal error (auth revoked) stops the run — surfaced below.
    const settled = await runSettled(
      ctx.resources,
      async (resource): Promise<ResourceTestReport> => {
        const entityType = getEntityType(metadata, resource)!;

        // Core 2.1.0 declared-but-not-served carve-out. Decide from the two authoritative surfaces BEFORE
        // sampling — a masked resource issues NO sampling request. `run` (the default on any doubt) falls
        // through to the normal sample-and-test path below.
        const decision = resolveServingDecision({
          resource,
          entityType,
          version,
          servedEntitySets: provider.servedEntitySets,
          declaredEntitySets: metadata.entitySets
        });
        if (decision === 'fail') {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: required resource declared but not served top level – one clean failure`,
            detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'failed', note: 'declared but not served' }
          });
          return requiredResourceNotServedReport(resource);
        }
        if (decision === 'na') {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: declared but not served top level – Not Applicable (may be expansion-only)`,
            detail: {
              kind: 'core-progress',
              event: 'phase',
              resource,
              phase: 'done',
              outcome: 'not-applicable',
              note: 'not served (expansion-only)'
            }
          });
          return notServedNotApplicableReport(resource);
        }

        // EntityEvent and InternetTracking are not sampled or tested by Core (web-api-core/not-tested.ts). A required
        // one (EntityEvent at 2.1.0) must still be served with records: declared but not served failed above with no
        // request, and served empty fails here on one request for one record, as an empty sample would.
        if (isNotTestedByCore(resource)) {
          const notTested = (checked?: string): ResourceTestReport => {
            onProgress({
              step: RUN_CORE_SCENARIOS,
              status: 'running',
              message: `${resource}: not tested by Web API Core`,
              detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'skipped', note: 'not tested by Core' }
            });
            return notTestedByCoreReport(resource, checked);
          };
          if (resolveNoRecordsOutcome(resource, version, false) !== 'fail') return notTested();
          const hasRecords = await hasTopLevelRecord({
            serverUrl: ctx.serverUrl,
            resource,
            entityType,
            authToken: ctx.authToken!,
            requester,
            originatingSystem: { name: config.originatingSystemName, id: config.originatingSystemId }
          }).catch((err: unknown) => {
            if (isDeadlineError(err)) return null;
            throw err;
          });
          if (hasRecords === null) {
            onProgress({
              step: RUN_CORE_SCENARIOS,
              status: 'running',
              message: `${resource}: not tested (ran out of time)`,
              detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'skipped', note: 'ran out of time' }
            });
            return deadlineResourceReport(resource);
          }
          if (resolveNoRecordsOutcome(resource, version, hasRecords) === 'fail') {
            onProgress({
              step: RUN_CORE_SCENARIOS,
              status: 'running',
              message: `${resource}: required resource returned no records at the top level – failure`,
              detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'failed', note: 'no top-level records' }
            });
            return requiredResourceNotServedReport(resource);
          }
          return notTested(SERVED_WITH_RECORDS);
        }

        onProgress({
          step: RUN_CORE_SCENARIOS,
          status: 'running',
          message: `Sampling ${resource}...`,
          detail: { kind: 'core-progress', event: 'phase', resource, phase: 'sampling' }
        });

        const enumModeOverride = ctx.enumMode !== 'auto' ? (ctx.enumMode as import('../web-api-core/sampling.js').EnumMode) : undefined;
        // Sampling issues requests, so it can hit the run deadline; if it does, this resource is
        // "not tested" (ran out of time), NOT "could not sample". A deadline reached mid-scenarios
        // is handled inside runCoreResourceScenarios, which returns a partial report.
        const params = await resolveTestParams(
          ctx.serverUrl,
          resource,
          entityType,
          ctx.authToken!,
          metadata.enumTypes,
          standardMap,
          enumModeOverride,
          requester,
          // Resource-aware OriginatingSystem scope (multi-tenant): resolveTestParams applies it only to
          // resources whose metadata carries the field, and to its own sample fetch. Inert when unset.
          { name: config.originatingSystemName, id: config.originatingSystemId },
          // Field overrides REPLACE the ranked candidates for a slot on this resource. Parsed once per run,
          // inert when the config and the flag both leave it unset.
          fieldOverrides
        ).catch((err: unknown) => {
          if (isDeadlineError(err)) return null;
          throw err;
        });
        if (params === null) {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: not tested (ran out of time)`,
            detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'skipped', note: 'ran out of time' }
          });
          return deadlineResourceReport(resource);
        }

        // No key in the EntityType: a metadata defect that makes every key-projecting and key-addressing scenario
        // untestable, so the resource FAILS rather than running against a substituted key. Checked before
        // availability because no sample request was issued for it.
        if (params.skippedTypes.includes(NO_KEY_DECLARED)) {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: EntityType declares no key property – failure`,
            detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'failed', note: 'no key declared' }
          });
          return noKeyDeclaredReport(resource);
        }

        // Runtime top-level availability — the "Media rule". If the sample page came back with no records, this
        // resource isn't queryable at the top level whatever its EntitySet declared. A non-required resource is
        // Not Applicable (carried by $expand); a REQUIRED one fails (an empty required resource can't certify).
        // Records present → 'run', and the normal sample-and-test path below continues.
        const availability = resolveNoRecordsOutcome(resource, version, !params.skippedTypes.includes(NO_RECORDS_SAMPLED));
        if (availability === 'fail') {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: required resource returned no records at the top level – failure`,
            detail: { kind: 'core-progress', event: 'phase', resource, phase: 'done', outcome: 'failed', note: 'no top-level records' }
          });
          return requiredResourceNotServedReport(resource);
        }
        if (availability === 'na') {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: no records at the top level – Not Applicable (carried by $expand)`,
            detail: {
              kind: 'core-progress',
              event: 'phase',
              resource,
              phase: 'done',
              outcome: 'not-applicable',
              note: 'no top-level records'
            }
          });
          return notServedNotApplicableReport(resource);
        }

        // Register this resource's field → provider LookupName map so the shared cache can resolve
        // (resource, field) → LookupName for the Lookup Resource presence + SLV-validity checks.
        lookupNamesByResource.set(resource, params.lookupNameByField ?? {});

        if (params.skippedTypes.length > 0) {
          onProgress({
            step: RUN_CORE_SCENARIOS,
            status: 'running',
            message: `${resource}: missing types: ${params.skippedTypes.join(', ')} – some scenarios will be skipped`
          });
        }

        onProgress({
          step: RUN_CORE_SCENARIOS,
          status: 'running',
          message: `Testing ${resource}...`,
          detail: { kind: 'core-progress', event: 'phase', resource, phase: 'testing' }
        });

        const report = await runCoreResourceScenarios(
          ctx.serverUrl,
          resource,
          params,
          ctx.authToken!,
          version,
          requester,
          // Provider-wide scenarios already ran once above; thread the detected version for the 4.01 gate, the
          // once-per-run $expand schema validator (undefined at 2.0.0 / if it couldn't be built), and the
          // shared Lookup Resource cache + standard map + ignore predicate.
          {
            excludeProviderWide: true,
            odataVersion: provider.odataVersion,
            ...(expandValidator ? { expandValidator } : {}),
            lookupCache,
            standardMap,
            isEnumerationIgnored: isEnumIgnored
          }
        );

        onProgress({
          step: RUN_CORE_SCENARIOS,
          status: 'running',
          message: `${resource}: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped`,
          detail: {
            kind: 'core-progress',
            event: 'phase',
            resource,
            phase: 'done',
            outcome: report.summary.failed > 0 ? 'failed' : 'passed',
            counts: report.summary
          }
        });

        return report;
      },
      {
        onError: 'continue',
        onOutcome: outcome => {
          if (outcome.status === 'failed') {
            const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            onProgress({
              step: RUN_CORE_SCENARIOS,
              status: 'running',
              message: `${outcome.item}: skipped (could not sample) – ${reason}`,
              detail: {
                kind: 'core-progress',
                event: 'phase',
                resource: outcome.item,
                phase: 'done',
                outcome: 'skipped',
                note: 'could not sample'
              }
            });
          }
        }
      }
    );

    if (settled.stoppedEarly && settled.fatalError !== undefined) {
      throw settled.fatalError; // fatal (e.g. auth revoked) — abort the whole Core run
    }

    // The provider-wide scenarios (metadata + service document) fold into the report as a synthetic
    // provider entry, PREPENDED so they read first and are counted exactly once. They survive an all-masked
    // provider (they ran before the per-resource gate). A failed service document is a real Core failure and
    // is counted here.
    const providerReport: ResourceTestReport = {
      resource: PROVIDER_WIDE_LABEL,
      params: stubParams(PROVIDER_WIDE_LABEL),
      scenarios: provider.scenarios,
      coverage: [],
      summary: providerSummary,
      ...(provider.deadlineReached ? { deadlineReached: true } : {})
    };

    // Preserve resource order; a resource we couldn't sample/test is reported as skipped.
    const resourceReports: ResourceTestReport[] = [
      providerReport,
      ...settled.outcomes.map(
        (outcome): ResourceTestReport =>
          outcome.status === 'ok'
            ? outcome.value
            : skippedResourceReport(outcome.item, outcome.status === 'failed' ? outcome.error : new Error(outcome.reason))
      )
    ];

    // Required scenarios drive the verdict. Optional ("Optional Tests")
    // results are tallied separately and never contribute to `totalFailed`.
    const totalPassed = resourceReports.reduce((sum, r) => sum + r.summary.passed, 0);
    const totalFailed = resourceReports.reduce((sum, r) => sum + r.summary.failed, 0);
    const totalSkipped = resourceReports.reduce((sum, r) => sum + r.summary.skipped, 0);
    const totalScenarios = resourceReports.reduce((sum, r) => sum + r.summary.total, 0);
    const optPassed = resourceReports.reduce((sum, r) => sum + r.summary.optional.passed, 0);
    const optNotSupported = resourceReports.reduce((sum, r) => sum + r.summary.optional.notSupported, 0);
    const optNotTested = resourceReports.reduce((sum, r) => sum + r.summary.optional.notTested, 0);
    const optTotal = optPassed + optNotSupported + optNotTested;
    // Verdict-neutral warning tally (single-enum ne, $expand RRK, later Fast Track / DD 3.0 suggestions) — surfaced,
    // never folded into totalFailed or the verdict.
    const totalWarnings = resourceReports.reduce((sum, r) => sum + (r.summary.warnings ?? 0), 0);

    // Verdict precedence (see coreVerdict): a real failure (scenario or coverage gate) is
    // definitive and outranks an incomplete (deadline-truncated) run, which outranks passed.
    // A run that ran out of time is `incomplete` only if it observed no real failure.
    const deadlineReached = resourceReports.some(r => r.deadlineReached);
    // The records sampled across every resource. At zero nothing was tested on a record, so a run that otherwise
    // completed fails (Josh, 2026-11-04: "no Cert should work with 0 records across the board"). An empty required
    // resource already fails on its own, but a run on optional resources alone could pass on none. A run the deadline
    // cut short stays incomplete, and the certification rule refuses it either way. The report writer reads this
    // step's failure as a failed prior step, so the report and the step still agree.
    const recordsSampled = resourceReports.reduce((sum, r) => sum + (r.params.sampleRecordCount ?? 0), 0);
    const noRecords = recordsSampled === 0 && !deadlineReached;
    // Full type coverage (type-coverage.ts), always required: every type the server has met on some resource tested and
    // its required tests passed. A type the server has nowhere is not required. A run that tested no record measured
    // nothing, and fails on that instead.
    // Types are seen across every element the server declares, standard and local (Josh, 2026-11-12: "but that's across
    // all standard and local elements"; "we must never have seen them"). A resource the run did not test (a local one
    // left out, or one a narrowed run did not name) has no sample, so its declared types can only be named. A resource
    // tested that returned no records is Not Applicable under the serving rules, and adds none.
    const parsedMetadata = ctx.metadata as ParsedMetadata | undefined;
    const testedResources = new Set(resourceReports.map(r => r.resource));
    // A resource Core does not test (not-tested.ts) is not counted here either, whether or not the run listed it.
    const unsampled = parsedMetadata
      ? (ctx.declaredResources ?? [])
          .filter(resource => !testedResources.has(resource) && !isNotTestedByCore(resource))
          .flatMap(resource => {
            const entityType = getEntityType(parsedMetadata, resource);
            return entityType ? [{ resource, declared: declaredTypesOf(entityType.properties, [], parsedMetadata.enumTypes) }] : [];
          })
      : [];
    const coverage = typeCoverageOf(resourceReports, scenariosForVersion(ctx.version), unsampled);
    const { coveredTypes, missingTypes, notDeclared } = coverage;
    const coverageFailed = coverageFails(coverage, recordsSampled > 0);
    const fullCoverage = recordsSampled > 0 && coverage.fullCoverage;
    // What kept full coverage from being met: types declared and not met, and met types with a required test that never
    // passed. Named apart, since a met type is not missing.
    const notMet = coverage.declaredNotMet.map(each => each.type);
    const notPassed = [...new Set(coverage.testsNotPassed.map(each => each.type))];
    const notAchieved = [
      ...(notMet.length > 0 ? [`Missing coverage: ${notMet.join(', ')}`] : []),
      ...(notPassed.length > 0 ? [`required tests that did not pass on: ${notPassed.join(', ')}`] : [])
    ].join('; ');
    const status = noRecords ? ('failed' as const) : coreVerdict({ totalFailed, coverageFailed, deadlineReached });

    // An override that matched no candidate on any resource changed nothing. Say so out loud rather than
    // letting the operator assume the run was overridden: a field only becomes eligible once it has a sampled
    // value, its representation matches a scenario, AND it can discriminate — none of which is obvious from
    // the outside. Three distinct things get said, because they want three different corrections: what landed
    // (and so decided a verdict), what was well-formed but matched nothing, and what was never well-formed.
    const overrideSummary =
      fieldOverrides.entries.length > 0 || fieldOverrides.malformed.length > 0
        ? summarizeFieldOverrides(
            fieldOverrides,
            resourceReports.map(r => r.params.appliedFieldOverrides ?? [])
          )
        : undefined;
    if (overrideSummary?.applied.length) {
      onProgress({
        step: RUN_CORE_SCENARIOS,
        status: 'running',
        message: `Field override applied: ${overrideSummary.applied.join(', ')} – these fields were tested instead of the automatic choice, and a failure on one is a failure of the named field`,
        detail: { kind: 'core-progress', event: 'phase', phase: 'done', outcome: 'passed', note: 'field override applied' }
      });
    }
    if (overrideSummary?.unmatched?.length) {
      onProgress({
        step: RUN_CORE_SCENARIOS,
        status: 'running',
        message: `Field override had no effect: ${overrideSummary.unmatched.join(', ')} – matched no eligible candidate on any resource, so that selection stayed automatic`,
        detail: { kind: 'core-progress', event: 'phase', phase: 'done', outcome: 'skipped', note: 'field override unmatched' }
      });
    }
    if (overrideSummary?.malformed?.length) {
      onProgress({
        step: RUN_CORE_SCENARIOS,
        status: 'running',
        message: `Field override ignored: ${overrideSummary.malformed.join(', ')} – not in Resource.Field form. An override is binding, so it needs an explicit resource; a bare field name is rejected rather than applied to every resource carrying it`,
        detail: { kind: 'core-progress', event: 'phase', phase: 'done', outcome: 'skipped', note: 'field override malformed' }
      });
    }

    // The three messages above are `status: 'running'`, which in DEFAULT render mode lands in a transient
    // activity slot that the next update overwrites (see cli/render.ts) - so they survive only under
    // --verbose. The override state decided WHAT WAS TESTED, so it also goes on the summary line, which
    // persists in every render mode and in a continuous-integration log.
    const overrideMsg = overrideSummary
      ? [
          overrideSummary.applied.length > 0 ? `Field overrides applied: ${overrideSummary.applied.join(', ')}` : '',
          overrideSummary.unmatched?.length ? `overrides matching nothing: ${overrideSummary.unmatched.join(', ')}` : '',
          overrideSummary.malformed?.length ? `overrides ignored as malformed: ${overrideSummary.malformed.join(', ')}` : ''
        ]
          .filter(part => part.length > 0)
          .join('; ')
      : '';

    const coverageMsg =
      recordsSampled === 0
        ? 'Type coverage was not measured: no records were tested'
        : `${fullCoverage ? 'Full type coverage achieved' : notAchieved}${
            notDeclared.length > 0 ? `; not declared by the server, so not required: ${notDeclared.join(', ')}` : ''
          }`;
    const whyNoRecords = noRecords ? noRecordsReason(ctx) : '';
    // The strict mode is gone (type-coverage.ts); a config or flag that still asks for it is told so, never failed.
    const modeMsg = config.fullCoverage ? '. --full-coverage no longer changes anything: full type coverage is always required' : '';
    const scanAdvice = ctx.coverageScan && ctx.coverageScan.unreachable.length > 0 ? coverageScanAdvice(ctx.coverageScan) : undefined;
    const incompleteMsg = deadlineReached ? 'INCOMPLETE – run deadline reached; remaining resources/scenarios not tested. ' : '';

    return {
      context: {
        ...ctx,
        resourceReports,
        coverageMatrix: {
          coveredTypes,
          missingTypes,
          notDeclared,
          fullCoverage,
          declaredNotMet: coverage.declaredNotMet,
          testsNotPassed: coverage.testsNotPassed,
          coverageFailed
        },
        // The OData version the server declared, which the Core report names as the Commander's did.
        ...(provider.odataVersion === undefined ? {} : { odataVersion: provider.odataVersion }),
        // Only when the run was actually overridden, so an automatic report carries no empty key. Reporting the
        // REQUESTED spec alone would be worse than reporting nothing: an override naming a field that never
        // qualified changes nothing, and a report that echoed the request would make that run indistinguishable
        // from one the override actually decided. So requested and applied are reported separately, and what
        // matched nothing anywhere is named outright.
        ...(overrideSummary ? { fieldOverrides: overrideSummary } : {})
      },
      status,
      summary: `${noRecords ? `${whyNoRecords} ` : ''}${incompleteMsg}${totalPassed} passed, ${totalFailed} failed, ${totalSkipped} skipped${totalWarnings > 0 ? `, ${totalWarnings} warning${totalWarnings === 1 ? '' : 's'}` : ''}${optTotal > 0 ? `; optional: ${optPassed} passed, ${optNotSupported} not supported, ${optNotTested} not tested` : ''} (${totalScenarios} scenarios across ${resourceReports.length} resources). ${coverageMsg}${modeMsg}${overrideMsg ? `. ${overrideMsg}` : ''}`,
      counts: {
        total: totalScenarios,
        passed: totalPassed,
        failed: totalFailed,
        skipped: totalSkipped,
        warnings: totalWarnings,
        optionalPassed: optPassed,
        optionalNotSupported: optNotSupported,
        optionalNotTested: optNotTested,
        resources: resourceReports.length,
        [RECORDS_TESTED]: recordsSampled
      },
      ...(coverageFailed || noRecords
        ? {
            errors: [
              ...(noRecords ? [whyNoRecords] : []),
              ...(coverageFailed
                ? [...coverageFailureReasons(coverage), ...(scanAdvice ? [`To reach full type coverage: ${scanAdvice}`] : [])]
                : [])
            ]
          }
        : {})
    };
  }
});

const writeComplianceReports = (config: CoreConfig): PipelineStep<CoreContext> => ({
  name: 'Write reports',
  run: async (ctx, onProgress) => {
    // outputPath is prepped (built + archived + mkdir'd) by
    // runCoreCompliance before the pipeline starts so the fetch step
    // can persist metadata.xml. Reuse it here instead of rebuilding.
    const generators = coreReportGenerators(coerceCoreVersion(config.version), config.server.auth);

    const resourceReports = (ctx.resourceReports as ReadonlyArray<ResourceTestReport>) ?? [];
    const totalFailed = resourceReports.reduce((sum, r) => sum + r.summary.failed, 0);
    // The report's headline outcome must agree with the run's process verdict (and CLI exit
    // code), so it is derived via reportVerdict (see there). It folds the TESTING result
    // (coreVerdict on scenario/coverage/deadline) together with two "the run did not complete
    // cleanly" signals, so a certification report can never read as a clean PASS for a run that
    // actually failed:
    //   - a failed UPSTREAM step (service check, metadata validation) that a non-failFast run
    //     continued past — such a step lands in ctx.pipelineSteps;
    //   - a testing phase that produced NO results at all — e.g. a fatal-auth abort mid-run,
    //     where sampleAndTest threw and never threaded resourceReports onto the context.
    // The coverage gate is a run-level check that never shows up in totalFailed, so it is
    // carried explicitly.
    const deadlineReached = resourceReports.some(r => r.deadlineReached);
    // The scenarios step decided coverage once (coverageFails) and stored it with the matrix, so the report and the step
    // agree by construction rather than by recomputing the same rule here.
    const coverageMatrix = ctx.coverageMatrix as { readonly coverageFailed?: boolean } | undefined;
    const coverageFailed = coverageMatrix?.coverageFailed ?? false;
    const priorSteps = (ctx.pipelineSteps as ReadonlyArray<StepResult>) ?? [];
    const priorStepFailed = priorSteps.some(s => s.status === 'failed');
    const testingAborted = (ctx.resources?.length ?? 0) > 0 && resourceReports.length === 0;

    const steps = (ctx.pipelineSteps as ReadonlyArray<StepResult>) ?? [];
    const pipelineResult = {
      status: reportVerdict({ priorStepFailed, testingAborted, totalFailed, coverageFailed, deadlineReached }),
      endorsement: 'core',
      steps,
      context: ctx,
      // The same pure rule the pipeline applies to its returned result, over the same step list, so
      // the written report and the returned result cannot disagree.
      certification: coreValidForCertification(config)(steps),
      duration: 0
    };

    const written = await writeReports(pipelineResult, generators, ctx.outputPath, onProgress);

    return {
      context: { ...ctx, reports: written },
      summary: `${written.length} reports written`
    };
  }
});

// ── Pipeline Assembly ──

/**
 * Web API Core's own certification rule: every step must have passed.
 *
 * Core needs nothing beyond that, because `coreVerdict` already folds the conditions a step list
 * cannot see — a failed required scenario, a failed coverage gate, a deadline-truncated run — into
 * the scenarios step's own status, and it is deliberately shared by the step and the report writer
 * so the two can never diverge. A failed coverage gate therefore arrives here as a failed step.
 *
 * Core's large skip counts are SCENARIO-level and live in the step's `counts`; the step itself
 * passes. They are not step-level skips and never reach this predicate, so a run reporting
 * "219 passed, 0 failed, 112 skipped" is certifiable, which is correct.
 */
/**
 * Exported so the rule can be tested directly. The alternative is reaching it only through a full
 * pipeline run against a live server, which would leave the rule itself unobserved.
 *
 * The version is the one the run used, resolved the way the run resolves it. Only the latest minor
 * certifies, so a 2.0.0 run is a retest.
 */
export const coreValidForCertification =
  (config: CoreConfig): ValidForCertification =>
  steps =>
    allOf(
      everyStepPassed(steps),
      testedAtLeastOneRecord(steps),
      versionCertifies(whyCoreVersionDoesNotCertify(coerceCoreVersion(config.version)))
    );

/** Create the Web API Core compliance test pipeline. */
export const createCorePipeline = (config: CoreConfig) => {
  return createPipeline<CoreContext>(
    'core',
    [
      resolveAuth(config),
      ...(config.options?.skipHealthCheck ? [] : [serviceCheck]),
      fetchAndParseMetadata(config),
      sampleAndTest(config),
      writeComplianceReports(config)
    ],
    coreValidForCertification(config)
  );
};

/** Run Web API Core compliance tests with a single function call. */
export const runCoreCompliance = async (config: CoreConfig, onProgress?: (progress: import('./types.js').StepProgress) => void) => {
  // Normalize the Core version to its canonical CoreVersion at the SDK boundary. Config sources hand it over as
  // "2.1" as often as "2.1.0", and EVERY version gate downstream (the $expand validator, the serving carve-outs,
  // scenario selection) plus the output-dir path and the report's version stamp read from this one value. A bare
  // cast previously let "2.1" through, silently disabling the 2.1.0 gates. coerceCoreVersion is idempotent, so a
  // caller that already passed a canonical version is unaffected. See core-versions.ts.
  const version = coerceCoreVersion(config.version);
  const normalizedConfig: CoreConfig = { ...config, version };
  const pipeline = createCorePipeline(normalizedConfig);
  // No resources named: the fetch step tests every RESO resource the metadata declares (see fetchAndParseMetadata).
  const resourcesNamed = normalizedConfig.resources !== undefined;
  const outputPath = await prepareOutputDir('web-api-core', version, normalizedConfig);
  const initialContext: CoreContext = {
    serverUrl: normalizedConfig.server.url,
    version,
    enumMode: normalizedConfig.enumMode ?? 'auto',
    resources: normalizedConfig.resources ?? [],
    resourcesNamed,
    outputPath
  };

  return pipeline.run(initialContext, onProgress, { failFast: config.options?.failFast ?? false });
};
