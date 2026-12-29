/**
 * Web API Core test runner.
 *
 * Runs all applicable scenarios for a resource, using the data-driven
 * approach: build query → make request → assert results.
 */

import { type EnumRepresentation, isDeadlineError } from '@reso-standards/reso-client';
import { MetadataFetchError, decodeFlagsValue } from '@reso-standards/reso-metadata-utils';
import {
  type ODataRequester,
  buildResourceUrl,
  exactBody,
  keyLiteralProblem,
  type odataRequest,
  webRequester
} from '../test-runner/index.js';
import { fetchMetadataWithVersion } from '../test-runner/metadata.js';
import {
  type AssertionResult,
  assertCollectionLambda,
  assertEnumMatch,
  assertHasResults,
  assertODataResponse,
  assertScalarComparison,
  assertScalarCompoundOr,
  assertSortOrder,
  assertStringComparison,
  extractCount,
  extractNextLink,
  extractRecords
} from './assertions.js';
import type { DeclaringField } from './declared-types.js';
import { type EmptyContext, type EmptyVerdict, emptyVerdict } from './empty-verdict.js';
import type { EnumCandidate } from './enum-selection.js';
import type { CoreInteger } from './exact-integer.js';
import { type LookupCache, createLookupCache } from './lookup-cache.js';
import { rebaseNextLink } from './next-link.js';
import { buildLookupUrl, buildScenarioQuery, originatingSystemFilterClause, recordDerivedSet } from './queries.js';
import { type TestParams, integerNotSentinelFor } from './sampling.js';
import type { ScalarCandidate } from './scalar-selection.js';
import { type ComparisonOp, type CoreScenario, type ExpandScenario, type FilterScenario, scenariosForVersion } from './scenarios.js';
import { parseServiceDocument } from './serving.js';
import { type StandardMap, buildStandardMap } from './standard-map.js';

/** Result of a single scenario execution. */
export interface ScenarioResult {
  readonly tag: string;
  readonly name: string;
  readonly passed: boolean;
  readonly skipped: boolean;
  /**
   * Why this scenario was skipped, machine-readable. Present whenever `skipped` is true.
   *
   * The reason was always written, but only as English prose inside `assertions` — so nothing could
   * aggregate or filter skips, and a reader had to pattern-match a sentence. On one observed run 73
   * of 76 skips prefixed theirs "Skipped:" and 3 did not, which made those three read as ordinary
   * passing scenarios.
   */
  readonly skipReason?: string;
  /**
   * Why a skip does not count against a type the server has (type-coverage.ts): the test does not apply to this server,
   * the run deadline stopped it, or an earlier failure in the run already fails it. ABSENT on a skip means the test did
   * not pass, so a skip reason added later counts against the server until someone marks it excused on purpose (Josh,
   * 2026-11-12: "if they have that type in at least one field, it's a fail if they don't pass on it").
   */
  readonly skipKind?: SkipKind;
  readonly assertions: ReadonlyArray<AssertionResult>;
  readonly duration: number;
  /** OData request latency in ms (excludes assertion/processing time). */
  readonly requestLatency?: number;
  /** URL that was requested (for diagnostics). */
  readonly requestUrl?: string;
  /** OData-Version header detected from the server's metadata response.
   *  Populated only by the metadata-validation scenario. Used by the main
   *  runner to gate scenarios that require a specific OData minor version
   *  (e.g., the `in` operator requires 4.01). */
  readonly odataVersion?: string;
  /** True when this scenario is an Optional Test: a failure renders
   *  "Not Supported" and never contributes to the Core verdict. Propagated
   *  from the scenario's `optional` flag. */
  readonly optional?: boolean;
  /** True when the request errored (no determinate server response) rather
   *  than an assertion failing. For optional scenarios this maps to
   *  "Not Tested", never "Not Supported". */
  readonly errored?: boolean;
  /** Non-gating advisory notes for this scenario — surfaced in the report JSON but NEVER read by the verdict
   *  logic ({@link summarizeScenarios} / `coreVerdict`) or any pass/fail count. Currently the $expand RRK
   *  expanded-item warning (see {@link expandRrkWarnings}). "Warning now, fail later": it rides alongside a
   *  still-`passed:true` result, so a warning can never flip a compliant server's verdict. */
  readonly warnings?: ReadonlyArray<string>;
}

/** Coverage of a data type category for a resource. */
export interface TypeCoverage {
  readonly type: string;
  readonly field: string | undefined;
  readonly hasData: boolean;
  /** The fields on this resource whose metadata DECLARES the type (declared-types.ts), most populated first. A type
   *  declared on a resource tested is required. Empty when the resource does not declare the type. */
  readonly declaredBy?: ReadonlyArray<DeclaringField>;
}

/** Result of running all scenarios for one resource. */
export interface ResourceTestReport {
  readonly resource: string;
  readonly params: TestParams;
  readonly scenarios: ReadonlyArray<ScenarioResult>;
  readonly coverage: ReadonlyArray<TypeCoverage>;
  readonly summary: CoreSummary;
  /** True when the run's total-timeout budget was spent before this resource finished:
   *  the scenarios (or the whole resource) after that point are reported SKIPPED with a
   *  "run deadline reached" reason, never failed. Drives the run's `incomplete` status. */
  readonly deadlineReached?: boolean;
}

/** The three outcomes an Optional Test can render. */
export type OptionalOutcome = 'Passed' | 'Not Supported' | 'Not Tested';

/** Tally of optional-test outcomes. Never affects the Core verdict. */
export interface OptionalOutcomeCounts {
  readonly passed: number;
  readonly notSupported: number;
  readonly notTested: number;
}

/** Scenario summary. `passed`/`failed`/`skipped` count REQUIRED scenarios
 *  only — they are the verdict surface (`failed > 0` ⇒ Core fail). Optional
 *  ("Optional Tests") results live in their own bucket and never reach the
 *  verdict. `total` counts every scenario, required and optional. */
export interface CoreSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly optional: OptionalOutcomeCounts;
  /** Non-gating warnings surfaced across the scenarios (rides `ScenarioResult.warnings`). Verdict-NEUTRAL —
   *  never added to `failed`, never affects the exit code. Surfaced in the report + CLI for observe-then-flip
   *  checks (e.g. single-enum `ne`) and, later, Fast Track / DD 3.0 suggestions. Optional so the synthetic
   *  summaries (skip / deadline / not-served) need not set it. */
  readonly warnings?: number;
}

/** Derive an Optional Test's outcome. A skipped or errored (indeterminate)
 *  result is "Not Tested" — the test couldn't run, so support is unknown.
 *  A determinate run maps pass→"Passed", fail→"Not Supported". */
export const optionalOutcome = (result: Pick<ScenarioResult, 'passed' | 'skipped' | 'errored'>): OptionalOutcome =>
  result.skipped || result.errored ? 'Not Tested' : result.passed ? 'Passed' : 'Not Supported';

/** Summarize scenario results. The verdict surface (passed/failed/skipped)
 *  counts REQUIRED scenarios only — an optional failure can never make
 *  `failed > 0`. Optional results are tallied separately by outcome. A
 *  scenario with no `optional` flag defaults to required. */
export const summarizeScenarios = (results: ReadonlyArray<ScenarioResult>): CoreSummary => {
  const required = results.filter(r => r.optional !== true);
  const optional = results.filter(r => r.optional === true);
  return {
    total: results.length,
    passed: required.filter(r => r.passed && !r.skipped).length,
    failed: required.filter(r => !r.passed && !r.skipped).length,
    skipped: required.filter(r => r.skipped).length,
    optional: {
      passed: optional.filter(r => optionalOutcome(r) === 'Passed').length,
      notSupported: optional.filter(r => optionalOutcome(r) === 'Not Supported').length,
      notTested: optional.filter(r => optionalOutcome(r) === 'Not Tested').length
    },
    // Verdict-neutral: total warnings across ALL scenarios (required + optional), never folded into failed.
    warnings: results.reduce((n, r) => n + (r.warnings?.length ?? 0), 0)
  };
};

/** The two structural scenarios that describe the PROVIDER, not a resource — `metadata-validation`
 *  ($metadata) and `service-document` (the service root). They are hoisted to run ONCE per provider
 *  (see {@link runProviderScenarios}); the per-resource runner excludes them so they don't re-run N times. */
export const isProviderWideScenario = (scenario: CoreScenario): boolean =>
  scenario.category === 'structural' && (scenario.assertion === 'metadata' || scenario.assertion === 'service-document');

/**
 * The `in` operator (Core 2.1.0) is tested ONLY when the server positively advertises `OData-Version: 4.01`.
 * Fail CLOSED: an `in`-operator scenario is skipped on 4.0 AND on an unknown/undefined version (a missing or
 * unparseable header). Running it otherwise issues a 4.01-only query against a possibly-4.0 server — a
 * misattributed false-fail. Returns true when the scenario must be skipped for the detected version.
 */
export const isInOperatorSkippedForVersion = (scenario: CoreScenario, detectedODataVersion: string | undefined): boolean =>
  scenario.category === 'in-operator' && detectedODataVersion !== '4.01';

/** Build coverage matrix from resolved test params. */
/** Which field represented each sampled type. `field` is the field the ladder STARTS on — the top-ranked,
 *  RESO-first candidate — which is the field certified in the ordinary case. When a server rejects `$filter` on
 *  it, the scenario is certified on an alternate instead, and the field actually queried is the one named in that
 *  scenario's `requestUrl`. The enum slots have always behaved this way; since #315 the scalar slots do too. */
export const buildCoverage = (params: TestParams): ReadonlyArray<TypeCoverage> => {
  const declaredBy = (type: string): ReadonlyArray<DeclaringField> => params.declaredTypes?.find(each => each.type === type)?.fields ?? [];
  return [
    { type: 'integer', field: params.integerField, hasData: params.integerValueLow != null, declaredBy: declaredBy('integer') },
    { type: 'decimal', field: params.decimalField, hasData: params.decimalValueLow != null, declaredBy: declaredBy('decimal') },
    { type: 'date', field: params.dateField, hasData: params.dateValue != null, declaredBy: declaredBy('date') },
    { type: 'timestamp', field: params.timestampField, hasData: params.datetimeValue != null, declaredBy: declaredBy('timestamp') },
    {
      type: 'singleLookup',
      field: params.singleLookupField,
      hasData: params.singleLookupValue != null,
      declaredBy: declaredBy('singleLookup')
    },
    // Two values, as the spec gives a multi-valued enumeration two (Core §3.3): has + and, any() and all() need both.
    {
      type: 'multiLookup',
      field: params.multiLookupField,
      hasData: params.multiLookupValue1 != null && params.multiLookupValue2 != null,
      declaredBy: declaredBy('multiLookup')
    }
  ];
};

// ── Enum-family gating + candidate retry ──

/** The enum-family operator a scenario exercises, or undefined when the scenario isn't enum-family. */
type EnumOp = 'has' | 'eq' | 'ne' | 'in' | 'any' | 'all';

const enumScenarioOp = (scenario: CoreScenario): EnumOp | undefined => {
  switch (scenario.category) {
    case 'enum':
      return scenario.op; // has | eq | ne
    case 'collection':
      return scenario.lambda; // any | all
    case 'string-enum':
      return scenario.op; // eq | ne | any | all
    case 'in-operator':
      return 'in';
    default:
      return undefined;
  }
};

/** Which enumeration representations support an operator (OData 4.01): single→eq/ne/in, flags→has, collection→any/all. */
const opValidForRep = (op: EnumOp, rep: EnumRepresentation): boolean => {
  switch (rep) {
    case 'SINGLE_ENUM':
      // `has` is valid on a single-valued Edm.EnumType too — the Commander tests it (`filter-enum-single-has`,
      // both 2.0.0 and 2.1.0): for a non-flags enum a value has exactly its own flag, so `Field has 'X'` behaves
      // like `Field eq 'X'`. NOT for SINGLE_STRING — `has` is the enum-flags operator; string enums use eq/ne
      // (there is no `filter-string-enum-single-has`).
      return op === 'eq' || op === 'ne' || op === 'in' || op === 'has';
    case 'SINGLE_STRING':
      return op === 'eq' || op === 'ne' || op === 'in';
    case 'FLAGS_ENUM':
      return op === 'has';
    case 'COLLECTION_ENUM':
    case 'COLLECTION_STRING':
      return op === 'any' || op === 'all';
  }
};

/**
 * The enumeration representation a scenario is authored to certify, from its category (+ enumType). The catalog
 * has DISTINCT scenarios per representation — `filter-enum-single-*` (SINGLE_ENUM) vs `filter-string-enum-single-*`
 * (SINGLE_STRING); `filter-coll-enum-*` (COLLECTION_ENUM) vs `filter-string-enum-multi-*` (COLLECTION_STRING);
 * `filter-enum-multi-*` (FLAGS_ENUM). Pinning each scenario to its own representation is what certifies EACH
 * implementation when a provider carries more than one, and stops a `string-enum` (2.1.0) scenario from certifying
 * an `Edm.EnumType` field — or an `enum` scenario a string field — instead of skipping N/A. `in` is single-valued
 * either way (spec :110), so it targets both single reps.
 */
export const scenarioTargetsRep = (scenario: CoreScenario, rep: EnumRepresentation): boolean => {
  switch (scenario.category) {
    case 'enum':
      return scenario.enumType === 'multi' ? rep === 'FLAGS_ENUM' : rep === 'SINGLE_ENUM';
    case 'collection':
      return rep === 'COLLECTION_ENUM';
    case 'string-enum':
      return scenario.enumType === 'multi' ? rep === 'COLLECTION_STRING' : rep === 'SINGLE_STRING';
    case 'in-operator':
      return rep === 'SINGLE_ENUM' || rep === 'SINGLE_STRING';
    default:
      return true; // non-enum-family scenarios never reach the enum runner
  }
};

/** The single-valued `ne` enum scenario, whose per-record value check is STRICTER than Core 2.0.0's (the
 *  Commander's ne scenario asserts only has-results, no value step — feature :499-506). It's a false-pass fix on
 *  an existing element, so a violation is surfaced as a non-gating WARNING (not a failure) until the WG signs off. */
const isSingleEnumNe = (scenario: CoreScenario): boolean =>
  scenario.category === 'enum' && scenario.enumType === 'single' && scenario.op === 'ne';

/** The candidate slot a scenario draws from, by its fieldParam. */
const scenarioSlot = (scenario: CoreScenario): 'single' | 'multi' =>
  'fieldParam' in scenario && scenario.fieldParam === 'multiLookupField' ? 'multi' : 'single';

/** Substitute a candidate's field + values (+ enum type) into the slot's param names so the query builders
 *  and the data assertion use this candidate. Setting the enumType (even to undefined for a string lookup)
 *  overrides the primary's, so the response decoder matches the candidate actually queried. */
