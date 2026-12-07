/**
 * Variations v2 — /compute (read path), clean reimplementation.
 *
 * A faithful re-orchestration of the legacy `computeVariations` walk into one
 * `resolveLevel`-style descent (resource → field → lookup / legacyOData),
 * collapsing the 4× copy-paste. It REUSES the proven legacy leaf primitives
 * (buildMetadataMap, getDDWikiUrl, classifySuggestionStrategy, normalize,
 * prepareResults) so only the walk is new code — keeping parity risk localized.
 *
 * Pure function: reference metadata is injected (no fetch), so it is trivially
 * testable and portable to the cert-backend `/compute` handler.
 *
 * Behavior is faithful to legacy EXCEPT the type-aware annotation gate
 * (`applyIntEnumFix`, default on): for Edm.Int* enums the StandardName-derived
 * lookupValue is ignored — only the machine legacyODataValue is evaluated.
 * Set `applyIntEnumFix: false` to reproduce legacy exactly (used by parity tests).
 */

import { createRequire } from 'node:module';
// @ts-expect-error — legacy CJS
import certUtilsCommon from '../legacy/common.js';
// @ts-expect-error — legacy CJS, no type declarations
import legacyVariations from '../legacy/lib/variations/index.js';
import { CURRENT_DD_VERSION } from '../sdk/dd-versions.js';

// The carried modules are static imports, so a bundler includes them: esbuild does not follow a require through a
// createRequire binding. A package by name is left to Node's resolution, which works beside a bundle too.
const require = createRequire(import.meta.url);
const { buildMetadataMap } = certUtilsCommon;
const {
  MIN_MATCHING_LENGTH,
  CLOSE_MATCH_DISTANCE,
  DEFAULT_FUZZINESS,
  MATCHING_STRATEGIES,
  normalizeDataElementName,
  classifySuggestionStrategy,
  getDDWikiUrl,
  prepareResults,
  getRelatedElementWarnings,
  prepareWarnings
} = legacyVariations;
import type { Bucketed, BucketedVariations, PreparedVariations, VariationEntry } from '@reso-standards/reso-common';
import type { VariationWarning } from '../variations/service.js';
const { distance } = require('fastest-levenshtein');

type Json = Record<string, unknown>;

interface ComputeInput {
  readonly metadataReportJson: Json;
  readonly referenceMetadata: Json;
  readonly suggestionsMap?: Json;
  readonly fuzziness?: number;
  readonly version?: string;
  /** Type-aware Int* annotation fix. Default on; off reproduces legacy. */
  readonly applyIntEnumFix?: boolean;
  /** Major version currently in force (default: major of `version`). */
  readonly currentMajor?: number;
  /** Tag variations must-fix/warning by targetMajor. Default on; off = faithful (legacy shape). */
  readonly applyVersionBucketing?: boolean;
}

interface Accumulator {
  resources: Json[];
  fields: Json[];
  lookupValues: Json[];
  legacyODataValues: Json[];
  expansions: Json[];
  complexTypes: Json[];
  /** Related elements of met suggestions that the provider does not declare. Never variations. */
  warnings: Json[];
}

/**
 * True when a suggested lookup target is already present in the provider's
 * metadata, in EITHER form (wire/legacyOData or display/lookupValue incl. the
 * StandardName annotation). Form-agnostic — mirrors the legacy closure.
 */
const isSuggestedLookupTargetPresent = (
  reportMap: Json,
  { suggestedResourceName, suggestedFieldName, suggestedLegacyODataValue, suggestedLookupValue }: Json
): boolean => {
  const field = (reportMap as never)?.[suggestedResourceName as never]?.[suggestedFieldName as never] as
    | { legacyODataValues?: Json; lookupValues?: Json }
    | undefined;
  if (!field) return false;
  return !!(
    field.legacyODataValues?.[suggestedLegacyODataValue as never] ||
    field.lookupValues?.[suggestedLookupValue as never] ||
    Object.values(field.lookupValues ?? {}).some(entry => {
      const { standardLookupValue = null } = entry as Json;
      return !!suggestedLookupValue && suggestedLookupValue === standardLookupValue;
    })
  );
};

