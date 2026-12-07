/**
 * A met suggestion whose related element is missing is a WARNING, never a variation (reso-tools #467).
 *
 * Some suggested mappings name a related element as well as the suggested one: a local PropertySubType
 * value mapped to PropertySubType = Farm together with PropertyType = Land. The provider meets the
 * suggestion by declaring Farm. When Land is not declared too, the report says so under `warnings`, and
 * nothing else about the report changes: related elements are not part of the certification testing rules.
 *
 * Both matchers in this package are held to it, the legacy `computeVariations` and `computeVariationsV2`,
 * through the same cases.
 *
 * Synthetic inputs: no vendor reports or identifiers.
 */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeVariationsV2 } from '../../src/variations-v2/compute.js';
import { RELATED_ELEMENT_NOT_DECLARED, type VariationWarning } from '../../src/variations/service.js';
import { variationWarningLines } from '../../src/variations/warnings.js';

const createRequire = (await import('node:module')).createRequire;
const require = createRequire(import.meta.url);
const legacyRoot = resolve(import.meta.dirname, '../../src/legacy');
const { computeVariations } = require(resolve(legacyRoot, 'lib/variations/index.js'));
const { getReferenceMetadata } = require(resolve(import.meta.dirname, '../../src/etl/index.cjs'));

type Json = Record<string, unknown>;

interface Computed {
  readonly variations: Json;
  readonly warnings?: ReadonlyArray<VariationWarning>;
  /** The whole report, less the one field that is the time it was made. */
  readonly report: Json;
}

const FUZZINESS = 0.25;
const VERSION = '2.0';
const SN = 'RESO.OData.Metadata.StandardName';

const matchers: ReadonlyArray<{ readonly name: string; readonly compute: (report: Json, suggestionsMap: Json) => Promise<Computed> }> = [
  {
    name: 'legacy computeVariations',
    compute: async (metadataReportJson, suggestionsMap) => {
      const { generatedOn: _generatedOn, ...report } = await computeVariations({
        metadataReportJson,
        suggestionsMap,
        version: VERSION,
        fuzziness: FUZZINESS
      });
      return { variations: report.variations, warnings: report.warnings, report };
    }
  },
  {
    name: 'computeVariationsV2',
    compute: async (metadataReportJson, suggestionsMap) => {
      const report = computeVariationsV2({
        metadataReportJson,
        referenceMetadata: getReferenceMetadata(VERSION),
        suggestionsMap,
        version: VERSION,
        fuzziness: FUZZINESS
      });
      return { variations: report.variations as unknown as Json, warnings: report.warnings, report: report as unknown as Json };
    }
  }
];

interface Lookup {
  readonly lookupName: string;
  readonly type: string;
  readonly lookupValue: string;
  readonly annotations?: ReadonlyArray<{ readonly term: string; readonly value: string }>;
}

const subType = (lookupValue: string): Lookup => ({ lookupName: 'SubTypes', type: 'Edm.String', lookupValue });
const propertyType = (lookupValue: string): Lookup => ({ lookupName: 'Types', type: 'Edm.String', lookupValue });

/** A provider with PropertySubType and PropertyType, declaring the values given. */
const provider = (lookups: ReadonlyArray<Lookup>, extraFields: ReadonlyArray<Json> = []): Json => ({
  fields: [
    { resourceName: 'Property', fieldName: 'PropertySubType', type: 'SubTypes' },
    { resourceName: 'Property', fieldName: 'PropertyType', type: 'Types' },
    ...extraFields
  ],
  lookups
});

const FARM = { suggestedResourceName: 'Property', suggestedFieldName: 'PropertySubType', suggestedLookupValue: 'Farm' };
const RANCH = { suggestedResourceName: 'Property', suggestedFieldName: 'PropertySubType', suggestedLookupValue: 'Ranch' };
const WITH_LAND = {
  suggestedRelatedResourceName: 'Property',
  suggestedRelatedFieldName: 'PropertyType',
  suggestedRelatedLookupValue: 'Land'
};

/** The local PropertySubType value `Farmland`, with the suggestions given. */
const suggestionsFor = (...suggestions: ReadonlyArray<Json>): Json => ({ Property: { PropertySubType: { Farmland: { suggestions } } } });