const paramsWithCandidate = (params: TestParams, slot: 'single' | 'multi', c: EnumCandidate): TestParams => {
  const lookupNameByField = { ...params.lookupNameByField, ...(c.lookupName ? { [c.field]: c.lookupName } : {}) };
  return slot === 'multi'
    ? {
        ...params,
        multiLookupField: c.field,
        multiLookupFieldRep: c.representation,
        multiLookupEnumType: c.enumType,
        multiLookupValue1: c.values[0],
        multiLookupValue2: c.values[1],
        multiLookupDistinctCount: c.distinctValueCount,
        multiLookupSubsetValues: c.subsetSampleValues,
        lookupNameByField
      }
    : {
        ...params,
        singleLookupField: c.field,
        singleLookupFieldRep: c.representation,
        singleLookupEnumType: c.enumType,
        singleLookupValue: c.values[0],
        singleLookupValue2: c.values[1],
        singleLookupValue3: c.values[2],
        singleLookupDistinctCount: c.distinctValueCount,
        lookupNameByField
      };
};

/** The skips that do not count against a type the server has. See ScenarioResult.skipKind. */
export type SkipKind = 'not-applicable' | 'deadline' | 'dependency';

/** A skipped-scenario result with a diagnostic. A skip never counts toward pass/fail. */
const skipResult = (scenario: CoreScenario, start: number, message: string, skipKind?: SkipKind): ScenarioResult => ({
  tag: scenario.tag,
  name: scenario.name,
  // A skip is neither a pass nor a failure. `passed: true` here read as a pass to anything looking
  // at that field, and both tallies already guard on `!skipped`, so this cannot move a verdict.
  passed: false,
  skipped: true,
  skipReason: message,
  ...(skipKind ? { skipKind } : {}),
  assertions: [{ passed: true, message: `Skipped: ${message}` }],
  duration: Date.now() - start
});

/**
 * The reason a scenario carries when the run spent its total-timeout budget before reaching it.
 *
 * Exported because it is the only thing that distinguishes a deadline skip from a can't-sample
 * skip, so the deadline tests select on it. A test that kept its own copy of the text went vacuous
 * the moment the wording changed, and only a non-vacuity guard caught that.
 */
export const DEADLINE_SKIP_REASON = 'Not tested – run deadline reached';

/** A "not tested — run deadline reached" result. Counts as SKIPPED, never failed: the
 *  scenario was never executed because the run spent its total-timeout budget. Distinct
 *  from a can't-sample skip by its reason, so a partial run never misreports a vendor. */
const deadlineSkipResult = (scenario: CoreScenario): ScenarioResult => ({
  tag: scenario.tag,
  name: scenario.name,
  passed: false,
  skipped: true,
  skipReason: DEADLINE_SKIP_REASON,
  skipKind: 'deadline',
  assertions: [{ passed: true, message: DEADLINE_SKIP_REASON }],
  duration: 0,
  optional: scenario.optional
});

/** The comparison operator whose predicate is the logical negation of `op`. A `negated` scenario wraps its
 *  filter in `not(...)`, so the records it returns satisfy the COMPLEMENT of `field op value` — e.g. the
 *  `-1` sentinel `not(field le -1)` returns records where `field gt -1`. The data assertion must check that
 *  complement, not `op` itself, or it would false-fail every returned record. */
export const complementOp = (op: ComparisonOp): ComparisonOp =>
  (({ eq: 'ne', ne: 'eq', gt: 'le', le: 'gt', ge: 'lt', lt: 'ge' }) as const)[op];

/** Build the {@link EmptyContext} the `ne` empty-verdict consumes: the distinct value count of the field this
 *  scenario actually queried (scalar counts come from sampling; enum counts ride in on the substituted
 *  candidate via `paramsWithCandidate`), plus whether the sample was the complete resource. */
export const emptyContextFor = (scenario: CoreScenario, params: TestParams): EmptyContext => {
  const distinct = ((): number | undefined => {
    if (scenario.category === 'filter') {
      if (scenario.dataType === 'integer') return params.integerDistinctCount;
      if (scenario.dataType === 'decimal') return params.decimalDistinctCount;
      if (scenario.dataType === 'date') return params.dateDistinctCount;
      return params.datetimeDistinctCount; // datetime `gt`; the `now()` scenarios ignore the count (fail-on-empty)
    }
    if (scenario.category === 'enum' || scenario.category === 'string-enum') {
      return scenarioSlot(scenario) === 'multi' ? params.multiLookupDistinctCount : params.singleLookupDistinctCount;
    }
    return undefined;
  })();
  // For `lt/le now()`: what the sampled data says about the field we queried — a hit is mandatory, empty is
  // provably correct, or nothing was compared. Computed at sampling time (`nowFieldPastnessFor`).
  const nowFieldPastness =
    scenario.category === 'filter' && scenario.dataType === 'datetime' && scenario.valueParam === 'now'
      ? params.nowFieldPastness
      : undefined;
  // When the query was built over one record's OWN collection (all() / has-and), an empty result is a
  // DETERMINATE defect (the guaranteeing record must come back), not the legitimate-empty skip — see emptyVerdict.
  const derivedSet = recordDerivedSet(scenario, params) !== undefined;
  return {
    ...(distinct !== undefined && { distinctValueCount: distinct }),
    complete: params.sampleComplete,
    ...(derivedSet && { recordDerivedSet: true }),
    ...(nowFieldPastness !== undefined && { nowFieldPastness })
  };
};

/** Map a 200-empty {@link EmptyVerdict} to the scenario-result flags for the branch. A `fail` and a `pass`
 *  are DETERMINATE (`retryable: false`): a guaranteed-match empty is a real defect that retrying another
 *  field would MASK, and a correct `ne` empty is likewise conclusive. Only `skip` stays retryable. */
export const emptyOutcome = (
  verdict: EmptyVerdict,
  scenario?: CoreScenario
): { readonly passed: boolean; readonly skipped: boolean; readonly retryable: boolean; readonly message: string } => {
  switch (verdict) {
    case 'fail':
      return {
        passed: false,
        skipped: false,
        retryable: false,
        message:
          'Guaranteed-match filter returned 0 records for a value sampled from this field – the operator failed to return a known-present record'
      };
    case 'pass':
      return {
        passed: true,
        skipped: false,
        retryable: false,
        // Two different operators can prove an empty result correct, and the report must not attribute one to the
        // other: `ne` over a single-valued complete resource, and `lt/le now()` over a field whose every sampled
        // value is in the future.
        message:
          scenario?.category === 'filter' && scenario.valueParam === 'now'
            ? `'${scenario.op} now()' correctly returned no records: every sampled value of this field is in the future, across the complete resource`
            : 'ne over a single-valued field across the complete resource correctly returned no other records'
      };
    default:
      return {
        // Not a pass. These three scenarios recorded this message beside a passing HTTP assertion
        // and nothing marking them skipped, so they read as ordinary passes on a real run.
        passed: false,
        skipped: true,
        retryable: true,
        message: 'No records returned – filter executed but no matching data to validate'
      };
  }
};

/** The field carried on each expanded child item that should echo the parent record's primary key. */
const RESOURCE_RECORD_KEY_FIELD = 'ResourceRecordKey';

/**
 * RRK expanded-item warning (WG-approved — transport#22 / RCP-039). In an `$expand` response, each expanded
 * child item's `ResourceRecordKey` SHOULD equal the primary-key value of the PARENT record it was expanded
 * into — e.g. an expanded Media's `ResourceRecordKey` should match the parent Property's `ListingKey`. A
 * mismatch yields a NON-GATING warning ("warning now, fail later"): it instruments a suspected pain point
 * without failing anyone, so it rides on {@link ScenarioResult.warnings} and never touches `passed` or any
 * assertion — a compliant server's verdict can't move because of it.
 *
 * Scope is strictly a PRESENT-BUT-MISMATCHED value. These deliberately produce NO warning:
 *   - the expanded value is absent / empty / not an array (nothing expanded to check);
 *   - a child item with no `ResourceRecordKey` at all (a DIFFERENT concern — absence, not mismatch);
 *   - a parent record with no primary-key value (nothing to compare against).
 * Keys are compared as strings. Returns `[]` for a non-expand scenario or when the field/key can't resolve.
 */
export const expandRrkWarnings = (
  records: ReadonlyArray<Record<string, unknown>>,
  scenario: ExpandScenario,
  params: TestParams
): ReadonlyArray<string> => {
  const expandField = (params as unknown as Record<string, string | undefined>)[scenario.fieldParam];
  const keyField = params.keyField;
  if (!expandField || !keyField) return [];

  return records.flatMap(record => {
    const parentKey = record[keyField];
    if (parentKey == null) return []; // parent has no primary-key value — nothing to compare against
    const expanded = record[expandField];
    if (!Array.isArray(expanded)) return []; // absent / single object / scalar — not a child collection to check
    const items: ReadonlyArray<unknown> = expanded; // narrowed to any[]; re-bind to keep `unknown` element typing
    return items.flatMap(child => {
      if (child == null || typeof child !== 'object') return [];
      const rrk = (child as Record<string, unknown>)[RESOURCE_RECORD_KEY_FIELD];
      if (rrk == null) return []; // no ResourceRecordKey present — absence is out of scope (a different concern)
      return String(rrk) === String(parentKey)
        ? []
        : [
            `Expanded ${expandField} item ${RESOURCE_RECORD_KEY_FIELD} ${JSON.stringify(String(rrk))} does not match the parent ${keyField} ${JSON.stringify(String(parentKey))} it was expanded into – an expanded item's ${RESOURCE_RECORD_KEY_FIELD} should equal the parent record's primary key (RCP-039 / transport#22)`
          ];
    });
  });
};

// ── $expand gating (Core 2.1.0): tested per declared collection nav ──

/** The outcome of schema-validating one expanded child item against its target entity type. */
export interface ExpandItemValidation {
  readonly valid: boolean;
  /** Human-readable validation error messages when invalid; empty when valid. */
  readonly errors: ReadonlyArray<string>;
  /** The validator could not evaluate this item (its target type has no schema definition, or the
   *  resource-specific compile failed). `valid` is false, `errors` is empty, `reason` says why. An
   *  indeterminate item is never counted as valid AND never as a schema failure (#297). */
  readonly indeterminate?: boolean;
  readonly reason?: string;
}

/**
 * Validates an expanded child item against its target entity type's schema. INJECTED by the SDK (built once
 * per run from the provider's metadata report via the legacy JSON-schema validator — see
 * `src/sdk/expand-schema.ts`). The Web API Core runner stays free of the schema machinery — it only calls this
 * interface — so a validator that couldn't be built is simply not passed, and each $expand nav then gates on
 * the 200 response alone (never a false fail).
 */
export interface ExpandItemValidator {
  readonly validate: (item: Record<string, unknown>, targetType: string) => ExpandItemValidation;
}

/** Collect every expanded child OBJECT under `navName` across the sampled parent records. A collection nav
 *  serializes as an array, so a non-array / absent value contributes nothing (there is simply nothing to
 *  validate); null / non-object array elements are dropped (only real items are schema-validated). */
const collectExpandedItems = (records: ReadonlyArray<Record<string, unknown>>, navName: string): ReadonlyArray<Record<string, unknown>> =>
  records.flatMap(record => {
    if (record == null || typeof record !== 'object') return []; // null-safe: a null/non-object parent yields nothing
    const expanded = record[navName];
    return Array.isArray(expanded) ? expanded.filter((x): x is Record<string, unknown> => x != null && typeof x === 'object') : [];
  });

/** Shape-check a PRESENT expanded / navigation-property-path collection VALUE: it MUST be a JSON array (`[]` when
 *  empty, else a Collection of entity objects). Returns an error phrase when malformed — not an array, or an array
 *  carrying a non-entity element (null, a scalar, a nested array) — else null. The objects' SCHEMA validity is
 *  checked separately (validateExpandedItems); this is the shape gate the "must be a Collection of the target
 *  EntityType" rule needs, so a garbage collection (Media:[null], {value:null}) can't pass with zero validation. */
const collectionShapeError = (value: unknown): string | null => {
  if (!Array.isArray(value)) {
    return `value is ${value === null ? 'null' : typeof value}, not a JSON array`;
  }
  const badIdx = value.findIndex(el => el === null || typeof el !== 'object' || Array.isArray(el));
  return badIdx === -1
    ? null
    : `element ${badIdx} is ${value[badIdx] === null ? 'null' : Array.isArray(value[badIdx]) ? 'an array' : typeof value[badIdx]}, not an entity object`;
};

/**
 * Three-way per-item verdict over a set of items (#297): every item evaluated and clean → PASS; any item
 * evaluated and invalid → FAIL naming the first errors (an indeterminate count, if any, rides in the message so
 * it is not lost); no invalid item but at least one the validator could not evaluate → INDETERMINATE (passed for
 * roll-up purposes, flagged so the scenario reports SKIPPED, never "all N valid"). `label` prefixes the message
 * (the inline `$expand` leg or the navigation-property-path leg).
 */
const summarizeItemValidation = (
  items: ReadonlyArray<Record<string, unknown>>,
  targetType: string,
  validator: ExpandItemValidator,
  label: string
): AssertionResult => {
  const verdicts = items.map((item, index) => ({ index, ...validator.validate(item, targetType) }));
  const invalid = verdicts.filter(v => !v.valid && !v.indeterminate);
  const indeterminate = verdicts.filter(v => v.indeterminate);
  const notEvaluated =
    indeterminate.length > 0
      ? ` (${indeterminate.length}/${items.length} not evaluated – ${indeterminate[0].reason ?? 'validator could not evaluate the item'})`
      : '';
  if (invalid.length > 0) {
    const first = invalid[0];
    const detail = first.errors.slice(0, 3).join('; ') || 'schema validation failed';
    return {
      passed: false,
      message: `${label}: ${invalid.length}/${items.length} item(s) schema-invalid against ${targetType} – item ${first.index}: ${detail}${notEvaluated}`
    };
  }
  if (indeterminate.length > 0) {
    return {
      passed: true,
      indeterminate: true,
      message: `${label}: ${indeterminate.length}/${items.length} ${targetType} item(s) not evaluated – ${indeterminate[0].reason ?? 'validator could not evaluate the item'} – not validated (indeterminate)`
    };
  }
  return { passed: true, message: `${label}: all ${items.length} ${targetType} item(s) valid against ${targetType}` };
};

/**
 * Schema-validate every expanded child item under ONE collection nav against its target entity type — the
 * DATA check the $expand gate exists for ("validate the data, not just that a 200 came back"). The verdict is
 * the three-way summary above: a schema-invalid item is a determinate FAIL; an item the validator could not
 * evaluate makes the assertion indeterminate (the scenario reports SKIPPED); no validator for this run or no
 * expanded items ⇒ PASS, since the nav returned 200 and nothing can be determinately faulted.
 */