/**
 * Shared machine-matching pass: substring (incl. case/punctuation-insensitive
 * exact) then edit distance, against the provided standard values. When an element
 * produces any exact match, only the exact(s) are emitted and the rest are filtered
 * out. The edit-distance budget uses Math.floor uniformly across all four levels.
 */
const machineMatch = (
  localValue: string,
  standardValues: ReadonlyArray<string>,
  hasStandard: (standardValue: string) => boolean,
  makeSuggestion: (standardValue: string, extra: Json) => Json,
  collection: Json[],
  fuzziness: number
): void => {
  const normalizedLocal = normalizeDataElementName(localValue);
  const isMinMatchingLength = (localValue?.length ?? 0) > MIN_MATCHING_LENGTH;
  const produced: Json[] = [];

  for (const standardValue of standardValues) {
    if (hasStandard(standardValue)) continue;

    const normalizedStandard = normalizeDataElementName(standardValue);
    const isExactMatch = !!(localValue !== standardValue && normalizedLocal === normalizedStandard);
    const isSubstringMatch = !!(
      isMinMatchingLength &&
      ((normalizedStandard?.length > MIN_MATCHING_LENGTH && normalizedLocal.includes(normalizedStandard)) ||
        (normalizedLocal?.length > MIN_MATCHING_LENGTH && normalizedStandard.includes(normalizedLocal)))
    );

    if (isExactMatch || isSubstringMatch) {
      const suggestion = makeSuggestion(standardValue, { strategy: MATCHING_STRATEGIES.SUBSTRING });
      if (isExactMatch) suggestion.exactMatch = true;
      produced.push(suggestion);
    } else if (isMinMatchingLength) {
      const d = distance(normalizedLocal, normalizedStandard);
      const maxDistance = Math.floor(fuzziness * (localValue?.length ?? 0));
      if (d <= maxDistance) {
        const extra: Json = { distance: d, maxDistance, strategy: MATCHING_STRATEGIES.EDIT_DISTANCE };
        if (d <= CLOSE_MATCH_DISTANCE) extra.closeMatch = true;
        produced.push(makeSuggestion(standardValue, extra));
      }
    }
  }

  // Exact filters the rest: if this element produced any exact match, emit only the exact(s)
  // and drop every substring / edit-distance suggestion; otherwise emit all that were produced.
  const exacts = produced.filter(s => s.exactMatch === true);
  collection.push(...(exacts.length ? exacts : produced));
};

/** The provider's element a suggestion-set is for, as a warning names it. */
type WarnedElement = Readonly<{ level: 'resource' | 'field' | 'lookup' } & Record<string, unknown>>;

/** What the related-element check reads, and where its warnings go. */
interface RelatedCheck {
  readonly element: WarnedElement;
  readonly ctx: Pick<Ctx, 'metadataReportMap' | 'standardMetadataMap' | 'out'>;
}

/**
 * Emit a suggestion-set unless any one suggestion's target is already present
 * (entry-level any-one suppression). `present` decides satisfaction; `emit`
 * maps each surviving suggestion to its output shape.
 *
 * A met suggestion is then checked for its related element (the legacy helper, so both
 * matchers warn alike). That check only ever adds a warning: it reads `present` again and
 * never touches `collection`, so what is a variation is decided exactly as before.
 */
const emitSuggestionsUnlessSatisfied = (
  suggestions: ReadonlyArray<Json>,
  present: (s: Json) => boolean,
  emit: (s: Json) => Json[],
  collection: Json[],
  related: RelatedCheck
): void => {
  const satisfied = suggestions.some(present) ?? false;
  if (!satisfied) {
    collection.push(...suggestions.flatMap(emit));
    return;
  }
  const { metadataReportMap, standardMetadataMap, out } = related.ctx;
  out.warnings.push(
    ...suggestions.filter(present).flatMap((suggestion): Json[] =>
      getRelatedElementWarnings({
        element: related.element,
        suggestion,
        metadataReportMap,
        standardMetadataMap,
        isLookupTargetPresent: (s: Json) => isSuggestedLookupTargetPresent(metadataReportMap, s)
      })
    )
  );
};

