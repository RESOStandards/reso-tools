import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { generateJsonSchema, validate } = require(resolve(import.meta.dirname, '../../src/legacy/lib/schema/index.js'));
const { describeFirstSchemaErrors, describeSchemaErrors } = require(
  resolve(import.meta.dirname, '../../src/legacy/lib/replication/utils.js')
);

/**
 * The reason a run gives when it fails on schema validation names its first distinct errors.
 *
 * It used to carry only the totals ("1 error, 0 warnings, 1 distinct type"), so a provider whose run failed knew how
 * many errors there were and not which. The error maps here come from the real validator, run on synthetic records
 * against a synthetic metadata report, so the shapes are the ones a run produces, not a copy of them.
 *
 * A message change only: the totals, the error report and the result are as they were.
 */

const KEY = { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String', nullable: false };
const enumField = (fieldName: string) => ({
  resourceName: 'Property',
  fieldName,
  type: fieldName,
  isEnumeration: true,
  nullable: true,
  isCollection: false,
  annotations: [{ term: 'RESO.OData.Metadata.LookupName', value: fieldName }]
});
const decimalField = (fieldName: string) => ({ resourceName: 'Property', fieldName, type: 'Edm.Decimal', nullable: true });
const lookup = (lookupName: string, lookupValue: string) => ({ lookupName, lookupValue, type: 'Edm.String' });

const FIELDS = [KEY, enumField('Cooling'), enumField('StandardStatus'), decimalField('ListPrice')];
const LOOKUPS = [lookup('Cooling', 'Central Air'), lookup('Cooling', 'Ceiling Fan(s)'), lookup('StandardStatus', 'Active')];

const errorMapFor = async (records: ReadonlyArray<Record<string, unknown>>) => {
  const metadataReportJson = {
    description: 'reason fixture',
    version: '2.0',
    generatedOn: '2026-12-21T00:00:00Z',
    resources: [],
    fields: FIELDS,
    lookups: LOOKUPS,
    actions: [],
    functions: []
  };
  const jsonSchema = await generateJsonSchema({ metadataReportJson, additionalProperties: false });
  return validate({ jsonSchema, jsonPayload: { value: records }, resourceName: 'Property', version: '2.0', errorMap: {} });
};

const reason = (errorMap: unknown, resourceName = 'Property', limit?: number): string | null =>
  describeFirstSchemaErrors({ errorMap, resourceName, ...(limit === undefined ? {} : { limit }) });

describe('describeFirstSchemaErrors', () => {
  it('names the rule, the field, the value as served, how often and one record that has it', async () => {
    const errorMap = await errorMapFor([
      { ListingKey: 'A1', Cooling: 'CentralAir' },
      { ListingKey: 'A2', Cooling: 'Ceiling Fan(s)' }
    ]);
    expect(describeSchemaErrors({ errorMap, resourceName: 'Property' }).totals).toBe('1 error, 0 warnings, 1 distinct type');
    expect(reason(errorMap)).toBe('MUST be advertised in the metadata: Cooling "CentralAir" (1); one record: ListingKey A1.');
  });

  it('names a type error by its value too, and puts the largest class first', async () => {
    const errorMap = await errorMapFor([
      { ListingKey: 'A1', Cooling: 'CentralAir', ListPrice: 'N/A' },
      { ListingKey: 'A2', Cooling: 'CentralAir' }
    ]);
    expect(reason(errorMap)).toBe(
      'MUST be advertised in the metadata: Cooling "CentralAir" (2); one record: ListingKey A1. ' +
        'MUST be number or null but found string: ListPrice "N/A" (1); one record: ListingKey A1.'
    );
  });

  it('names at most three distinct errors, most frequent first, and counts the rest with the report that lists them', async () => {
    const errorMap = await errorMapFor([
      { ListingKey: 'A1', Cooling: 'Evaporative', StandardStatus: 'Gone' },
      { ListingKey: 'A2', Cooling: 'Evaporative', StandardStatus: 'Gone' },
      { ListingKey: 'A3', Cooling: 'Evaporative', StandardStatus: 'Sold' },
      { ListingKey: 'A4', Cooling: 'Zoned' },
      { ListingKey: 'A5', Cooling: 'CentralAir' }
    ]);
    const text = reason(errorMap) ?? '';
    expect(text).toMatch(/^MUST be advertised in the metadata: Cooling "Evaporative" \(3\), StandardStatus "Gone" \(2\), /);
    expect(text.match(/" \(\d+\)/g)).toHaveLength(3);
    expect(text).toMatch(/ 2 more in data-availability-schema-validation-errors\.json\.$/);
  });

  it('cuts a long value and marks it, so one value cannot swamp the reason', async () => {
    const errorMap = await errorMapFor([{ ListingKey: 'A1', Cooling: 'x'.repeat(200) }]);
    expect(reason(errorMap)).toContain(`Cooling "${'x'.repeat(60)}…" (1)`);
  });

  it('names nothing for a resource without errors of its own', async () => {
    const errorMap = await errorMapFor([{ ListingKey: 'A1', Cooling: 'CentralAir' }]);
    expect(reason(errorMap, 'Member')).toBeNull();
    expect(reason(await errorMapFor([{ ListingKey: 'A1', Cooling: 'Ceiling Fan(s)' }]))).toBeNull();
    expect(reason(undefined)).toBeNull();
  });

  it('changes nothing in the accumulator it reads', async () => {
    const errorMap = await errorMapFor([
      { ListingKey: 'A1', Cooling: 'CentralAir', ListPrice: 'N/A' },
      { ListingKey: 'A2', Cooling: 'Zoned' }
    ]);
    const before = structuredClone(errorMap);
    reason(errorMap, 'Property', 1);
    expect(errorMap).toEqual(before);
  });
});