export const validateExpandedItems = (
  records: ReadonlyArray<Record<string, unknown>>,
  nav: { readonly name: string; readonly targetType: string },
  validator: ExpandItemValidator | undefined
): AssertionResult => {
  if (!validator) {
    return {
      passed: true,
      message: `$expand ${nav.name}: expansion returned 200; schema validation unavailable for this run (no validator built)`
    };
  }
  const items = collectExpandedItems(records, nav.name);
  if (items.length === 0) {
    return { passed: true, message: `$expand ${nav.name}: 200 received; no expanded ${nav.targetType} item to schema-validate` };
  }
  return summarizeItemValidation(items, nav.targetType, validator, `$expand ${nav.name}`);
};

/**
 * Execute the $expand test for ONE declared collection nav (Core 2.1.0, GATING). GET
 * {resource}?$expand={nav}&$top=5, then:
 *   - non-2xx → SKIP (expansion not available to this client, e.g. 403 — an access/permission boundary,
 *     OData 4.01 §11.2.5 "not available … not returned"; NOT a Core failure);
 *   - 200 with an explicit `null` collection value → FAIL (a collection-valued property is a JSON array,
 *     empty at most, never null);
 *   - 200 → schema-validate every expanded child item against `nav.targetType`; a schema-invalid item FAILS;
 *   - a transport/parse error (no determinate server response) → SKIPPED + errored (indeterminate, NOT a
 *     failure) so a network blip can't false-fail a compliant server.
 * The non-gating RRK expanded-item warning rides alongside on `warnings`, computed for this nav's field.
 * Reuses buildExpandUrl by substituting the nav name into `expandField`.
 */
const runOneExpandNav = async (
  serverUrl: string,
  resource: string,
  scenario: ExpandScenario,
  params: TestParams,
  nav: { readonly name: string; readonly targetType: string },
  authToken: string,
  requester: ODataRequester,
  validator: ExpandItemValidator | undefined
): Promise<ScenarioResult> => {
  const start = Date.now();
  const tag = `expand-${nav.name}`;
  const name = `$expand ${nav.name}`;
  const navParams: TestParams = { ...params, expandField: nav.name };
  const query = buildScenarioQuery(serverUrl, resource, scenario, navParams);
  if (!query) {
    // nav.name is always defined, so buildExpandUrl resolves — defensive only: an unbuildable query is
    // UNTESTABLE (a skip), never a failure.
    return skipResult(scenario, start, `could not build the $expand query for ${nav.name}`);
  }
  const assertions: AssertionResult[] = [];
  try {
    const reqStart = Date.now();
    const response = await requester.request({ method: 'GET', url: query.url, authToken });
    const requestLatency = Date.now() - reqStart;
    const responseCheck = assertODataResponse(response, 200);
    // Gate the SKIP on the STATUS, not on assertODataResponse. $expand is OPTIONAL (RESO Core: "providers who
    // support expand"; OData Intermediate conformance does not require it), so a NON-2xx is the spec-conformant
    // "not supported / not authorized / no data" decline (OData §9.3.1 501 Not Implemented; §11.2 unsupported
    // option MUST-fail-and-SHOULD-501; §11.2.5 permissions) → SKIP and report the status, never a determinate
    // FAIL. A 200 whose OData envelope is malformed (missing/invalid OData-Version, null body) ALSO fails
    // responseCheck — but that is a served-but-broken response, which we DO fault (below).
    if (response.status < 200 || response.status >= 300) {
      return {
        tag,
        name,
        passed: false,
        skipped: true,
        skipReason: `$expand ${nav.name}: HTTP ${response.status} – expansion not supported / not accessible for this client (optional per RESO Core; OData §9.3.1/§11.2)`,
        assertions: [
          {
            passed: true,
            message: `$expand ${nav.name}: HTTP ${response.status} – expansion not supported / not accessible for this client (optional per RESO Core; OData §9.3.1/§11.2); skipped, status reported`
          }
        ],
        duration: Date.now() - start,
        requestLatency,
        requestUrl: query.url
      };
    }
    assertions.push(responseCheck);
    if (!responseCheck.passed) {
      // Status IS 200 but the OData envelope is malformed (missing/invalid OData-Version, null body) — a
      // served-but-broken expansion response ("we saw it, tested it, it outright fails") → determinate FAIL.
      return { tag, name, passed: false, skipped: false, assertions, duration: Date.now() - start, requestLatency, requestUrl: query.url };
    }
    // Null/non-object parent entries (a malformed `{value:[null]}` base collection) are filtered out once here so
    // NO downstream access (`nav.name in r`, `r[keyField]`, collectExpandedItems) can throw on a null record — a
    // served-but-broken parent list must never surface as an indeterminate transport-error skip.
    const records = extractRecords(response.body).filter((r): r is Record<string, unknown> => r != null && typeof r === 'object');
    // A 2xx expansion MUST return a JSON array — `[]` when empty, else a Collection of ${nav.targetType} entities
    // (RESO Core). Shape-check every parent's PRESENT nav value: a non-array (null/object/scalar) OR an array
    // carrying a non-entity element is malformed → determinate FAIL. (An ABSENT nav is left to pass — open Q with
    // Josh: must a 2xx expand of an advertised nav carry it as `[]`?) Parent records are null-guarded.
    const shapeErr = records
      .filter((r): r is Record<string, unknown> => r != null && typeof r === 'object' && nav.name in r && r[nav.name] !== undefined)
      .map(r => collectionShapeError(r[nav.name]))
      .find((e): e is string => e !== null);
    if (shapeErr) {
      return {
        tag,
        name,
        passed: false,
        skipped: false,
        assertions: [
          ...assertions,
          {
            passed: false,
            message: `$expand ${nav.name}: expanded collection ${shapeErr} – a 2xx expansion must return an array ([] when empty, else a Collection of ${nav.targetType}); OData 4.01 JSON Format collection representation`
          }
        ],
        duration: Date.now() - start,
        requestLatency,
        requestUrl: query.url
      };
    }
    // The same records with every large integer exact, for the reads of a key: an Edm.Int64 key above 2^53 is
    // compared and requested as the value the server sent. Validation keeps reading `records`.
    const exactParents = extractRecords(exactBody(response)).filter(
      (r): r is Record<string, unknown> => r != null && typeof r === 'object'
    );
    const warnings = expandRrkWarnings(exactParents.length === records.length ? exactParents : records, scenario, navParams);
    if (!validator) {
      // The expanded-item schema validator could not be built for this run (the provider's metadata did not
      // compile into an expand schema). Per-item validation did NOT run → INDETERMINATE: SKIP, never a
      // determinate PASS on the 200 alone (and never a false-fail — an uncompilable-metadata issue is not the
      // expanded data's fault). The non-gating RRK warning still rides alongside.
      return {
        tag,
        name,
        passed: false,
        skipped: true,
        skipReason: `$expand ${nav.name}: 200 received; per-item schema validation unavailable (no validator built)`,
        assertions: [
          ...assertions,
          {
            passed: true,
            message: `$expand ${nav.name}: 200 received; per-item schema validation unavailable (no validator built) – not validated (skipped)`
          }
        ],
        duration: Date.now() - start,
        requestLatency,
        requestUrl: query.url,
        ...(warnings.length > 0 ? { warnings } : {})
      };
    }
    assertions.push(validateExpandedItems(records, nav, validator));

    // Second leg (web-api-core.md:69, §2.5.10.2): collect a parent key from the $expand response and GET the
    // navigation-property-path `/{resource}('{key}')/{nav}`. This reaches an expansion-only target (Media needs
    // no top-level EntitySet) THROUGH the parent key — never a top-level `GET /{target}` — and without re-fetching
    // the (large) parent record (the key is already in the $expand response). Assert 200 + a schema-valid
    // collection of the nav target type. An empty $expand response yields no key → the leg can't run (no data,
    // not a failure).
    // Prefer a "witness" parent whose $expand response returned items, so the has-records leg of the dual is
    // exercised on real data; fall back to the first parent with a key (drives the empty↔empty comparison).
    const parentItemsOf = (r: Record<string, unknown>): ReadonlyArray<unknown> => {
      const value = r[nav.name];
      return Array.isArray(value) ? value.filter(x => x != null && typeof x === 'object') : [];
    };
    const chosenParent =
      records.find(r => r[params.keyField] != null && parentItemsOf(r).length > 0) ?? records.find(r => r[params.keyField] != null);
    if (chosenParent == null) {
      assertions.push({
        passed: true,
        message: `$expand ${nav.name}: no parent key in the $expand response – navigation-property-path leg not exercised (no data)`
      });
    } else {
      const exactParent = exactParents.length === records.length ? exactParents[records.indexOf(chosenParent)] : undefined;
      const parentKey = exactParent?.[params.keyField] ?? chosenParent[params.keyField];
      const expandItemCount = parentItemsOf(chosenParent).length;
      // A paged inline expansion can return an empty page for this parent alongside a `{nav}@odata.nextLink`
      // sibling — related entities exist, just not on this page — so count that as has-records too (OData JSON
      // Format §4.5.5). The same tolerance is applied to the nav-path leg below; without it, an empty-first-page
      // server would false-fail the has-records dual.
      const expandHasRecords = expandItemCount > 0 || chosenParent[`${nav.name}@odata.nextLink`] != null;
      // The parent key is written from its type in the server's metadata: bare when numeric, quoted when a string.
      const navPathUrl = `${buildResourceUrl(serverUrl, resource, String(parentKey), params.keyType)}/${nav.name}`;
      const navResp = await requester.request({ method: 'GET', url: navPathUrl, authToken });
      const navStatus = assertODataResponse(navResp, 200);
      if (navResp.status < 200 || navResp.status >= 300) {
        // Non-2xx nav-property-path GET → the expansion isn't served here (not supported / not accessible / no
        // data); $expand is optional → not faulted, status reported (same rule as the primary leg). This is a
        // "can't access" boundary, not a records comparison.
        assertions.push({
          passed: true,
          message: `Navigation-property-path GET ${resource}('…')/${nav.name} → HTTP ${navResp.status} – not supported / not accessible for this client (OData §9.3.1/§11.2); not faulted, status reported`
        });
      } else if (!navStatus.passed) {
        // A 2xx that is not 200 (e.g. 204 No Content) is the wrong code for a COLLECTION navigation-property-path:
        // OData §11.2.7 requires the collection of related entities, empty ONLY as a 200 empty result set — a
        // collection is never represented as 204 (204 is for a null single-valued nav). Served-but-wrong → FAIL.
        assertions.push({
          passed: false,
          message: `Navigation-property-path GET ${resource}('…')/${nav.name} → HTTP 200 expected but got a malformed/wrong-code response (${navStatus.message}) – a collection navigation-property-path returns 200 with an empty result set when none, never 204 (OData §11.2.7; web-api-core.md §2.5.10.2/§2.6.1)`
        });
      } else {
        // The nav-path collection value MUST be a JSON array of entity objects too (same rule as the inline leg —
        // symmetry: `{value:null}` / a non-array / an array of non-entities is malformed, not a vacuous pass).
        const navShapeErr = collectionShapeError((navResp.body as Record<string, unknown> | null)?.value);
        if (navShapeErr) {
          assertions.push({
            passed: false,
            message: `Navigation-property-path ${nav.name}: collection ${navShapeErr} – a collection navigation-property-path must return a JSON array of ${nav.targetType} entities (web-api-core.md §2.5.10.2)`
          });
        } else {
          const navItems = extractRecords(navResp.body);
          const navHasRecords = navItems.length > 0 || extractNextLink(navResp.body) != null;
          // Data-consistency of the dual (OData §11.2.7): `$expand=X` and `Resource('key')/X` resolve the SAME
          // relationship on the SAME entity, so they MUST agree on whether related entities exist — a collection
          // nav-path is empty ONLY when none are related. If the $expand returned items for this parent but the
          // nav-path is empty (or vice versa), the server contradicts itself on one relationship → determinate FAIL.
          // (Both sides tolerate an empty page + @odata.nextLink as has-records, so paging never false-fails.)
          if (expandHasRecords !== navHasRecords) {
            assertions.push({
              passed: false,
              message: `Navigation-property-path ${nav.name}: $expand=${nav.name} returned ${expandItemCount} item(s) for this ${params.keyField} but ${resource}('…')/${nav.name} returned ${navItems.length} – the $expand and navigation-property-path forms resolve the same relationship and MUST agree on whether related entities exist (OData §11.2.7; web-api-core.md §2.5.10.2)`
            });
          } else {
            assertions.push({
              passed: true,
              message: `Navigation-property-path GET ${resource}('…')/${nav.name} → 200 (${navItems.length} item(s), consistent with $expand)`
            });
            if (navItems.length > 0) {
              assertions.push(summarizeItemValidation(navItems, nav.targetType, validator, `Navigation-property-path ${nav.name}`));
            }
          }
        }
      }
    }

    const allPassed = assertions.every(a => a.passed);
    // An indeterminate assertion (an item the validator could not evaluate) with nothing failed is a SKIP for the
    // scenario — the honest indeterminate outcome, never a determinate PASS on the 200 alone (#297). Both legs
    // still ran, so a determinate failure anywhere still fails.
    const indeterminate = allPassed && assertions.some(a => a.indeterminate === true);
    return {
      tag,
      name,
      passed: allPassed,
      skipped: indeterminate,
      assertions,
      duration: Date.now() - start,
      requestLatency,
      requestUrl: query.url,
      ...(warnings.length > 0 ? { warnings } : {})
    };
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    // A transport/parse error is INDETERMINATE (no server response to fault) — SKIPPED + errored, so it never
    // counts as a failure. Correctness rule: a compliant server must never false-fail on our network blip.
    return {
      tag,
      name,
      passed: false,
      skipped: true,
      skipReason: `$expand ${nav.name} errored – ${err instanceof Error ? err.message : String(err)}`,
      errored: true,
      assertions: [
        ...assertions,
        { passed: false, message: `Skipped: $expand ${nav.name} errored – ${err instanceof Error ? err.message : String(err)}` }
      ],
      duration: Date.now() - start,
      requestUrl: query.url
    };
  }
};

/**
 * Fan the single $expand catalog scenario out to one GATING result PER declared collection nav (Core 2.1.0).
 * No collection nav on the resource ⇒ one SKIPPED result (N/A — a resource that declares no nav has nothing to
 * expand and must never fail for it). Each nav is tested independently, so "several navs, one bad" fails
 * exactly that nav and leaves the others passing. A run-deadline propagates to the caller's deadline handling.
 */