/**
 * `strategy` records WHERE A MAPPING CAME FROM, and it never changes once set (Josh, 2026-10-03: "strategy is
 * what the tool used to check their results, and it never changes"). So a strategy the producer already
 * recorded WINS, and the flag-derived classification is only a fallback for a suggestion that carries none.
 *
 * This is written out rather than left to object-literal ordering. The emitters below spread `...rest` after
 * `strategy:`, so an incoming strategy already survives today — but only because of where that line sits.
 * Spreading rest first is the more common idiom, and reordering those keys would silently destroy the
 * producer's record with no test noticing. Stating the precedence makes the rule legible and testable.
 *
 * Note what this CANNOT repair: when the store returns an entry that is merely under review, it emits no
 * `strategy` at all, so the fallback runs and a review-state flag decides the label. That is fixed where the
 * value is dropped (the service's review blend), not here.
 */
const resolveStrategy = (incoming: unknown, flags: { readonly isAdminReview?: unknown; readonly isFastTrack?: unknown }): string =>
  typeof incoming === 'string' && incoming.length > 0
    ? incoming
    : classifySuggestionStrategy({ isAdminReview: !!flags.isAdminReview, isFastTrack: !!flags.isFastTrack });

/**
 * Tag each variation with its enforcement bucket: must-fix when any suggestion
 * applies now (targetMajor <= currentMajor, or absent — machine matches /
 * current major), warning when every suggestion targets a future major. Items
 * with no suggestions (expansions, complex types) are current-major must-fix.
 */
const bucketEnforcement = (variations: PreparedVariations, currentMajor: number): BucketedVariations => {
  const stamp = <T extends VariationEntry>(entries: ReadonlyArray<T>): Bucketed<T>[] =>
    entries.map(item => {
      const mustFix =
        item.suggestions.length === 0
          ? true
          : item.suggestions.some(s => s.targetMajor == null || (s.targetMajor as number) <= currentMajor);
      return { ...item, enforcement: mustFix ? 'must-fix' : 'warning' };
    });

  return {
    resources: stamp(variations.resources),
    fields: stamp(variations.fields),
    lookups: stamp(variations.lookups),
    expansions: stamp(variations.expansions),
    complexTypes: stamp(variations.complexTypes)
  };
};

export const computeVariationsV2 = ({
  metadataReportJson,
  referenceMetadata,
  suggestionsMap = {},
  fuzziness = DEFAULT_FUZZINESS,
  version = CURRENT_DD_VERSION,
  applyIntEnumFix = true,
  currentMajor,
  applyVersionBucketing = true
}: ComputeInput): {
  description: string;
  version: string;
  fuzziness: number;
  variations: PreparedVariations | BucketedVariations;
  /** Present only when a met suggestion names a related element the provider does not declare. Never a failure. */
  warnings?: ReadonlyArray<VariationWarning>;
} => {
  const out: Accumulator = {
    resources: [],
    fields: [],
    lookupValues: [],
    legacyODataValues: [],
    expansions: [],
    complexTypes: [],
    warnings: []
  };

  const { metadataMap: standardMetadataMap = {} } = buildMetadataMap(referenceMetadata);
  const { metadataMap: metadataReportMap = {} } = buildMetadataMap(metadataReportJson);
  const sMap = suggestionsMap as Json;

  for (const resourceName of Object.keys(metadataReportMap)) {
    resolveResource(resourceName, { metadataReportMap, standardMetadataMap, sMap, fuzziness, version, applyIntEnumFix, out });
  }

  // `prepareResults` arrives through an untyped require (this file uses the legacy
  // helpers on purpose, to keep parity risk localized), so it returns `any`. Anchor
  // it to the shared type here or nothing downstream is actually checked.
  // `warnings` is taken out first: the accumulator's other keys are the matcher's buckets, and only they are grouped.
  const { warnings: relatedWarnings, ...buckets } = out;
  const prepared: PreparedVariations = prepareResults(buckets);
  const warnings: ReadonlyArray<VariationWarning> = prepareWarnings(relatedWarnings);
  const variations = applyVersionBucketing ? bucketEnforcement(prepared, currentMajor ?? Math.floor(Number.parseFloat(version))) : prepared;

  return {
    description: 'Data Dictionary Variations Report',
    version,
    fuzziness: Number.parseFloat(String(fuzziness)),
    variations,
    // Additive, and only present when there is something to say: an existing reader sees the same report.
    ...(warnings.length > 0 ? { warnings } : {})
  };
};