describe.each(matchers)('$name: the related element of a met suggestion', ({ compute }) => {
  it('does not warn when the related element is declared', async () => {
    const { variations, warnings } = await compute(
      provider([subType('Farmland'), subType('Farm'), propertyType('Land')]),
      suggestionsFor({ ...FARM, ...WITH_LAND })
    );
    expect(variations.lookups).toEqual([]);
    expect(warnings).toBeUndefined();
  });

  it('warns once, naming the related resource, field and value, and changes nothing else', async () => {
    const report = provider([subType('Farmland'), subType('Farm'), propertyType('Residential')]);
    const before = await compute(report, suggestionsFor(FARM));
    const after = await compute(report, suggestionsFor({ ...FARM, ...WITH_LAND }));

    expect(after.warnings).toHaveLength(1);
    const [warning] = after.warnings ?? [];
    expect(warning).toEqual({
      code: RELATED_ELEMENT_NOT_DECLARED,
      level: 'lookup',
      resourceName: 'Property',
      fieldName: 'PropertySubType',
      lookupValue: 'Farmland',
      suggestedResourceName: 'Property',
      suggestedFieldName: 'PropertySubType',
      suggestedLookupValue: 'Farm',
      suggestedRelatedResourceName: 'Property',
      suggestedRelatedFieldName: 'PropertyType',
      suggestedRelatedLookupValue: 'Land',
      message:
        "Property.PropertySubType = 'Farmland' is mapped to Property.PropertySubType = 'Farm', which the metadata declares. The mapping also names the related Property.PropertyType = 'Land', which the metadata does not declare."
    });

    // The suggestion is met either way, so there is no variation either way, and the rest of the report is the same.
    expect(before.warnings).toBeUndefined();
    expect(before.variations).toEqual({ resources: [], fields: [], lookups: [], expansions: [], complexTypes: [] });
    expect(after.variations).toEqual(before.variations);
    const { warnings: _warnings, ...rest } = after.report;
    expect(rest).toEqual(before.report);
  });

  it('does not warn when the met suggestion has no related element', async () => {
    const { variations, warnings } = await compute(
      provider([subType('Farmland'), subType('Farm'), propertyType('Residential')]),
      suggestionsFor(FARM)
    );
    expect(variations.lookups).toEqual([]);
    expect(warnings).toBeUndefined();
  });

  it('does not warn when, of two suggestions, the provider met the one without a related element', async () => {
    // Ranch is the one declared. Farm, the one that names Land, is not met, so its related element is not read.
    const { variations, warnings } = await compute(
      provider([subType('Farmland'), subType('Ranch'), propertyType('Residential')]),
      suggestionsFor({ ...FARM, ...WITH_LAND }, RANCH)
    );
    expect(variations.lookups).toEqual([]);
    expect(warnings).toBeUndefined();
  });

  it('warns for the suggestion that was met when the other one was not', async () => {
    const { warnings } = await compute(
      provider([subType('Farmland'), subType('Farm'), propertyType('Residential')]),
      suggestionsFor({ ...FARM, ...WITH_LAND }, RANCH)
    );
    expect(warnings?.map(w => w.suggestedRelatedLookupValue)).toEqual(['Land']);
  });

  it('counts a related lookup value declared only in its Legacy OData form', async () => {
    const related = { ...WITH_LAND, suggestedRelatedLookupValue: 'Residential Income' };
    // An enumeration member with no StandardName annotation: only the Legacy OData form is declared.
    const legacyOnly: Lookup = { lookupName: 'Types', type: 'org.example.enums.Types', lookupValue: 'ResidentialIncome' };

    const declared = await compute(provider([subType('Farmland'), subType('Farm'), legacyOnly]), suggestionsFor({ ...FARM, ...related }));
    expect(declared.warnings).toBeUndefined();

    // The control: the same mapping against a provider that declares neither form does warn.
    const missing = await compute(
      provider([subType('Farmland'), subType('Farm'), propertyType('Residential')]),
      suggestionsFor({ ...FARM, ...related })
    );
    expect(missing.warnings?.map(w => w.suggestedRelatedLookupValue)).toEqual(['Residential Income']);
  });

  it('counts a related lookup value declared through the StandardName annotation', async () => {
    const annotated: Lookup = { ...propertyType('Lots and Land'), annotations: [{ term: SN, value: 'Land' }] };
    const { warnings } = await compute(
      provider([subType('Farmland'), subType('Farm'), annotated]),
      suggestionsFor({ ...FARM, ...WITH_LAND })
    );
    expect(warnings).toBeUndefined();
  });

  it('checks the field when the related element names no value, and the resource when it names no field', async () => {
    const report = provider([subType('Farmland'), subType('Farm'), propertyType('Residential')]);

    const fieldDeclared = await compute(
      report,
      suggestionsFor({ ...FARM, suggestedRelatedResourceName: 'Property', suggestedRelatedFieldName: 'PropertyType' })
    );
    expect(fieldDeclared.warnings).toBeUndefined();

    const fieldMissing = await compute(
      report,
      suggestionsFor({ ...FARM, suggestedRelatedResourceName: 'Property', suggestedRelatedFieldName: 'LotFeatures' })
    );
    expect(fieldMissing.warnings).toHaveLength(1);
    expect(fieldMissing.warnings?.[0]).toMatchObject({
      suggestedRelatedResourceName: 'Property',
      suggestedRelatedFieldName: 'LotFeatures'
    });
    expect(fieldMissing.warnings?.[0]).not.toHaveProperty('suggestedRelatedLookupValue');

    const resourceDeclared = await compute(report, suggestionsFor({ ...FARM, suggestedRelatedResourceName: 'Property' }));
    expect(resourceDeclared.warnings).toBeUndefined();

    const resourceMissing = await compute(report, suggestionsFor({ ...FARM, suggestedRelatedResourceName: 'Rooms' }));
    expect(resourceMissing.warnings).toHaveLength(1);
    expect(resourceMissing.warnings?.[0]).toMatchObject({ suggestedRelatedResourceName: 'Rooms' });
    expect(resourceMissing.warnings?.[0]).not.toHaveProperty('suggestedRelatedFieldName');
  });

  it('never warns for a suggestion the provider did not meet: it is a variation, as before', async () => {
    const report = provider([subType('Farmland'), propertyType('Residential')]);
    const before = await compute(report, suggestionsFor(FARM));
    const after = await compute(report, suggestionsFor({ ...FARM, ...WITH_LAND }));

    expect(after.warnings).toBeUndefined();
    expect(after.variations.lookups).toHaveLength(1);
    expect(before.variations.lookups).toHaveLength(1);
  });

  it('warns for a met field suggestion whose related element is missing', async () => {
    const report = provider(
      [subType('Farm'), propertyType('Residential')],
      [{ resourceName: 'Property', fieldName: 'SubKind', type: 'Edm.String' }]
    );
    const suggestion = { suggestedResourceName: 'Property', suggestedFieldName: 'PropertySubType' };
    const suggestionsMap = (related: Json): Json => ({ Property: { SubKind: { suggestions: [{ ...suggestion, ...related }] } } });

    const before = await compute(report, suggestionsMap({}));
    const after = await compute(report, suggestionsMap(WITH_LAND));

    expect(before.warnings).toBeUndefined();
    expect(after.variations).toEqual(before.variations);
    expect(after.warnings).toHaveLength(1);
    expect(after.warnings?.[0]).toMatchObject({
      level: 'field',
      resourceName: 'Property',
      fieldName: 'SubKind',
      suggestedFieldName: 'PropertySubType',
      suggestedRelatedResourceName: 'Property',
      suggestedRelatedFieldName: 'PropertyType',
      suggestedRelatedLookupValue: 'Land'
    });
  });
});

describe('variationWarningLines', () => {
  const warning: VariationWarning = {
    code: RELATED_ELEMENT_NOT_DECLARED,
    level: 'lookup',
    resourceName: 'Property',
    suggestedRelatedResourceName: 'Property',
    message: 'A sentence about the related element.'
  };

  it('prints nothing for a report with no warnings', () => {
    expect(variationWarningLines({}, 'find-variations')).toEqual([]);
    expect(variationWarningLines({ warnings: [] }, 'find-variations')).toEqual([]);
  });

  it('prints a count and one line per warning, under the command name', () => {
    expect(variationWarningLines({ warnings: [warning] }, 'find-variations')).toEqual([
      'find-variations: 1 warning. Warnings do not change the result',
      'find-variations:   A sentence about the related element.'
    ]);
    expect(variationWarningLines({ warnings: [warning, warning] }, 'rcf')[0]).toBe('rcf: 2 warnings. Warnings do not change the result');
  });
});