export const runExpandNavScenarios = async (
  serverUrl: string,
  resource: string,
  scenario: ExpandScenario,
  params: TestParams,
  authToken: string,
  requester: ODataRequester = webRequester,
  validator?: ExpandItemValidator
): Promise<ReadonlyArray<ScenarioResult>> => {
  const navs = params.expandNavs ?? [];
  if (navs.length === 0) {
    return [skipResult(scenario, Date.now(), 'resource declares no collection navigation property – nothing to expand (N/A)')];
  }
  const results: ScenarioResult[] = [];
  for (const nav of navs) {
    results.push(await runOneExpandNav(serverUrl, resource, scenario, params, nav, authToken, requester, validator));
  }
  return results;
};

/**
 * Execute the standard request→validate→assert flow for one scenario against `params`. Returns the
 * result plus `retryable`: true when the field couldn't be assessed (missing params, non-200, or an
 * inconclusive 200-empty) so the caller may try another candidate; false on a determinate pass/fail
 * (including a guaranteed-match 200-empty, which is a determinate FAIL).
 */
export const executeStandardScenario = async (
  serverUrl: string,
  resource: string,
  scenario: CoreScenario,
  params: TestParams,
  authToken: string,
  start: number,
  requester: ODataRequester = webRequester
): Promise<{ readonly result: ScenarioResult; readonly retryable: boolean; readonly rejected: boolean; readonly accepted: boolean }> => {
  const query = buildScenarioQuery(serverUrl, resource, scenario, params);
  if (!query) {
    // Couldn't build the query (e.g. `in` needs 2+ values, this field had 1) — UNTESTABLE: neither a
    // rejection nor an acceptance, so it must stay neutral to an all-reject verdict.
    return {
      result: skipResult(scenario, start, 'required test parameters not available for this resource'),
      retryable: true,
      rejected: false,
      accepted: false
    };
  }
  const assertions: AssertionResult[] = [];
  try {
    const reqStart = Date.now();
    const response = await requester.request({ method: 'GET', url: query.url, authToken });
    const requestLatency = Date.now() - reqStart;

    const responseCheck = assertODataResponse(response, 200);
    assertions.push(responseCheck);
    if (!responseCheck.passed) {
      // The server REJECTED the operator on this field (non-200). Another field might be filterable; but if
      // EVERY eligible field rejects it and none accepts it, that's a genuine operator gap → the caller fails.
      return {
        result: {
          tag: scenario.tag,
          name: scenario.name,
          passed: false,
          skipped: false,
          assertions,
          duration: Date.now() - start,
          requestLatency,
          requestUrl: query.url
        },
        retryable: true,
        rejected: true,
        accepted: false
      };
    }

    const records = extractRecords(response.body);
    if (records.length === 0) {
      // The server ACCEPTED the operator (200) — that vetoes an all-reject gap → accepted. But whether an
      // empty result is legitimate depends on the operator: emptyVerdict encodes Josh's rule that a value we
      // SAMPLED from the field must come back for a guaranteed-match operator (eq/gt/…/has/any and the `-1`
      // sentinel `not`), so empty there is a determinate FAIL; `ne` over a single-valued COMPLETE resource is
      // a determinate PASS; anything else is inconclusive → keep looking (retry the next candidate).
      const verdict = emptyVerdict(scenario, emptyContextFor(scenario, params));
      const outcome = emptyOutcome(verdict, scenario);
      assertions.push({ passed: verdict !== 'fail', message: outcome.message });
      return {
        result: {
          tag: scenario.tag,
          name: scenario.name,
          passed: outcome.passed,
          skipped: outcome.skipped,
          ...(outcome.skipped ? { skipReason: outcome.message } : {}),
          assertions,
          duration: Date.now() - start,
          requestLatency,
          requestUrl: query.url
        },
        retryable: outcome.retryable,
        rejected: false,
        accepted: true
      };
    }

    // An integer comparison reads the response with every large integer exact, so an Edm.Int64 above 2^53 is
    // compared as the value the server sent. Every other check reads `records`.
    const comparesIntegers = scenario.category === 'filter' && scenario.dataType === 'integer';
    const dataAssertion = assertData(comparesIntegers ? extractRecords(exactBody(response)) : records, scenario, params);
    // Non-gating warnings ride ScenarioResult.warnings — never `passed` / the verdict / the exit code. Sources:
    //  - $expand RRK (WG/RCP-039), computed per nav.
    //  - single-enum `ne`: its per-record value check is stricter than Core 2.0.0 (a false-pass fix on an existing
    //    element), so a violation is surfaced as a WARNING pending WG sign-off, not a failure (observe-then-flip).
    //    Only the non-empty value check converts here; the empty-result path (emptyVerdict, above) matches the
    //    Commander and stays a determinate fail.
    const warnings: string[] = scenario.category === 'expand' ? [...expandRrkWarnings(records, scenario, params)] : [];
    if (dataAssertion) {
      if (isSingleEnumNe(scenario) && !dataAssertion.passed) {
        warnings.push(
          `Single-enumeration ne – stricter than Core 2.0.0; reported as a WARNING pending WG sign-off, not failed: ${dataAssertion.message}`
        );
        assertions.push({
          passed: true,
          message: `Single-enumeration ne: reported for review, not failed (see warnings) – ${dataAssertion.message}`
        });
      } else {
        assertions.push(dataAssertion);
      }
    }
    const allPassed = assertions.every(a => a.passed);
    return {
      result: {
        tag: scenario.tag,
        name: scenario.name,
        passed: allPassed,
        skipped: false,
        assertions,
        duration: Date.now() - start,
        requestLatency,
        requestUrl: query.url,
        ...(warnings.length > 0 ? { warnings } : {})
      },
      retryable: false,
      rejected: false,
      accepted: true
    };
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    // A transport/parse error is indeterminate — UNTESTABLE, neither a rejection nor an acceptance.
    assertions.push({ passed: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` });
    return {
      result: {
        tag: scenario.tag,
        name: scenario.name,
        passed: false,
        skipped: false,
        errored: true,
        assertions,
        duration: Date.now() - start,
        requestUrl: query.url
      },
      retryable: true,
      rejected: false,
      accepted: false
    };
  }
};

/** What walking a candidate ladder observed. `determinate` short-circuits everything else: the first candidate
 *  that produced a real pass/fail IS the verdict. Otherwise the caller decides, from: the first candidate the
 *  server REJECTED (non-200), whether ANY candidate was accepted (a 200 — which vetoes an all-reject operator
 *  gap), and the last accepted-but-inconclusive result (it carries the empty-verdict's own diagnostic). */
interface LadderOutcome {
  readonly determinate?: ScenarioResult;
  readonly firstRejection?: ScenarioResult;
  readonly lastInconclusive?: ScenarioResult;
  readonly anyAccepted: boolean;
}

/**
 * Try each candidate's params in rank order until one yields a determinate result.
 *
 * The bookkeeping is subtle and identical for every ladder (enum and scalar alike), so it lives here once: an
 * early exit on the first determinate pass/fail, the first rejection kept for the all-reject verdict, and
 * `anyAccepted` to veto that verdict when some field DID accept the operator. Callers map the outcome to a
 * verdict themselves, because the right fallback differs per family.
 */
const walkCandidateLadder = async (
  serverUrl: string,
  resource: string,
  scenario: CoreScenario,
  attempts: ReadonlyArray<TestParams>,
  authToken: string,
  start: number,
  requester: ODataRequester
): Promise<LadderOutcome> => {
  // Local mutable accumulators, scoped to this walk and never leaked — the returned outcome is readonly.
  let anyAccepted = false;
  let firstRejection: ScenarioResult | undefined;
  let lastInconclusive: ScenarioResult | undefined;
  for (const attempt of attempts) {
    const { result, retryable, rejected, accepted } = await executeStandardScenario(
      serverUrl,
      resource,
      scenario,
      attempt,
      authToken,
      start,
      requester
    );
    if (!retryable) return { determinate: result, firstRejection, lastInconclusive, anyAccepted: anyAccepted || accepted };
    if (accepted) {
      anyAccepted = true;
      lastInconclusive = result;
    }
    if (rejected) firstRejection ??= result;
  }
  return { firstRejection, lastInconclusive, anyAccepted };
};

/** The scalar slots that carry a RESO-first candidate ladder. `datetime` is absent on purpose: the timestamp
 *  field is NOT ranked by this mechanism — `ModificationTimestamp` is required on every standard resource and is
 *  the only field guaranteed to be <= now, so `selectTimestampField` keeps choosing it (issue #315, per Josh). */
type ScalarSlot = 'integer' | 'decimal' | 'date';

/** Substitute an integer candidate's field + its OWN statistics into the integer slot, so an alternate is never
 *  queried with the primary field's numbers. The not() sentinel is re-derived from this field's raw values. */
const paramsWithIntegerCandidate = (params: TestParams, c: ScalarCandidate<CoreInteger>): TestParams => ({
  ...params,
  integerField: c.field,
  integerValueLow: c.stats.median,
  integerValueMin: c.stats.min,
  integerValueMax: c.stats.max,
  integerDistinctCount: c.stats.distinct,
  integerNotSentinel: integerNotSentinelFor(c.values)
});

/** Substitute a decimal candidate (median serves both the low and the `le` high slot, as in sampling). */
const paramsWithDecimalCandidate = (params: TestParams, c: ScalarCandidate<number>): TestParams => ({
  ...params,
  decimalField: c.field,
  decimalValueLow: c.stats.median,
  decimalValueHigh: c.stats.median,
  decimalValueMin: c.stats.min,
  decimalValueMax: c.stats.max,
  decimalDistinctCount: c.stats.distinct
});

/** Substitute a date candidate. */
const paramsWithDateCandidate = (params: TestParams, c: ScalarCandidate<string>): TestParams => ({
  ...params,
  dateField: c.field,
  dateValue: c.stats.median,
  dateValueMin: c.stats.min,
  dateValueMax: c.stats.max,
  dateDistinctCount: c.stats.distinct
});

/** Scenarios grounded on the sampled timestamp field — every datetime filter and the `$orderby` scenarios that sort
 *  on it. These are where the missing-`ModificationTimestamp` warning belongs, because they are the ones running on a
 *  substitute field. */
const usesTimestampField = (scenario: CoreScenario): boolean =>
  (scenario.category === 'filter' && scenario.dataType === 'datetime') ||
  (scenario.category === 'orderby' && scenario.fieldParam === 'timestampField');

/**
 * Attach the resource's missing-`ModificationTimestamp` warning to the FIRST result that ran on the timestamp field.
 *
 * Once per resource, not once per scenario: eleven scenarios share that field, and `summarizeScenarios` counts
 * warnings, so emitting it per scenario would report one root cause as eleven warnings and misstate the severity.
 * First-in-catalog-order keeps it deterministic. Returns the results unchanged when there is no warning, or when no
 * scenario in the run used the field.
 */
export const withTimestampWarning = (
  results: ReadonlyArray<ScenarioResult>,
  scenarios: ReadonlyArray<CoreScenario>,
  warning: string | undefined
): ReadonlyArray<ScenarioResult> => {
  if (!warning) return results;
  const tags = new Set(scenarios.filter(usesTimestampField).map(sc => sc.tag));
  const at = results.findIndex(r => tags.has(r.tag));
  return at === -1 ? results : results.map((r, i) => (i === at ? { ...r, warnings: [...(r.warnings ?? []), warning] } : r));
};

/** The `now()`-ORDERED datetime scenarios: `lt now()` and `le now()`. These are the only scenarios whose field must
 *  carry a value at or before now — `ne now()` is satisfied by future values too. They run on
 *  `timestampFieldForNow` when the resource has such a field, rather than on the general timestamp slot, which is
 *  free to be a well-populated future-dated field (#315, Josh 2026-10-01). */
const isNowOrderedScenario = (scenario: CoreScenario): boolean =>
  scenario.category === 'filter' &&
  scenario.dataType === 'datetime' &&
  scenario.valueParam === 'now' &&
  (scenario.op === 'lt' || scenario.op === 'le');

/** Swap the general timestamp slot for the past-capable one on a `lt/le now()` scenario. Inert for every other
 *  scenario, and inert when the resource has no datetime field carrying a past value (the empty-verdict then stops
 *  asserting a hit — see `EmptyContext.fieldHasPastValues`). */
const paramsForTimestampScenario = (scenario: CoreScenario, params: TestParams): TestParams =>
  isNowOrderedScenario(scenario) && params.timestampFieldForNow !== undefined
    ? { ...params, timestampField: params.timestampFieldForNow }
    : params;

/** A filter scenario on one of the laddered scalar types — its `dataType` IS the slot, so the two can never
 *  disagree. `datetime` filters are excluded by the type, which is why they keep the single-execution path. */
export type ScalarFilterScenario = FilterScenario & { readonly dataType: ScalarSlot };

/** Does this scenario filter on a laddered scalar type? Narrows, so the caller needs no cast. */
const isScalarFilterScenario = (scenario: CoreScenario): scenario is ScalarFilterScenario =>
  scenario.category === 'filter' && scenario.dataType !== 'datetime';

/** One TestParams per ranked candidate for the scenario's scalar slot, standard-first (see selectScalarCandidates). */
const scalarAttempts = (slot: ScalarSlot, params: TestParams): ReadonlyArray<TestParams> =>
  slot === 'integer'
    ? (params.integerCandidates ?? []).map(c => paramsWithIntegerCandidate(params, c))
    : slot === 'decimal'
      ? (params.decimalCandidates ?? []).map(c => paramsWithDecimalCandidate(params, c))
      : (params.dateCandidates ?? []).map(c => paramsWithDateCandidate(params, c));

/**
 * Run a scalar filter scenario (Integer / Decimal / Date) over its RESO-first candidate ladder — the scalar
 * counterpart of {@link runEnumFamilyScenario}, closing issue #315.
 *
 * Before this, the type was certified on ONE field picked in metadata declaration order, so a server that
 * rejected `$filter` on that field failed every scenario of the type even with other fields available (observed
 * 2026-09-21: a local `Edm.Date` first, a 500, six Date failures). Now the standard fields are tried first and
 * the ladder continues past a rejection.
 *
 * The verdict rules are the scalar path's existing ones, unchanged: a rejection with NO acceptance anywhere is a
 * genuine operator gap → FAIL (a lone candidate that 400s still fails, exactly as before); an acceptance with
 * nothing to assert cannot prove a gap → the empty-verdict's own inconclusive result.
 */
export const runScalarFilterScenario = async (
  serverUrl: string,
  resource: string,
  scenario: ScalarFilterScenario,
  params: TestParams,
  authToken: string,
  start: number,
  requester: ODataRequester = webRequester
): Promise<ScenarioResult> => {
  const slot = scenario.dataType;
  const attempts = scalarAttempts(slot, params);
  if (attempts.length === 0) {
    // No sampled field of this type at all — the pre-existing "can't build the query" skip, reached the same way.
    const { result } = await executeStandardScenario(serverUrl, resource, scenario, params, authToken, start, requester);
    return result;
  }
  const { determinate, firstRejection, lastInconclusive, anyAccepted } = await walkCandidateLadder(
    serverUrl,
    resource,
    scenario,
    attempts,
    authToken,
    start,
    requester
  );
  if (determinate) return determinate;
  if (firstRejection && !anyAccepted) return firstRejection;
  return (
    lastInconclusive ??
    firstRejection ??
    skipResult(scenario, start, `"${scenario.op}" not conclusively testable across ${attempts.length} ${slot} field(s)`)
  );
};

/**
 * Run an enum-family scenario. Candidates are pinned to the scenario's OWN representation ({@link scenarioTargetsRep})
 * intersected with the operator that representation supports ({@link opValidForRep}: flags→has, single→eq/ne/in,
 * collection→any/all). Because the catalog has a distinct scenario per representation, this certifies EACH
 * implementation a provider carries (a both-reps provider gets both its `Collection(EnumType)` and its
 * `Collection(String)` fields exercised) and never lets a `string-enum` scenario land on an `Edm.EnumType` field
 * (or vice-versa). The first eligible candidate that queries cleanly is the verdict; if none is queryable we skip
 * rather than fail on an unlucky pick, and if the provider has no field of this scenario's representation we skip
 * with a reason (N/A — not a failure).
 */
export const runEnumFamilyScenario = async (
  serverUrl: string,
  resource: string,
  scenario: CoreScenario,
  params: TestParams,
  authToken: string,
  start: number,
  op: EnumOp,
  requester: ODataRequester = webRequester
): Promise<ScenarioResult> => {
  const slot = scenarioSlot(scenario);
  const candidates = (slot === 'multi' ? params.multiLookupCandidates : params.singleLookupCandidates) ?? [];
  // Every candidate of the RIGHT operator family, in rank order — try them ALL (early-exit on the first
  // determinate result). We deliberately do not cap: a provider may restrict $filter to a subset of its
  // enum fields (returning 400 on the rest), so a queryable field can sit at any rank; a cap could skip it
  // and — worse — leave us reporting one of the 400s. Ranking is uncorrelated with filterability.
  // A test that takes two values runs only on a field that fills in both; otherwise it goes to the next field (Josh,
  // 2026-11-03), never runs on one value, as FBS's RentIncludes did with `None`.
  const takesTwoValues = 'valueParam2' in scenario && scenario.valueParam2 !== undefined;
  const eligible = candidates.filter(
    c => scenarioTargetsRep(scenario, c.representation) && opValidForRep(op, c.representation) && (!takesTwoValues || c.values.length >= 2)
  );
  if (eligible.length === 0) {
    return skipResult(
      scenario,
      start,
      `no ${slot}-valued enumeration field of this scenario's representation (category '${scenario.category}') supports "${op}" on this server`,
      'not-applicable'
    );
  }

  // Walk the ladder (shared with the scalar path — see walkCandidateLadder): the first determinate pass/fail
  // (incl. a guaranteed-match 200-empty → fail) is the verdict.
  const { determinate, firstRejection, anyAccepted } = await walkCandidateLadder(
    serverUrl,
    resource,
    scenario,
    eligible.map(candidate => paramsWithCandidate(params, slot, candidate)),
    authToken,
    start,
    requester
  );
  if (determinate) return determinate;
  // No determinate result. A rejection with NO acceptance anywhere is a genuine operator gap → FAIL (as the
  // scalar path treats a 400). An untestable candidate (unbuildable query, transport error) is NEUTRAL — it
  // neither proves nor disproves a gap. If a field accepted the operator (200) but had no data to assert, we
  // cannot prove a gap → SKIP.
  return firstRejection && !anyAccepted
    ? firstRejection
    : skipResult(scenario, start, `"${op}" not conclusively testable across ${eligible.length} ${slot}-valued field(s)`);
};

/**
 * Per-run dependencies the Lookup Resource scenario needs, bundled so the plumbing threads ONE param:
 *   - `cache` — the row cache keyed by LookupName, shared across resources so a LookupName referenced by
 *     several fields is fetched (and paged) at most once (the cache-hit win);
 *   - `standardMap` — the DD standard map, for the value-report classification join (field → DD enum via the field's DD type);
 *   - `isEnumerationIgnored` — the committee-approved ignore-enumerations predicate.
 */
export interface LookupResourceContext {
  readonly cache: LookupCache;
  readonly standardMap: StandardMap;
  readonly isEnumerationIgnored: (resource: string, field: string) => boolean;
}

/**
 * PRESENCE assertion for the Lookup Resource scenario. The query filters by LookupName, so the returned rows
 * prove the declared LookupName resolves. Determinate FAIL when NO row came back, or a row carries the WRONG
 * LookupName (the query didn't resolve as declared). Then every provider-sampled value must be published: it
 * PASSES iff the field is on the committee-approved ignore-enumerations list (its unadvertised/local values are
 * permitted) OR the value appears on a cached row under ANY of the three legal wire forms — LookupValue,
 * StandardLookupValue, LegacyODataValue — via {@link LookupCache.has}, which unions all three. This closes the
 * two false-fail holes in the old union: it never counted LegacyODataValue and never consulted the ignore list.
 */
export const lookupResourcePresence = (
  rows: ReadonlyArray<Record<string, unknown>>,
  resource: string,
  field: string,
  expectedLookupName: string,
  sampleValues: ReadonlyArray<string | undefined>,
  cache: LookupCache,
  isEnumerationIgnored: (resource: string, field: string) => boolean
): AssertionResult => {
  if (rows.length === 0) {
    return { passed: false, message: `Lookup Resource returned no rows for LookupName '${expectedLookupName}'` };
  }
  const wrongName = rows.find(r => r.LookupName != null && String(r.LookupName) !== expectedLookupName);
  if (wrongName) {
    return {
      passed: false,
      message: `Lookup Resource returned a row with LookupName=${JSON.stringify(wrongName.LookupName)}, expected '${expectedLookupName}'`
    };
  }
  if (isEnumerationIgnored(resource, field)) {
    return {
      passed: true,
      message: `Lookup Resource '${expectedLookupName}': ${resource}.${field} is on the committee-approved ignore-enumerations list – value presence not enforced`
    };
  }
  const present = sampleValues.filter((v): v is string => typeof v === 'string' && v.length > 0);
  const missing = present.filter(v => !cache.has(resource, field, v));
  if (missing.length > 0) {
    return {
      passed: false,
      message: `Lookup Resource missing sample value(s): ${missing.map(v => `'${v}'`).join(', ')} for LookupName '${expectedLookupName}'`
    };
  }
  return {
    passed: true,
    message: `Lookup Resource validated: LookupName '${expectedLookupName}' with ${present.length} sample value(s) present`
  };
};

/**
 * VALUE REPORT (report-only, NEVER gating). For each cached /Lookup row under this LookupName — unless the
 * field is ignore-listed — classify the declared `StandardLookupValue` as DD-standard (a member of the FIELD'S
 * DD enum, joined via the field's DD type {@link StandardMap.standardValuesForField}, NEVER the provider's
 * arbitrary wire LookupName; fall back to "standard in ANY DD enum" when the field can't be resolved) or LOCAL
 * (a provider extension). Core does NOT gate on enumeration membership: extending an OPEN enum is permitted,
 * and a value that should have been standard but was remapped is caught by the Data Dictionary endorsement,
 * not Core. This assertion always PASSES; it exists to PUBLISH what was found — classified — in the Core report
 * so a reviewer can still spot an off value. For a CLOSED enum (DD `lookupStatus` "Locked with Enumerations")
 * it additionally WARNS that a local value would not pass DD testing, since extending a closed enum is a DD
 * violation — but even then Core reports only, it does not fail.
 */
export const lookupResourceValueReport = (
  rows: ReadonlyArray<Record<string, unknown>>,
  resource: string,
  field: string,
  expectedLookupName: string,
  standardMap: StandardMap,
  isEnumerationIgnored: (resource: string, field: string) => boolean
): AssertionResult => {
  if (isEnumerationIgnored(resource, field)) {
    return {
      passed: true,
      message: `Lookup Resource '${expectedLookupName}': ${resource}.${field} is on the ignore-enumerations list – values not classified`
    };
  }
  // Prefer the precise per-field DD set (joined on the field's DD type); fall back to "any DD enum" only when
  // the field can't be resolved to a DD enum, so an unresolvable field degrades to a laxer classification.
  const perFieldSet = standardMap.standardValuesForField(resource, field);
  const isDdStandard = (slv: string): boolean => (perFieldSet ? perFieldSet.has(slv) : standardMap.isStandardValue(slv));
  const resolved = perFieldSet !== undefined; // the field resolved to a DD enum (vs an unknown / provider-local field)
  const declared = [
    ...new Set(
      rows.flatMap(r => {
        const slv = r.StandardLookupValue;
        return slv != null && String(slv).length > 0 ? [String(slv)] : [];
      })
    )
  ];
  if (declared.length === 0) {
    return {
      passed: true,
      message: `Lookup Resource '${expectedLookupName}': ${resource}.${field} – no StandardLookupValue values to classify`
    };
  }
  const local = declared.filter(slv => !isDdStandard(slv));
  const standardCount = declared.length - local.length;
  if (local.length === 0) {
    return {
      passed: true,
      message: `Lookup Resource '${expectedLookupName}': tested ${resource}.${field} – all ${declared.length} value(s) are DD-standard`
    };
  }
  const examples =
    local
      .slice(0, 5)
      .map(v => `'${v}'`)
      .join(', ') + (local.length > 5 ? `, +${local.length - 5} more` : '');
  if (standardMap.isClosedEnumField(resource, field)) {
    return {
      passed: true,
      message: `Lookup Resource '${expectedLookupName}': tested ${resource}.${field} – ${standardCount} DD-standard, ${local.length} value(s) extending a closed enumeration (${examples}). Reported only – Core does not gate on enumeration membership, but extending a closed enumeration would not pass Data Dictionary testing.`
    };
  }
  // Resolvable non-closed enum → the openness rationale holds; unresolvable/provider-local field → state only
  // what is known (reported, not failed), since the field's enum-ness and openness are unknown.
  const rationale = resolved
    ? 'Local values are permitted for open enumerations; reported for review, not failed.'
    : 'Reported for review, not failed – Core does not gate on enumeration membership.';
  return {
    passed: true,
    message: `Lookup Resource '${expectedLookupName}': tested ${resource}.${field} – ${standardCount} DD-standard, ${local.length} local value(s) (${examples}). ${rationale}`
  };
};

/**
 * Run the Lookup Resource validation scenario. The Lookup Resource (RCP-032/039) is the *string*-enum
 * mechanism, so it validates the STRING lookup forms — `SINGLE_STRING` (single-valued) AND `COLLECTION_STRING`
 * (multi-valued) — whichever the provider declares; the spec supplies both a single- and a multi-valued
 * LookupName + sample values (web-api-core.md :100-101). Enum-typed forms (`SINGLE_ENUM`, `FLAGS_ENUM`,
 * `COLLECTION_ENUM`) have no Lookup Resource → not applicable, so with no string form present the scenario skips.
 * Unlike the generic flow, an empty Lookup Resource is a FAILURE not a skip — the scenario exists to prove each
 * declared LookupName (and its sample values) is present.
 *
 * Each string candidate has its OWN LookupName; every `/Lookup` row for it is fetched (paged all the way through,
 * no cap) and cached by LookupName, so a LookupName referenced by several fields is fetched at most once per run.
 * The presence + value-report assertions are computed off those rows (see the helpers above); the scenario
 * aggregates the assertions across every declared string form and passes iff all resolve.
 *
 * Page size is requested via the OData `Prefer: odata.maxpagesize` header (server-driven / nextLink paging is
 * spec-legit in DD 2.1). Without it a server falls back to a tiny default, turning a large purely-open enum like
 * City into hundreds of round-trips; asking for 1000 collapses that. The server MAY still return fewer (and echo
 * `Preference-Applied`) — the nextLink loop pages correctly either way.
 */
const LOOKUP_MAX_PAGE_SIZE = 1000; // DD 2.x max page size
const LOOKUP_PREFER_HEADER: Readonly<Record<string, string>> = { Prefer: `odata.maxpagesize=${LOOKUP_MAX_PAGE_SIZE}` };

/**
 * Fetch (or reuse from cache) every `/Lookup` row for ONE string-lookup candidate's LookupName and run the two
 * data assertions over them — presence (gating) + the report-only value report. Each string candidate has its
 * OWN LookupName, so each gets its own fetch/cache lookup; {@link runLookupResourceScenario} aggregates the
 * results. Rethrows a deadline error so the run stops gracefully; any other transport error is reported as an
 * errored assertion on THIS candidate (it does not abort the sibling).
 */
const validateStringLookupCandidate = async (
  cand: EnumCandidate,
  serverUrl: string,
  resource: string,
  authToken: string,
  requester: ODataRequester,
  lookupCtx: LookupResourceContext,
  lookupNameByField: Readonly<Record<string, string>> | undefined
): Promise<{
  readonly assertions: ReadonlyArray<AssertionResult>;
  readonly requestUrl: string;
  readonly errored: boolean;
  readonly requestLatency?: number;
}> => {
  const field = cand.field;
  const expectedLookupName = lookupNameByField?.[field] ?? cand.lookupName ?? field;
  // Validate the LOCAL-first sample values — the ones most at risk of being absent from /Lookup — not the
  // standard-first filter values, which would mask an RCP-039 defect (a data value missing from /Lookup).
  const sampleValues = cand.lookupSampleValues;
  const url = buildLookupUrl(serverUrl, expectedLookupName);

  // The data assertions over the (fetched or cached) /Lookup rows — presence (the gating advertising check) and
  // the report-only value report. Both consult the ignore list; presence unions all three value forms via the
  // cache; the value report classifies each row's StandardLookupValue against the field's own DD enum, never gating.
  const validate = (rows: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<AssertionResult> => [
    lookupResourcePresence(rows, resource, field, expectedLookupName, sampleValues, lookupCtx.cache, lookupCtx.isEnumerationIgnored),
    lookupResourceValueReport(rows, resource, field, expectedLookupName, lookupCtx.standardMap, lookupCtx.isEnumerationIgnored)
  ];

  // CACHE HIT: another field already fetched (and 200-verified) every row for this LookupName. Reuse and skip the fetch.
  const cachedRows = lookupCtx.cache.rowsFor(resource, field);
  if (cachedRows) {
    return { assertions: validate(cachedRows), requestUrl: url, errored: false };
  }

  const assertions: AssertionResult[] = [];
  try {
    const reqStart = Date.now();
    const response = await requester.request({ method: 'GET', url, authToken, headers: LOOKUP_PREFER_HEADER });
    const requestLatency = Date.now() - reqStart;
    const responseCheck = assertODataResponse(response, 200);
    assertions.push(responseCheck);
    if (!responseCheck.passed) {
      return { assertions, requestUrl: url, errored: false, requestLatency };
    }
    // Fetch EVERY /Lookup row for this LookupName by paging all the way through, with NO page cap. A published
    // value can sit arbitrarily deep under server-driven paging, and RESO has no value-filter on /Lookup yet
    // (RCP-039 mandates only the LookupName filter), so a fixed cap would false-fail a conformant provider by
    // reporting a present value as missing. The large pull is on-demand and rare (most LookupNames are small).
    const records: Record<string, unknown>[] = [...extractRecords(response.body)];
    let nextLink = extractNextLink(response.body);
    while (nextLink) {
      let pageResp: Awaited<ReturnType<typeof odataRequest>>;
      try {
        pageResp = await requester.request({ method: 'GET', url: rebaseNextLink(nextLink, url), authToken, headers: LOOKUP_PREFER_HEADER });
      } catch (err) {
        if (isDeadlineError(err)) throw err; // out of run budget — stop the whole run, not just paging
        break; // a page fetch failed even after re-basing — validate with the rows we already have, don't hard-error
      }
      if (!assertODataResponse(pageResp, 200).passed) break;
      records.push(...extractRecords(pageResp.body));
      nextLink = extractNextLink(pageResp.body);
    }
    // Cache the fully-paged rows under this LookupName so later fields referencing it skip the fetch. Put BEFORE
    // validating so the presence check's cache.has sees this LookupName's rows.
    lookupCtx.cache.put(expectedLookupName, records);
    assertions.push(...validate(records)); // 0 rows / wrong name / missing values → fail
    return { assertions, requestUrl: url, errored: false, requestLatency };
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    return {
      assertions: [{ passed: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      requestUrl: url,
      errored: true
    };
  }
};

export const runLookupResourceScenario = async (
  serverUrl: string,
  resource: string,
  scenario: CoreScenario,
  params: TestParams,
  authToken: string,
  start: number,
  requester: ODataRequester,
  lookupCtx: LookupResourceContext
): Promise<ScenarioResult> => {
  // The Lookup Resource is the STRING enum mechanism, so only string forms have one: SINGLE_STRING (single-valued)
  // and COLLECTION_STRING (multi-valued). Validate BOTH when present — the spec supplies a single- AND a multi-valued
  // LookupName + sample values (:100-101), and each declared LookupName must resolve. Enum-typed forms (SINGLE_ENUM,
  // FLAGS_ENUM, COLLECTION_ENUM) have no Lookup Resource → not applicable.
  const single = (params.singleLookupCandidates ?? []).find(c => c.representation === 'SINGLE_STRING');
  const multi = (params.multiLookupCandidates ?? []).find(c => c.representation === 'COLLECTION_STRING');
  const targets = [single, multi].filter((c): c is EnumCandidate => c != null);
  if (targets.length === 0) {
    return skipResult(
      scenario,
      start,
      'no string (Lookup Resource) lookup field – enum-typed lookups have no Lookup Resource',
      'not-applicable'
    );
  }

  // Validate each present string form against its own LookupName, sequentially so a LookupName shared across
  // candidates is fetched at most once (the second sees the first's cached rows). The scenario passes iff every
  // candidate's LookupName + sample values resolve.
  const parts: {
    readonly assertions: ReadonlyArray<AssertionResult>;
    readonly requestUrl: string;
    readonly errored: boolean;
    readonly requestLatency?: number;
  }[] = [];
  for (const cand of targets) {
    parts.push(await validateStringLookupCandidate(cand, serverUrl, resource, authToken, requester, lookupCtx, params.lookupNameByField));
  }
  const assertions = parts.flatMap(p => p.assertions);
  const errored = parts.some(p => p.errored);
  // Sum the per-candidate /Lookup fetch latencies (a cache-hit contributes none) so the scenario keeps its
  // requestLatency telemetry. It spans the request(s) this scenario made; it is comparable across providers for
  // the SAME scenario, not between the single- and multi-valued lookup shapes (different request kinds).
  const latencies = parts.map(p => p.requestLatency).filter((l): l is number => l != null);
  const requestLatency = latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) : undefined;
  return {
    tag: scenario.tag,
    name: scenario.name,
    passed: !errored && assertions.every(a => a.passed),
    skipped: false,
    ...(errored ? { errored: true } : {}),
    assertions,
    duration: Date.now() - start,
    requestUrl: parts.map(p => p.requestUrl).join(' , '),
    ...(requestLatency != null ? { requestLatency } : {})
  };
};

/** Run a single scenario and collect all assertion results. */
const runScenario = async (
  serverUrl: string,
  resource: string,
  scenario: CoreScenario,
  params: TestParams,
  authToken: string,
  requester: ODataRequester,
  lookupCtx: LookupResourceContext
): Promise<ScenarioResult> => {
  const start = Date.now();

  // Lookup Resource validation applies only to string (Lookup Resource) lookups.
  if (scenario.category === 'lookup-resource') {
    return runLookupResourceScenario(serverUrl, resource, scenario, params, authToken, start, requester, lookupCtx);
  }

  // Enum-family scenarios gate on the selected field's REAL representation and try candidate fields —
  // replacing the resource-wide enumMode skip. A single enum never gets `has`; a flags enum never `eq`.
  const op = enumScenarioOp(scenario);
  if (op !== undefined) {
    return runEnumFamilyScenario(serverUrl, resource, scenario, params, authToken, start, op, requester);
  }

  // Paging builds its own URLs ($top=1, then a nextLink walk bounded by PAGING_WALK_TOP_BOUND), so it does not route through
  // buildScenarioQuery — dispatch it before the skip-gate so it is never skipped for a "missing query".
  if (scenario.category === 'paging') {
    return runPagingScenario(serverUrl, resource, params, authToken, start, requester);
  }

  // Build query — undefined means required params missing, skip.
  const query = buildScenarioQuery(serverUrl, resource, scenario, params);
  if (!query) {
    return skipResult(scenario, start, 'required test parameters not available for this resource');
  }

  try {
    if (scenario.category === 'structural') {
      return runStructuralScenario(serverUrl, resource, scenario.assertion, query, params, authToken, start, requester);
    }
    if (scenario.category === 'error') {
      const reqStart = Date.now();
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      const requestLatency = Date.now() - reqStart;
      const responseCheck = assertODataResponse(response, scenario.expectedStatus);
      return {
        tag: scenario.tag,
        name: scenario.name,
        passed: responseCheck.passed,
        skipped: false,
        assertions: [responseCheck],
        duration: Date.now() - start,
        requestLatency,
        requestUrl: query.url
      };
    }
    // Scalar filter scenarios (Integer / Decimal / Date) walk their RESO-first candidate ladder, so a server that
    // will not filter on one field no longer fails the whole type (#315). `datetime` is excluded — its field is
    // ModificationTimestamp by requirement, not by ranking.
    if (isScalarFilterScenario(scenario)) {
      return runScalarFilterScenario(serverUrl, resource, scenario, params, authToken, start, requester);
    }
    // Other standard scenarios (orderby / expand / lookup-resource, and the datetime filters): a single execution.
    // `lt/le now()` runs on the past-capable timestamp field; everything else on the general slot.
    const { result } = await executeStandardScenario(
      serverUrl,
      resource,
      scenario,
      paramsForTimestampScenario(scenario, params),
      authToken,
      start,
      requester
    );
    return result;
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    return {
      tag: scenario.tag,
      name: scenario.name,
      passed: false,
      skipped: false,
      errored: true,
      assertions: [{ passed: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      duration: Date.now() - start,
      requestUrl: query.url
    };
  }
};

/** Route to the appropriate data assertion based on scenario category. */
const assertData = (
  records: ReadonlyArray<Record<string, unknown>>,
  scenario: CoreScenario,
  params: TestParams
): AssertionResult | undefined => {
  const resolve = (param: string): string | number | undefined =>
    param === 'now' ? new Date().toISOString() : (params as unknown as Record<string, string | number | undefined>)[param];

  const resolveField = (param: string): string => (params as unknown as Record<string, string>)[param] ?? param;

  // A FLAGS_ENUM field may serialize the response as an integer bitmask (or comma string); decode it back
  // to member names using the field's CSDL enum type so the assertion compares like-for-like. Only flags
  // needs this — a Collection(enum) response is a plain array of names (the array fallback handles it) and
  // a single enum is a scalar. undefined for string lookups (no bitmask form).
  const decodeFor = (fieldParam: string): ((raw: unknown) => ReadonlyArray<string>) | undefined => {
    const isMulti = fieldParam === 'multiLookupField';
    const rep = isMulti ? params.multiLookupFieldRep : params.singleLookupFieldRep;
    const enumType = isMulti ? params.multiLookupEnumType : params.singleLookupEnumType;
    return rep === 'FLAGS_ENUM' && enumType
      ? raw => decodeFlagsValue(enumType, typeof raw === 'string' || typeof raw === 'number' ? raw : undefined)
      : undefined;
  };

  switch (scenario.category) {
    case 'filter': {
      const field = resolveField(scenario.fieldParam);
      const value = resolve(scenario.valueParam);
      if (value == null) return { passed: false, message: `Missing param: ${scenario.valueParam}` };

      if (scenario.compound) {
        const value2 = resolve(scenario.compound.valueParam2);
        if (value2 == null) return { passed: false, message: `Missing param: ${scenario.compound.valueParam2}` };

        // For compound filters, check each record satisfies the combined condition
        const check1 = assertScalarComparison(records, field, scenario.op, value, scenario.dataType);
        const check2 = assertScalarComparison(records, field, scenario.compound.op2, value2, scenario.dataType);

        if (scenario.compound.logical === 'and') {
          return check1.passed && check2.passed
            ? { passed: true, message: 'Compound AND filter satisfied' }
            : { passed: false, message: `Compound AND failed: ${!check1.passed ? check1.message : check2.message}` };
        }
        // OR: each record must satisfy at least ONE condition — a genuine per-record disjunction. NOT
        // `check1.passed || check2.passed`, which is "all records satisfy op1" OR "all satisfy op2" (weaker and
        // wrong). assertScalarCompoundOr fails on any record satisfying neither (null fields skipped, per convention).
        return assertScalarCompoundOr(records, field, scenario.op, value, scenario.compound.op2, value2, scenario.dataType);
      }

      // A negated filter (`not(field op value)`) returns records satisfying the COMPLEMENT of `op`.
      const assertOp = scenario.negated ? complementOp(scenario.op) : scenario.op;
      return assertScalarComparison(records, field, assertOp, value, scenario.dataType);
    }

    case 'orderby':
      return assertSortOrder(records, resolveField(scenario.fieldParam), scenario.direction);

    case 'enum':
      // has-and validates each returned record against the SAME set the query used — the record-derived
      // co-present pair when present (so the guaranteed-match record's collection is what's checked), else the
      // two sampled values. `recordDerivedSet` is the single source of truth (see queries.ts).
      return scenario.enumType === 'single'
        ? assertEnumMatch(
            records,
            resolveField(scenario.fieldParam),
            scenario.op,
            String(resolve(scenario.valueParam)),
            decodeFor(scenario.fieldParam)
          )
        : assertCollectionLambda(
            records,
            resolveField(scenario.fieldParam),
            'has',
            recordDerivedSet(scenario, params) ??
              (scenario.valueParam2
                ? [String(resolve(scenario.valueParam)), String(resolve(scenario.valueParam2))]
                : [String(resolve(scenario.valueParam))]),
            decodeFor(scenario.fieldParam)
          );

    case 'collection':
      return assertCollectionLambda(
        records,
        resolveField(scenario.fieldParam),
        scenario.lambda,
        recordDerivedSet(scenario, params) ?? [String(resolve(scenario.valueParam))],
        decodeFor(scenario.fieldParam)
      );

    case 'string-enum':
      if (scenario.enumType === 'single') {
        return assertStringComparison(
          records,
          resolveField(scenario.fieldParam),
          scenario.op as 'eq' | 'ne',
          String(resolve(scenario.valueParam))
        );
      }
      return assertCollectionLambda(
        records,
        resolveField(scenario.fieldParam),
        scenario.op as 'any' | 'all',
        recordDerivedSet(scenario, params) ??
          (scenario.valueParam2
            ? [String(resolve(scenario.valueParam)), String(resolve(scenario.valueParam2))]
            : [String(resolve(scenario.valueParam))]),
        decodeFor(scenario.fieldParam)
      );

    case 'in-operator': {
      // Validate every returned record's lookup value is in the requested set.
      const field = resolveField(scenario.fieldParam);
      const values = scenario.valueParams
        .map(p => resolve(p))
        .filter((v): v is string | number => v != null && v !== '')
        .map(String);
      if (values.length < 2) {
        return { passed: false, message: `Need at least 2 sample values for 'in' operator; got ${values.length}` };
      }
      const valueSet = new Set(values);
      const failures: string[] = [];
      for (const [i, record] of records.entries()) {
        const actual = record[field];
        if (actual == null) continue;
        if (!valueSet.has(String(actual))) {
          failures.push(`Record ${i}: ${field}=${JSON.stringify(actual)} not in (${values.map(v => `'${v}'`).join(',')})`);
        }
      }
      return failures.length === 0
        ? { passed: true, message: `All ${records.length} records satisfy ${field} in (${values.length} values)` }
        : { passed: false, message: `${failures.length} records failed: ${failures[0]}` };
    }

    case 'string-function': {
      // Optional string function (contains/startswith/endswith). Every
      // returned record must satisfy the predicate against the sample value.
      const strField = resolveField(scenario.fieldParam);
      const strValue = String(resolve(scenario.valueParam) ?? '');
      const func = scenario.func;
      const failures: string[] = [];
      for (const [i, record] of records.entries()) {
        const actual = record[strField];
        if (actual == null) continue;
        const actualStr = String(actual);
        const matches =
          func === 'contains'
            ? actualStr.includes(strValue)
            : func === 'startswith'
              ? actualStr.startsWith(strValue)
              : actualStr.endsWith(strValue);
        if (!matches) {
          failures.push(`Record ${i}: ${strField}=${JSON.stringify(actualStr)} does not satisfy ${func}('${strValue}')`);
        }
      }
      return failures.length === 0
        ? { passed: true, message: `All ${records.length} records satisfy ${func}()` }
        : { passed: false, message: `${failures.length} records failed: ${failures[0]}` };
    }

    // 'lookup-resource' is NOT handled here — runScenario routes it to runLookupResourceScenario, which fetches
    // (and caches) every /Lookup row for the LookupName and reports via lookupResourcePresence (advertising
    // gate) + lookupResourceValueReport (report-only DD-standard/local classification; never gates).

    case 'expand':
      // Reached only via the single-field executeStandardScenario path (kept for the RRK-warning unit tests):
      // it asserts the 200 alone. The MAIN runner routes $expand through runExpandNavScenarios, which tests
      // each declared collection nav and schema-validates every expanded child item against its target type.
      return { passed: true, message: 'Expand response received' };

    default:
      return undefined;
  }
};

// Authoritative source for the $skip unique-pages grounding (OData 4.0 = OASIS errata03).
const ODATA_SKIP_SPEC_URL = 'https://docs.oasis-open.org/odata/odata/v4.0/errata03/';

/**
 * Failure message for the $skip "unique pages" assertion, grounded in the OData stable-ordering requirement so
 * a provider can see WHY consecutive pages must be disjoint (cert_errors_cite_sources). Absent $orderby, OData
 * REQUIRES the service to impose a stable ordering across requests that include $top/$skip — verbatim in BOTH
 * OData 4.0 ($top §11.2.5.3, $skip §11.2.5.4) and 4.01 (§11.2.6.3–.4) — so `$top=5` then `$skip=5` return
 * different records. A stable sort is MANDATORY here: this is the primary-KEY disjointness check, so an overlap
 * is an ordering defect, full stop. The "a server need not guarantee consistent results across requests" caveat
 * applies to ModificationTimestamp paging (pigeonhole ties from bulk updates) — NOT here — so it is deliberately
 * absent from this message. Only ever emitted on the FAILURE path.
 */
export const describeSkipOverlap = (overlap: number): string => {
  const keys = `${overlap} key${overlap === 1 ? '' : 's'}`;
  const verb = overlap === 1 ? 'appears' : 'appear';
  return `$skip overlap: ${keys} ${verb} in both pages – consecutive pages must be disjoint. Absent $orderby, OData REQUIRES the service to impose a stable ordering across requests that include $top/$skip (4.0 §11.2.5.4 [$skip], §11.2.5.3 [$top]; 4.01 §11.2.6.3–.4) – a stable sort is mandatory, so $top=5 then $skip=5 must return different records. See ${ODATA_SKIP_SPEC_URL}`;
};

/** Run structural scenarios (metadata, service-document, fetch-by-key, select, top, skip, count). Exported as a
 *  test seam (like {@link runPagingScenario}) so the $skip stable-ordering / unique-pages path can be exercised
 *  with an injected requester. */
export const runStructuralScenario = async (
  serverUrl: string,
  _resource: string,
  assertion: string,
  query: { readonly url: string; readonly selectFields: ReadonlyArray<string> },
  params: TestParams,
  authToken: string,
  start: number,
  requester: ODataRequester = webRequester
): Promise<ScenarioResult> => {
  const assertions: AssertionResult[] = [];
  const warnings: string[] = []; // non-gating, verdict-neutral (see the $select projection-honored check)
  const tag = assertion;
  const name = assertion;
  let odataVersion: string | undefined;

  try {
    if (assertion === 'metadata') {
      // Delegate the fetch to the SDK so `$format=application/xml` + auth
      // headers + version-detection conventions stay in one place. The
      // SDK throws `MetadataFetchError` on non-2xx; we catch it to map
      // the status / odata-version header onto compliance assertions.
      try {
        const result = await fetchMetadataWithVersion(serverUrl, authToken);
        odataVersion = result.odataVersion;
        assertions.push({ passed: true, message: 'HTTP 200' });
        assertions.push(
          result.odataVersion === '4.0' || result.odataVersion === '4.01'
            ? { passed: true, message: `OData-Version: ${result.odataVersion}` }
            : { passed: false, message: `Missing or invalid OData-Version header: ${result.odataVersion ?? 'none'}` }
        );
        assertions.push(
          result.xml.includes('<edmx:Edmx')
            ? { passed: true, message: 'Valid EDMX metadata' }
            : { passed: false, message: 'Response does not contain EDMX metadata' }
        );
      } catch (err) {
        if (!(err instanceof MetadataFetchError)) throw err;
        assertions.push({ passed: false, message: `Expected HTTP 200, got ${err.status}` });
        odataVersion = err.headers['odata-version'];
        assertions.push(
          odataVersion === '4.0' || odataVersion === '4.01'
            ? { passed: true, message: `OData-Version: ${odataVersion}` }
            : { passed: false, message: `Missing or invalid OData-Version header: ${odataVersion ?? 'none'}` }
        );
        // Body inspection on the failure path would require buffering the
        // response in the SDK — out of scope for this fix. A non-2xx
        // response is almost never well-formed EDMX, so flag the EDMX
        // assertion as failed (consistent with prior behavior on bad
        // status).
        assertions.push({ passed: false, message: 'Response does not contain EDMX metadata' });
      }
    } else if (assertion === 'skip') {
      // Skip test requires two requests and comparing results
      const resp1 = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(resp1, 200));
      const records1 = extractRecords(exactBody(resp1));

      const skipUrl = `${query.url}&$skip=5`;
      const resp2 = await requester.request({ method: 'GET', url: skipUrl, authToken });
      assertions.push(assertODataResponse(resp2, 200));
      const records2 = extractRecords(exactBody(resp2));

      const keys1 = new Set(records1.map(r => String(r[params.keyField])));
      const keys2 = new Set(records2.map(r => String(r[params.keyField])));
      const overlap = [...keys2].filter(k => keys1.has(k));
      assertions.push(
        overlap.length === 0
          ? { passed: true, message: `$skip produced different records (${records1.length} vs ${records2.length})` }
          : { passed: false, message: describeSkipOverlap(overlap.length) }
      );
    } else if (assertion === 'count') {
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(response, 200));
      const count = extractCount(response.body);
      const records = extractRecords(response.body);
      assertions.push(
        count != null && count >= records.length
          ? { passed: true, message: `@odata.count=${count} >= ${records.length} results` }
          : { passed: false, message: `@odata.count=${count ?? 'missing'}, results=${records.length}` }
      );
    } else if (assertion === 'top') {
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(response, 200));
      const records = extractRecords(response.body);
      assertions.push(
        records.length <= 5
          ? { passed: true, message: `$top=5 returned ${records.length} records` }
          : { passed: false, message: `$top=5 returned ${records.length} records (expected <= 5)` }
      );
    } else if (assertion === 'fetch-by-key') {
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(response, 200));
      // The returned key is read from the text the server sent, so a numeric key above 2^53 compares exactly.
      const body = exactBody(response) as Record<string, unknown> | null;
      const returned = body != null && typeof body === 'object' ? body[params.keyField] : undefined;
      // A sampled key that is not a valid literal of the type the metadata gives it was still written as that type.
      const problem = keyLiteralProblem(params.keyField, params.keyValue, params.keyType);
      const note = problem === undefined ? '' : ` (${problem})`;
      assertions.push(
        returned !== undefined && String(returned) === params.keyValue
          ? { passed: true, message: `Key ${params.keyField}=${params.keyValue} returned${note}` }
          : { passed: false, message: `Expected ${params.keyField}=${params.keyValue}, got ${returned}${note}` }
      );
    } else if (assertion === 'select') {
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(response, 200));
      assertions.push(assertHasResults(response.body));
      // The GATE is oracle parity: 200 + has-results, matching the Commander's $select scenario, which asserts
      // only that ≥1 selected field carries data (WebAPIServerCore.java `numFieldsWithData > 0`) — it iterates the
      // select list and never checks for fields OUTSIDE it. So "the server returned a field outside the $select
      // list" (it ignored the projection) is STRICTER THAN the oracle on an existing Core 2.0.0 element: a
      // $select-ignoring server that passed the Commander must NOT newly fail here — and OData 4.01 §11.2.5.1
      // settles it: $select "requests that the service return only the properties … and MAY return additional
      // information", so returning fields outside the list is PERMITTED, not a defect. We therefore do not flag it.
      // An ABSENT projected field is likewise not faulted (content returned "if available", §11.2.5.1).
      const records = extractRecords(response.body);
      const projectedDataFields = query.selectFields.filter(f => f !== params.keyField);
      if (projectedDataFields.length === 0) {
        assertions.push({
          passed: true,
          message: '$select: no non-key field available to project – multi-field projection not exercised on this resource'
        });
      } else {
        const confirmed = projectedDataFields.filter(f => records.some(r => f in r));
        assertions.push({
          passed: true,
          message:
            confirmed.length > 0
              ? `$select: projected fields present (${confirmed.join(', ')}); additional properties permitted (OData 4.01 §11.2.5.1)`
              : '$select: projected data field null/omitted on this page – not a defect (OData 4.01 §11.2.5.1)'
        });
      }
    } else {
      // service-document
      const response = await requester.request({ method: 'GET', url: query.url, authToken });
      assertions.push(assertODataResponse(response, 200));
      assertions.push(assertHasResults(response.body));
    }
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    assertions.push({ passed: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` });
  }

  const allPassed = assertions.every(a => a.passed);
  return {
    tag,
    name,
    passed: allPassed,
    skipped: false,
    assertions,
    duration: Date.now() - start,
    requestUrl: query.url,
    odataVersion,
    ...(warnings.length > 0 ? { warnings } : {})
  };
};

// Server-driven-paging walk (Check B) knobs. Page size is REQUESTED via Prefer: odata.maxpagesize — a SHOULD,
// not a MUST (web-api-core.md:699 "Servers MAY respond with a page size different than the one requested";
// OData 4.01 server-driven paging), so the walk never fails a server for the page size it returns. The $top
// bound IS hard (OData 4.01 §11.2.6.3 "up to but not greater than n"): the walk bounds itself so it reaches an
// end to check termination, and a server that pages past the bound is a $top over-run. $top is kept modest (500,
// paged at 100 → ~5 pages) so it sits under providers' own $top caps: a provider SHOULD cap-and-return an
// over-large $top (indicating Preference-Applied), NOT 400 — informing a provider that 400s on $top is tracked
// separately. The page cap protects against a server that ignores maxpagesize and drips small pages.
const PAGING_WALK_MAX_PAGE_SIZE = 100;
const PAGING_WALK_PREFER_HEADER: Readonly<Record<string, string>> = { Prefer: `odata.maxpagesize=${PAGING_WALK_MAX_PAGE_SIZE}` };
const PAGING_WALK_TOP_BOUND = 500;
const PAGING_WALK_MAX_PAGES = 25;

/** Run server-driven paging scenario (v2.1.0). `walkBound` (default {@link PAGING_WALK_TOP_BOUND}) is the `$top`
 *  cap on the Check-B walk — a test seam so the $top over-run path can be exercised without 2000 rows. */
export const runPagingScenario = async (
  serverUrl: string,
  resource: string,
  params: TestParams,
  authToken: string,
  start: number,
  requester: ODataRequester = webRequester,
  walkBound = PAGING_WALK_TOP_BOUND
): Promise<ScenarioResult> => {
  const assertions: AssertionResult[] = [];
  // The report surfaces whichever request FAILED: a `$top=1` failure must show the `$top=1` GET, not the walk.
  const topOneUrl = `${serverUrl}/${resource}?$top=1&$select=${params.keyField}`; // the normative $top=1 check

  // A `$top=1` request MUST NOT return an `@odata.nextLink`: the single requested record is the complete
  // response to THAT request, so a continuation would return records beyond `$top=1` (web-api-core.md:84;
  // §6 scenario-server-driven-paging MUST NOT; OData 4.01 §11.2.6.3 "up to but not greater than"). This is the
  // single normatively-named Core paging criterion — kept separate from the nextLink walk below. Its assertions
  // are collected locally so the report URL can point at THIS request when it is the one that failed.
  const topOneAssertions: AssertionResult[] = [];
  try {
    const topOne = await requester.request({ method: 'GET', url: topOneUrl, authToken });
    if (topOne.status !== 200) {
      topOneAssertions.push({ passed: false, message: `$top=1 request returned HTTP ${topOne.status} (expected 200)` });
    } else if (extractNextLink(topOne.body)) {
      topOneAssertions.push({
        passed: false,
        message:
          '$top=1 MUST NOT return an @odata.nextLink – the single requested record is the complete response to a $top=1 request; a continuation would exceed $top=1 (web-api-core.md Server-Driven Paging §2.5; OData 4.01 §11.2.6.3).'
      });
    } else {
      topOneAssertions.push({
        passed: true,
        message: '$top=1 returned no @odata.nextLink (correct – the single requested record is the complete set)'
      });
    }
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    topOneAssertions.push({ passed: false, message: `$top=1 request error: ${err instanceof Error ? err.message : String(err)}` });
  }
  assertions.push(...topOneAssertions);
  const topOneFailed = topOneAssertions.some(a => !a.passed);

  // Check B — the forward server-driven-paging walk (web-api-core.md:85/87). Prove the server actually pages a
  // real result set via `@odata.nextLink` (not merely suppressing the nextLink on $top=1 to game Check A), that
  // pages do not repeat records, and that it terminates without exceeding the `$top` bound. Uses the sampled
  // timestamp field's MIN as the `gt` target (a large, always-returning set), OSN/OSID-scoped like every data
  // query. Skipped when there is no timestamp field with ≥2 distinct sampled values (no returning filter to walk).
  const tsField = params.timestampField;
  const gtTarget = params.datetimeValue;
  const canWalk = !!tsField && !!gtTarget && (params.datetimeDistinctCount ?? 0) >= 2;
  const osnClause = originatingSystemFilterClause(params.originatingSystemName, params.originatingSystemId);
  const walkFilter = osnClause ? `(${tsField} gt ${gtTarget}) and ${osnClause}` : `${tsField} gt ${gtTarget}`;
  const walkUrl = canWalk
    ? `${serverUrl}/${resource}?$filter=${encodeURIComponent(walkFilter)}&$orderby=${tsField}&$select=${params.keyField},${tsField}&$top=${walkBound}`
    : undefined;

  if (!walkUrl) {
    assertions.push({
      passed: true,
      message: 'Server-driven paging walk skipped – no timestamp field with ≥2 distinct sampled values to page through'
    });
  } else {
    const seen = new Set<string>();
    let url: string | undefined = walkUrl;
    let pages = 0;
    let total = 0;
    let dup = false;
    let lastHadNext = false;
    let brokePage = false;
    try {
      while (url && pages < PAGING_WALK_MAX_PAGES) {
        const resp = await requester.request({ method: 'GET', url, authToken, headers: PAGING_WALK_PREFER_HEADER });
        if (resp.status !== 200) {
          assertions.push({ passed: false, message: `Server-driven paging walk page ${pages + 1}: HTTP ${resp.status} (expected 200)` });
          brokePage = true;
          break;
        }
        // Keys are read with every large integer exact, so two Edm.Int64 keys above 2^53 are not taken for one.
        const records = extractRecords(exactBody(resp));
        for (const r of records) {
          const k = String(r[params.keyField]);
          if (seen.has(k)) dup = true;
          seen.add(k);
        }
        total += records.length;
        const rawNext = extractNextLink(resp.body);
        lastHadNext = rawNext != null;
        url = rawNext ? rebaseNextLink(rawNext, walkUrl) : undefined; // tolerate a proxy/wrong-host base URL
        pages++;
        if (total >= walkBound) break; // reached the $top bound — the check below decides pass vs over-run
      }
      if (!brokePage) {
        if (dup) {
          assertions.push({
            passed: false,
            message:
              'Server-driven paging: a record key repeated across pages – each page MUST return records not already seen on a previous page (web-api-core.md Server-Driven Paging).'
          });
        } else if (total > walkBound || (total >= walkBound && lastHadNext)) {
          assertions.push({
            passed: false,
            message: `Server-driven paging: server returned ${total} records for $top=${walkBound}${lastHadNext ? ' and still offered an @odata.nextLink' : ''} – must be up to but not greater than $top (OData 4.01 §11.2.6.3).`
          });
        } else if (pages > 1 && !lastHadNext) {
          assertions.push({
            passed: true,
            message: `Server-driven paging: ${pages} pages, ${seen.size} unique records, clean termination (no @odata.nextLink on the final page)`
          });
        } else if (pages === 1 && !lastHadNext) {
          assertions.push({
            passed: true,
            message: `Server-driven paging: whole filtered set returned in one page (${seen.size} records), no @odata.nextLink – valid (page size is the server's choice)`
          });
        } else if (pages >= PAGING_WALK_MAX_PAGES && lastHadNext) {
          assertions.push({
            passed: true,
            message: `Server-driven paging: ${pages} pages walked (page cap), ${seen.size} unique records, no overlap – paging works; the server did not honor the requested page size, so termination was not reached within the cap`
          });
        }
      }
    } catch (err) {
      if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
      assertions.push({ passed: false, message: `Server-driven paging walk error: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  const allPassed = assertions.every(a => a.passed);
  // Point the report at the request that failed: the $top=1 normative check when it failed, else the walk URL
  // (also the URL shown when everything passes); fall back to $top=1 when the walk was skipped.
  const requestUrl = topOneFailed ? topOneUrl : (walkUrl ?? topOneUrl);
  return {
    tag: 'server-driven-paging',
    name: 'Server-driven paging',
    passed: allPassed,
    skipped: false,
    assertions,
    duration: Date.now() - start,
    requestUrl
  };
};

// ── Provider-wide pass ──

/** The outcome of the once-per-provider structural pass. */
export interface ProviderScenariosResult {
  /** The `metadata-validation` + `service-document` scenario results (in that order), to fold into the report. */
  readonly scenarios: ReadonlyArray<ScenarioResult>;
  /** The OData-Version detected from the `$metadata` response — threaded into the per-resource 4.01 gate. */
  readonly odataVersion: string | undefined;
  /** Served top-level EntitySet names from a TRUSTWORTHY service document, else undefined (INDETERMINATE).
   *  Surface 1 of the serving detection. */
  readonly servedEntitySets: ReadonlySet<string> | undefined;
  /** True when the run's total-timeout budget was spent during the provider pass. */
  readonly deadlineReached: boolean;
}

/** A minimal params stub for the provider-wide structural scenarios (they ignore per-resource params). */
const providerParamsStub: TestParams = {
  resource: '',
  keyField: '',
  keyValue: '',
  enumMode: 'string',
  integerValueHigh: 0,
  skippedTypes: [],
  sampleComplete: false
};

/**
 * GET the service document once. Returns the `service-document` scenario result (mirroring the structural
 * runner's else-branch: 200 + non-empty) AND the parsed served EntitySet set (Surface 1). A non-2xx / bad
 * shape yields `served: undefined` (INDETERMINATE) so the detection can never mask on a doubtful doc.
 */
const runServiceDocumentProbe = async (
  serverUrl: string,
  authToken: string,
  start: number,
  requester: ODataRequester
): Promise<{ readonly result: ScenarioResult; readonly served: ReadonlySet<string> | undefined }> => {
  const url = serverUrl;
  const assertions: AssertionResult[] = [];
  try {
    const response = await requester.request({ method: 'GET', url, authToken });
    assertions.push(assertODataResponse(response, 200));
    assertions.push(assertHasResults(response.body));
    // Only a determinately GOOD service doc (200 shape) feeds the detection surface; a failed response
    // leaves the surface INDETERMINATE (undefined), never a false "absent".
    const served = assertions.every(a => a.passed) ? parseServiceDocument(response.body) : undefined;
    return {
      result: {
        tag: 'service-document',
        name: 'service-document',
        passed: assertions.every(a => a.passed),
        skipped: false,
        assertions,
        duration: Date.now() - start,
        requestUrl: url
      },
      served
    };
  } catch (err) {
    if (isDeadlineError(err)) throw err; // out of run budget — propagate so the run stops gracefully
    assertions.push({ passed: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` });
    return {
      result: {
        tag: 'service-document',
        name: 'service-document',
        passed: false,
        skipped: false,
        assertions,
        duration: Date.now() - start,
        requestUrl: url
      },
      served: undefined
    };
  }
};