interface Ctx {
  metadataReportMap: Json;
  standardMetadataMap: Json;
  sMap: Json;
  fuzziness: number;
  version: string;
  applyIntEnumFix: boolean;
  out: Accumulator;
}

const resolveResource = (resourceName: string, ctx: Ctx): void => {
  const { metadataReportMap, standardMetadataMap, sMap, fuzziness, version, out } = ctx;
  const isStandardResource = !!standardMetadataMap?.[resourceName];
  const { ignored = false, suggestions = [] } = (sMap?.[resourceName] as Json) ?? {};

  if (ignored) return;

  if ((suggestions as Json[])?.length) {
    emitSuggestionsUnlessSatisfied(
      suggestions as Json[],
      s =>
        !!(
          metadataReportMap?.[s.suggestedResourceName as never] ||
          Object.values((metadataReportMap?.[s.suggestedResourceName as never] as Json) ?? {}).some(entry => {
            const { standardResourceName = null } = entry as Json;
            return !!s.suggestedResourceName && s.suggestedResourceName === standardResourceName;
          })
        ),
      ({ suggestedResourceName, strategy: incomingStrategy, isAdminReview, isFastTrack, ...rest }) => [
        {
          resourceName,
          suggestedResourceName,
          strategy: resolveStrategy(incomingStrategy, { isAdminReview, isFastTrack }),
          ddWikiUrl: getDDWikiUrl({ version, standardMetadataMap, resourceName: suggestedResourceName }),
          ...rest
        }
      ],
      out.resources,
      { element: { level: 'resource', resourceName }, ctx }
    );
    return;
  }

  if (!isStandardResource) {
    machineMatch(
      resourceName,
      Object.keys(standardMetadataMap),
      standardResourceName => !!metadataReportMap?.[standardResourceName as never],
      (suggestedResourceName, extra) => ({
        resourceName,
        suggestedResourceName,
        ddWikiUrl: getDDWikiUrl({ version, standardMetadataMap, resourceName: suggestedResourceName }),
        ...extra
      }),
      out.resources,
      fuzziness
    );
    return;
  }

  // standard resource → descend to fields
  for (const fieldName of Object.keys((metadataReportMap?.[resourceName] as Json) ?? {})) {
    resolveField(resourceName, fieldName, ctx);
  }
};

