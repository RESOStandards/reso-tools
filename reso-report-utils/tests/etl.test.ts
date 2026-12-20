import { describe, expect, it } from 'vitest';
import { convertRun } from '../src/convert/run.js';
import { MINIMUM_COHORT, distribution, rollupMarket } from '../src/etl/market-rollup.js';
import { rollupReport } from '../src/etl/report-rollup.js';
import type { AvailabilityFile, MetadataFiles, RunManifest } from '../src/format/types.js';
import { type LegacyReference, referenceFromLegacy } from '../src/reference/from-legacy-reference.js';
import { LEGACY_REFERENCE, RUN_PATH, runFiles } from './fixtures.js';

const reference = referenceFromLegacy(LEGACY_REFERENCE as LegacyReference);
const converted = convertRun(RUN_PATH, runFiles());
const read = <T>(name: string): T => JSON.parse(converted.files.get(name) ?? 'null') as T;
const metadata: MetadataFiles = { models: read('Models.json'), fields: read('Fields.json'), lookups: read('Lookups.json') };
const rollup = rollupReport(read<RunManifest>('Run.json'), metadata, read<AvailabilityFile>('Availability.json'), reference);

describe('the report rollup', () => {
  it('counts standard and local models, fields and lookups against the reference', () => {
    expect(rollup.summary).toMatchObject({
      StandardModelCount: 2,
      LocalModelCount: 1,
      ShapeCount: 1,
      StandardFieldCount: 5,
      ReferenceVersion: '2.1'
    });
    // Property has 9 fields and navigations, Member 2, Media 3. Standard: Property's ListingKey, ListPrice,
    // StandardStatus and AreaSource, and Member's MemberFirstName.
    expect(rollup.summary.LocalFieldCount).toBe(14 - 5);
  });

  it('counts a lookup value standard by its field, whatever the server named the lookup', () => {
    // AreaSource:Appraiser and AreaSource:Plans match the reference; StandardStatus Active and Closed too; Coming Soon does not.
    expect(rollup.summary.StandardLookupCount).toBe(4);
    expect(rollup.summary.LocalLookupCount).toBe(1);
  });

  it('counts IDX fields the server declares against the reference total', () => {
    // ListPrice, StandardStatus and MemberFirstName.
    expect(rollup.summary).toMatchObject({ IdxFieldCount: 3, IdxFieldTotal: 3 });
  });

  it('computes availability against the population with the same origin', () => {
    const status = rollup.fieldRows.find(r => r.FieldKey === 'Property.StandardStatus');
    expect(status).toMatchObject({ Records: 9, Population: 10, Availability: 0.9, Standard: true, Idx: true });
    const name = rollup.fieldRows.find(r => r.FieldKey === 'Member.MemberFirstName');
    expect(name).toMatchObject({ Records: 4, Population: 4, Availability: 1, ParentModelKey: 'Property' });
  });

  it('marks a served value outside the reference lookup as not standard', () => {
    const values = rollup.valueRows.filter(r => r.FieldKey === 'Property.AreaSource');
    expect(values.map(v => [v.Value, v.Standard])).toEqual([
      ['Plans', true],
      ['Guess', false]
    ]);
  });

  it('counts fields with data from top-level requests only', () => {
    // ListingKey, StandardStatus and AreaSource are standard with data; Undeclared is local with data.
    expect(rollup.summary).toMatchObject({ StandardFieldsWithDataCount: 3, LocalFieldsWithDataCount: 1, IdxFieldsWithDataCount: 1 });
  });

  it('stamps every row with the run, the reference and the ETL version', () => {
    const rows = [...rollup.fieldRows, ...rollup.valueRows];
    expect(rows.every(r => r.RunKey === RUN_PATH && r.ReferenceVersion === '2.1' && /^\d+\.\d+\.\d+/.test(r.EtlVersion))).toBe(true);
  });
});

describe('the market rollup', () => {
  it('withholds a distribution below the minimum cohort', () => {
    expect(distribution(Array.from({ length: MINIMUM_COHORT - 1 }, (_, i) => i))).toBeUndefined();
    expect(distribution(Array.from({ length: MINIMUM_COHORT }, (_, i) => i))).toBeDefined();
  });

  it('computes exact percentiles', () => {
    expect(distribution([1, 2, 3, 4, 5])).toEqual({ Count: 5, Mean: 3, Min: 1, P25: 2, P50: 3, P75: 4, P90: 4.6, Max: 5 });
  });

  it('is stamped with what it includes', () => {
    const market = rollupMarket([rollup.summary], rollup.fieldRows, rollup.valueRows, '2026-12-20T00:00:00.000Z');
    expect(market).toMatchObject({ ReportCount: 1, RunKeys: [RUN_PATH], AsOf: '2026-12-20T00:00:00.000Z', ReferenceVersion: '2.1' });
    // One report is below the cohort: nothing is published about it.
    expect(market.Summary).toEqual({});
    expect(market.Values).toEqual([]);
    expect(market.Fields.every(f => f.Availability === undefined)).toBe(true);
  });
});