/**
 * Run the provider-wide structural scenarios ONCE for the whole provider: `metadata-validation` (which also
 * detects the OData version) and `service-document` (which also yields Surface 1 of the serving detection).
 * Hoisted out of the per-resource loop so they are always recorded — even when every resource is masked.
 *
 * A run-deadline during the pass is handled gracefully: the not-yet-run provider scenarios are recorded as
 * NOT-TESTED (deadline skips, never failed) and `deadlineReached` is set so the run becomes `incomplete`.
 */
export const runProviderScenarios = async (
  serverUrl: string,
  authToken: string,
  version: '2.0.0' | '2.1.0' = '2.0.0',
  requester: ODataRequester = webRequester
): Promise<ProviderScenariosResult> => {
  const provWide = scenariosForVersion(version).filter(isProviderWideScenario);
  const metaScenario = provWide.find(s => s.category === 'structural' && s.assertion === 'metadata');
  const svcScenario = provWide.find(s => s.category === 'structural' && s.assertion === 'service-document');
  const scenarios: ScenarioResult[] = [];
  let odataVersion: string | undefined;

  // metadata-validation (delegates the fetch + version detection to the shared structural runner).
  try {
    if (metaScenario) {
      const start = Date.now();
      const result = await runStructuralScenario(
        serverUrl,
        '',
        'metadata',
        { url: `${serverUrl}/$metadata`, selectFields: [] },
        providerParamsStub,
        authToken,
        start,
        requester
      );
      scenarios.push(result);
      odataVersion = result.odataVersion;
    }
  } catch (err) {
    if (!isDeadlineError(err)) throw err;
    for (const s of provWide) scenarios.push(deadlineSkipResult(s));
    return { scenarios, odataVersion: undefined, servedEntitySets: undefined, deadlineReached: true };
  }

  // service-document (also parses Surface 1 of the serving detection).
  try {
    if (svcScenario) {
      const start = Date.now();
      const { result, served } = await runServiceDocumentProbe(serverUrl, authToken, start, requester);
      scenarios.push(result);
      return { scenarios, odataVersion, servedEntitySets: served, deadlineReached: false };
    }
    return { scenarios, odataVersion, servedEntitySets: undefined, deadlineReached: false };
  } catch (err) {
    if (!isDeadlineError(err)) throw err;
    if (svcScenario) scenarios.push(deadlineSkipResult(svcScenario));
    return { scenarios, odataVersion, servedEntitySets: undefined, deadlineReached: true };
  }
};