const resolveField = (resourceName: string, fieldName: string, ctx: Ctx): void => {
  const { metadataReportMap, standardMetadataMap, sMap, fuzziness, version, out } = ctx;
  const stdResource = (standardMetadataMap?.[resourceName] as Json) ?? {};
  const reportField = (metadataReportMap?.[resourceName] as Json)?.[fieldName] as Json;
  const isStandardField = !!stdResource?.[fieldName];
  const { ignored = false, suggestions = [] } = ((sMap?.[resourceName] as Json)?.[fieldName] as Json) ?? {};

  // NOTE: exact-name expansion conformance — a standard expansion the provider declared as a
  // non-NavigationProperty (Complex Type or plain field) — is the DD metadata gate's job
  // (checkExpansionStructure), not the matcher's. Relocated from the legacy field-level expansion pre-branch; the
  // matcher carries no structural exception, it only finds APPROXIMATE expansion variations.

  if (ignored) return;

  // Like-with-like (Aug-4 Transport rule): a provider expansion is matched against the standard
  // EXPANSIONS → out.expansions; a plain field against the standard FIELDS → out.fields. A local
  // expansion variant is allowed when the provider also declares the standard expansion
  // (machineMatch's hasStandard skip = the Issue-2 canonical suppression).
  const isExpansionField = reportField?.isExpansion === true;
  const collection = isExpansionField ? out.expansions : out.fields;

  if ((suggestions as Json[])?.length) {
    emitSuggestionsUnlessSatisfied(
      suggestions as Json[],
      s =>
        !!(
          (metadataReportMap?.[s.suggestedResourceName as never] as Json)?.[s.suggestedFieldName as never] ||
          Object.values((metadataReportMap?.[s.suggestedResourceName as never] as Json)?.[s.suggestedFieldName as never] ?? {}).some(
            entry => {
              const { standardFieldName = null } = entry as Json;
              return !!s.suggestedFieldName && s.suggestedFieldName === standardFieldName;
            }
          )
        ),
      ({ suggestedResourceName, suggestedFieldName, strategy: incomingStrategy, isAdminReview, isFastTrack, ...rest }) => [
        {
          resourceName,
          fieldName,
          suggestedResourceName,
          suggestedFieldName,
          strategy: resolveStrategy(incomingStrategy, { isAdminReview, isFastTrack }),
          ddWikiUrl: getDDWikiUrl({ version, standardMetadataMap, resourceName: suggestedResourceName, fieldName: suggestedFieldName }),
          ...rest
        }
      ],
      collection,
      { element: { level: 'field', resourceName, fieldName }, ctx }
    );
    return;
  }

  if (!isStandardField) {
    machineMatch(
      fieldName,
      Object.keys(stdResource).filter(sf => !!(stdResource?.[sf] as Json)?.isExpansion === isExpansionField),
      standardFieldName => !!(metadataReportMap?.[resourceName] as Json)?.[standardFieldName as never],
      (suggestedFieldName, extra) => ({
        resourceName,
        fieldName,
        suggestedFieldName,
        ddWikiUrl: getDDWikiUrl({ version, standardMetadataMap, resourceName, fieldName: suggestedFieldName }),
        ...extra
      }),
      collection,
      fuzziness
    );
    return;
  }

  // standard lookup field → descend to lookup values + legacyOData values
  resolveLookupsAndLegacy(resourceName, fieldName, ctx);
};