// ── Main runner ──

/** Options for {@link runCoreResourceScenarios} — used by the SDK to thread the provider pass in. */
export interface CoreResourceScenarioOptions {
  /** The OData-Version detected once in the provider pass — seeds the 4.01 `in`-operator gate so it no
   *  longer depends on a per-resource metadata scenario. */
  readonly odataVersion?: string;
  /** Skip the provider-wide scenarios (`metadata-validation` + `service-document`) — they run ONCE in the
   *  provider pass instead. Left off, they run inline as before (backward-compatible for direct callers). */
  readonly excludeProviderWide?: boolean;
  /** Validates each expanded child item against its target entity type for the GATING 2.1.0 $expand test.
   *  Built once per run by the SDK from the provider's metadata report (see `src/sdk/expand-schema.ts`).
   *  Omitted when it couldn't be built — a $expand nav then gates on the 200 response alone (never a false
   *  fail). Unused at 2.0.0 (the $expand scenario is 2.1.0-only). */
  readonly expandValidator?: ExpandItemValidator;
  /** Per-run Lookup Resource cache, keyed by LookupName and SHARED across resources so a LookupName referenced
   *  by several fields is fetched/paged once. Omitted by direct callers → a per-resource fallback is built. */
  readonly lookupCache?: LookupCache;
  /** The DD standard map for the Lookup Resource value-report classification join. Omitted → built per resource as a fallback. */
  readonly standardMap?: StandardMap;
  /** Committee-approved ignore-enumerations predicate (from schema-validation-settings.json). Omitted → no
   *  exemptions (every field's enumerations are enforced). */
  readonly isEnumerationIgnored?: (resource: string, field: string) => boolean;
}

/**
 * Run all applicable Web API Core scenarios for a single resource.
 */
export const runCoreResourceScenarios = async (
  serverUrl: string,
  resource: string,
  params: TestParams,
  authToken: string,
  version: '2.0.0' | '2.1.0' = '2.0.0',
  requester: ODataRequester = webRequester,
  options?: CoreResourceScenarioOptions
): Promise<ResourceTestReport> => {
  const scenarios = scenariosForVersion(version).filter(s => (options?.excludeProviderWide ? !isProviderWideScenario(s) : true));
  const results: ScenarioResult[] = [];

  // Lookup Resource dependencies. The SDK threads a run-wide cache + standard map + ignore predicate; a direct
  // caller (e.g. a focused test) gets a per-resource fallback so the scenario still works in isolation. The
  // fallback cache resolves LookupNames off THIS resource's params (it only ever tests one resource).
  const lookupCtx: LookupResourceContext = {
    cache:
      options?.lookupCache ??
      createLookupCache({ lookupNameFor: (res, fld) => (res === resource ? params.lookupNameByField?.[fld] : undefined) }),
    standardMap: options?.standardMap ?? buildStandardMap(version),
    isEnumerationIgnored: options?.isEnumerationIgnored ?? (() => false)
  };

  // Track cross-scenario state for cascade-skip + OData-version gating. The version is pre-seeded from the
  // provider pass when the provider-wide scenarios are hoisted out (else the inline metadata scenario sets it).
  let lookupResourceFailed = false;
  let detectedODataVersion: string | undefined = options?.odataVersion;
  let deadlineReached = false;

  for (const [i, scenario] of scenarios.entries()) {
    // Cascade-skip: dependent string-enum + in-operator scenarios are
    // pointless if the Lookup Resource didn't return the expected
    // LookupName / sample values. Skip them with a clear reason.
    if (lookupResourceFailed && (scenario.category === 'string-enum' || scenario.category === 'in-operator')) {
      results.push({
        tag: scenario.tag,
        name: scenario.name,
        passed: false,
        skipped: true,
        skipReason: 'lookup-resource-validation failed earlier in this run',
        skipKind: 'dependency',
        assertions: [{ passed: false, message: 'Skipped: lookup-resource-validation failed earlier in this run' }],
        duration: 0,
        optional: scenario.optional
      });
      continue;
    }

    // OData 4.01 gate: the `in` operator was introduced in 4.01 and is tested ONLY when the server positively
    // advertises OData-Version 4.01. Fail CLOSED — skip on 4.0 AND on unknown/undefined (a missing/unparseable
    // version header). Running it otherwise issues a 4.01-only query against a possibly-4.0 server → a
    // misattributed false-fail.
    if (isInOperatorSkippedForVersion(scenario, detectedODataVersion)) {
      results.push({
        tag: scenario.tag,
        name: scenario.name,
        passed: false,
        skipped: true,
        skipReason: `'in' operator requires OData-Version 4.01 (server reports ${detectedODataVersion ?? 'no OData-Version'})`,
        skipKind: 'not-applicable',
        assertions: [
          {
            passed: false,
            message: `Skipped: 'in' operator requires OData-Version 4.01 (server reports ${detectedODataVersion ?? 'no OData-Version'})`
          }
        ],
        duration: 0,
        optional: scenario.optional
      });
      continue;
    }

    // $expand (Core 2.1.0) is GATING and tested PER declared collection nav — fan the single catalog scenario
    // out to one result per nav (or a single N/A skip when the resource declares none). Handled here rather
    // than inside runScenario because it yields MANY results; the run-deadline handling mirrors the generic path.
    if (scenario.category === 'expand') {
      try {
        const expandResults = await runExpandNavScenarios(
          serverUrl,
          resource,
          scenario,
          params,
          authToken,
          requester,
          options?.expandValidator
        );
        results.push(...expandResults);
      } catch (err) {
        if (!isDeadlineError(err)) throw err;
        for (const remaining of scenarios.slice(i)) results.push(deadlineSkipResult(remaining));
        deadlineReached = true;
        break;
      }
      continue;
    }

    try {
      const result = await runScenario(serverUrl, resource, scenario, params, authToken, requester, lookupCtx);
      results.push({ ...result, optional: scenario.optional });

      // Latch state for subsequent iterations.
      if (scenario.tag === 'lookup-resource-validation' && !result.passed && !result.skipped) {
        lookupResourceFailed = true;
      }
      if (result.odataVersion && !detectedODataVersion) {
        detectedODataVersion = result.odataVersion;
      }
    } catch (err) {
      if (!isDeadlineError(err)) throw err; // runners swallow ordinary errors; only a deadline reaches here
      // Out of run budget: this scenario and every one after it are NOT TESTED, not failed.
      for (const remaining of scenarios.slice(i)) results.push(deadlineSkipResult(remaining));
      deadlineReached = true;
      break;
    }
  }

  // Non-gating: a resource with no usable ModificationTimestamp gets one warning on the first scenario that ran on
  // the substitute field. Reported, never failed — keys and timestamps are assessed by Data Dictionary testing.
  const reported = withTimestampWarning(results, scenarios, params.timestampWarning);
  return {
    resource,
    params,
    coverage: buildCoverage(params),
    scenarios: reported,
    summary: summarizeScenarios(reported),
    ...(deadlineReached ? { deadlineReached: true } : {})
  };
};

export { rebaseNextLink } from './next-link.js';