const resolveLookupsAndLegacy = (resourceName: string, fieldName: string, ctx: Ctx): void => {
  const { metadataReportMap, standardMetadataMap, sMap, fuzziness, version, applyIntEnumFix, out } = ctx;
  const reportField = ((metadataReportMap?.[resourceName] as Json)?.[fieldName] as Json) ?? {};
  const stdField = ((standardMetadataMap?.[resourceName] as Json)?.[fieldName] as Json) ?? {};
  const { lookupValues = {}, legacyODataValues = {} } = reportField as { lookupValues?: Json; legacyODataValues?: Json };
  const fieldSuggestions = (sMap?.[resourceName] as Json)?.[fieldName] as Json;

  // ── lookup values ──
  const standardLookupValues = (stdField?.lookupValues as Json) ?? {};
  for (const entry of Object.values(lookupValues ?? {}) as Json[]) {
    // Int* fix: a machine enum's lookupValue is StandardName-derived; ignore it
    // (the machine value is evaluated via legacyODataValues below). Non-string
    // enums leave `isStringEnumeration` undefined; only string enums set it true.
    if (applyIntEnumFix && !entry.isStringEnumeration) continue;

    const { lookupValue, standardLookupValue } = entry;
    const isStandardLookupValue = !!(standardLookupValues?.[lookupValue as never] || standardLookupValues?.[standardLookupValue as never]);
    const hasStandardLookupMapping = !!(standardLookupValue && standardLookupValues?.[standardLookupValue as never]);
    const { ignored = false, suggestions = [] } = (fieldSuggestions?.[lookupValue as never] as Json) ?? {};

    if (ignored || hasStandardLookupMapping) continue;

    if ((suggestions as Json[])?.length) {
      emitSuggestionsUnlessSatisfied(
        suggestions as Json[],
        s => isSuggestedLookupTargetPresent(metadataReportMap, s),
        ({
          suggestedResourceName,
          suggestedFieldName,
          suggestedLookupValue,
          strategy: incomingStrategy,
          isAdminReview,
          isFastTrack,
          ...rest
        }) => [
          {
            resourceName,
            fieldName,
            lookupValue,
            suggestedResourceName,
            suggestedFieldName,
            suggestedLookupValue,
            strategy: resolveStrategy(incomingStrategy, { isAdminReview, isFastTrack }),
            ddWikiUrl: getDDWikiUrl({
              version,
              standardMetadataMap,
              resourceName: suggestedResourceName,
              fieldName: suggestedFieldName,
              lookupValue: suggestedLookupValue
            }),
            ...rest
          }
        ],
        out.lookupValues,
        { element: { level: 'lookup', resourceName, fieldName, lookupValue }, ctx }
      );
    } else if (!isStandardLookupValue) {
      machineMatch(
        lookupValue as string,
        Object.keys(standardLookupValues),
        sLV => !!(reportField.lookupValues as Json)?.[sLV as never],
        (suggestedLookupValue, extra) => ({
          resourceName,
          fieldName,
          lookupValue,
          ...(lookupValue !== suggestedLookupValue
            ? {
                suggestedLookupValue,
                ddWikiUrl: getDDWikiUrl({ version, standardMetadataMap, resourceName, fieldName, lookupValue: suggestedLookupValue })
              }
            : {}),
          ...extra
        }),
        out.lookupValues,
        fuzziness
      );
    }
  }

  // ── legacyOData values (machine) ──
  const standardLegacyODataValues = (stdField?.legacyODataValues as Json) ?? {};
  for (const entry of Object.values(legacyODataValues ?? {}) as Json[]) {
    const { legacyODataValue } = entry;
    const isStandardLegacyODataValue = !!standardLegacyODataValues?.[legacyODataValue as never];
    const { ignored = false, suggestions = [] } = (fieldSuggestions?.[legacyODataValue as never] as Json) ?? {};

    if (ignored) continue;

    if ((suggestions as Json[])?.length) {
      emitSuggestionsUnlessSatisfied(
        suggestions as Json[],
        s => isSuggestedLookupTargetPresent(metadataReportMap, s),
        ({
          suggestedResourceName,
          suggestedFieldName,
          suggestedLegacyODataValue,
          suggestedLookupValue,
          strategy: incomingStrategy,
          isAdminReview,
          isFastTrack,
          ...rest
        }) => [
          {
            resourceName,
            fieldName,
            legacyODataValue,
            suggestedResourceName,
            suggestedFieldName,
            suggestedLegacyODataValue,
            ...(suggestedLookupValue != null ? { suggestedLookupValue } : {}),
            strategy: resolveStrategy(incomingStrategy, { isAdminReview, isFastTrack }),
            ddWikiUrl: getDDWikiUrl({
              version,
              standardMetadataMap,
              resourceName: suggestedResourceName,
              fieldName: suggestedFieldName,
              lookupValue: suggestedLookupValue,
              legacyODataValue: suggestedLegacyODataValue
            }),
            ...rest
          }
        ],
        out.legacyODataValues,
        { element: { level: 'lookup', resourceName, fieldName, legacyODataValue }, ctx }
      );
    } else if (!isStandardLegacyODataValue) {
      machineMatch(
        legacyODataValue as string,
        Object.keys(standardLegacyODataValues),
        sODV => !!(reportField.legacyODataValues as Json)?.[sODV as never],
        (suggestedLegacyODataValue, extra) => ({
          resourceName,
          fieldName,
          legacyODataValue,
          ...(legacyODataValue !== suggestedLegacyODataValue
            ? {
                suggestedLegacyODataValue,
                ddWikiUrl: getDDWikiUrl({
                  version,
                  standardMetadataMap,
                  resourceName,
                  fieldName,
                  legacyODataValue: suggestedLegacyODataValue
                })
              }
            : {}),
          ...extra
        }),
        out.legacyODataValues,
        fuzziness
      );
    }
  }
};
