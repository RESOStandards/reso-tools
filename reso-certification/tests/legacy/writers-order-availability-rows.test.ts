import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newReplicationState } from '../helpers/replication-state.js';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { scorePayload, consolidateResults, writeAnalyticsReports } = require(
  resolve(import.meta.dirname, '../../src/legacy/lib/replication/utils.js')
);

/**
 * The rows of the availability report are in the order of the metadata, whatever order the records arrive in.
 *
 * The rows (resources, their expansions, fields, lookup values) and the postal code lists followed first encounter:
 * the first page to arrive put its resource first, and the first record put its fields first. The same records in
 * another order gave the same rows in another order, so two reports of one server could not be compared as text.
 *
 * The metadata here is deliberately NOT in alphabetical order, so a writer that sorted by name would fail too.
 */

type Json = Record<string, unknown>;
interface State {
  readonly setMetadataMap: (report: unknown) => void;
  readonly getMetadataMap: () => unknown;
  readonly getResourceAvailabilityMap: () => unknown;
  readonly getResponses: () => ReadonlyArray<unknown>;
  readonly getTopLevelResourceCounts: () => unknown;
}
interface Row {
  readonly resourceName: string;
  readonly fieldName?: string;
  readonly parentResourceName?: string;
  readonly lookupValue?: string;
  readonly frequency?: number;
}
interface Consolidated {
  readonly resources: ReadonlyArray<{
    readonly resourceName: string;
    readonly postalCodes?: ReadonlyArray<string>;
    readonly numUniqueRecordsFetched?: number;
    readonly expansions?: ReadonlyArray<{ readonly resourceName: string; readonly postalCodes?: ReadonlyArray<string> }>;
  }>;
  readonly fields: ReadonlyArray<Row>;
  readonly lookupValues: ReadonlyArray<Row>;
}

const STATUS = 'org.reso.metadata.enums.StandardStatus';
const APPLIANCES = 'org.reso.metadata.enums.Appliances';
const standardName = (value: string) => [{ term: 'RESO.OData.Metadata.StandardName', value }];

const metadataReport = {
  description: 'writers-order-availability-rows-test',
  version: '2.0',
  // Resources: Property, Office, Member, Media. Not alphabetical.
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Property', fieldName: 'StandardStatus', type: STATUS, annotations: [] },
    { resourceName: 'Property', fieldName: 'PostalCode', type: 'Edm.String', annotations: [] },
    { resourceName: 'Property', fieldName: 'City', type: 'Edm.String', annotations: [] },
    { resourceName: 'Property', fieldName: 'Appliances', type: APPLIANCES, isCollection: true, annotations: [] },
    { resourceName: 'Property', fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] },
    // Navigations: Member (through ListAgent) before Media. Not alphabetical.
    {
      resourceName: 'Property',
      fieldName: 'ListAgent',
      type: 'org.reso.metadata.Member',
      typeName: 'Member',
      isExpansion: true,
      annotations: []
    },
    {
      resourceName: 'Property',
      fieldName: 'Media',
      type: 'org.reso.metadata.Media',
      typeName: 'Media',
      isExpansion: true,
      isCollection: true,
      annotations: []
    },
    { resourceName: 'Office', fieldName: 'OfficeKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Office', fieldName: 'OfficeName', type: 'Edm.String', annotations: [] },
    { resourceName: 'Office', fieldName: 'ModificationTimestamp', type: 'Edm.DateTimeOffset', annotations: [] },
    { resourceName: 'Member', fieldName: 'MemberKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Member', fieldName: 'PostalCode', type: 'Edm.String', annotations: [] },
    { resourceName: 'Member', fieldName: 'MemberFirstName', type: 'Edm.String', annotations: [] },
    { resourceName: 'Media', fieldName: 'MediaKey', type: 'Edm.String', annotations: [] },
    { resourceName: 'Media', fieldName: 'Order', type: 'Edm.Int64', annotations: [] },
    { resourceName: 'Media', fieldName: 'MediaURL', type: 'Edm.String', annotations: [] }
  ],
  // Values: Pending, Active Under Contract, Closed; Oven, Dishwasher. Not alphabetical.
  lookups: [
    { lookupName: STATUS, lookupValue: 'Pending', type: 'Edm.Int32', annotations: standardName('Pending') },
    { lookupName: STATUS, lookupValue: 'ActiveUnderContract', type: 'Edm.Int32', annotations: standardName('Active Under Contract') },
    { lookupName: STATUS, lookupValue: 'Closed', type: 'Edm.Int32', annotations: standardName('Closed') },
    { lookupName: APPLIANCES, lookupValue: 'Oven', type: 'Edm.Int32', annotations: standardName('Oven') },
    { lookupName: APPLIANCES, lookupValue: 'Dishwasher', type: 'Edm.Int32', annotations: standardName('Dishwasher') }
  ]
};

const LIST_AGENT = { fieldName: 'ListAgent', modelName: 'Member' };
const MEDIA = { fieldName: 'Media', modelName: 'Media' };

interface Page {
  readonly resourceName: string;
  readonly records: ReadonlyArray<Json>;
  readonly expansionInfo?: ReadonlyArray<{ fieldName: string; modelName: string }>;
  readonly responseBytes: number;
  readonly gap?: Json;
}

/**
 * One listing. Each listing writes its fields in an order of its own (fixed per listing, so the same record is the
 * same text wherever it is fetched: the record set tells records apart by their text). Which listing arrives first
 * then decides which field is met first.
 */
const listing = (n: number): Json =>
  Object.fromEntries(
    shuffled(
      Object.entries({
        ListingKey: `L${n}`,
        // a standard name, a legacy OData value, and a value the metadata does not list
        StandardStatus: ['Closed', 'Pending', 'ActiveUnderContract', 'Zoned Out', 'Active Under Contract', 'Auction'][n % 6],
        PostalCode: ['90210', '10001', '60601', '02134'][n % 4],
        City: `City ${n % 3}`,
        Appliances: n % 2 ? ['Dishwasher', 'Oven'] : ['Oven', 'Wine Fridge'],
        ModificationTimestamp: `2026-0${(n % 9) + 1}-01T00:00:00.000Z`,
        // fields the metadata does not list: they follow the listed ones, by name
        ZLocalField: 'z',
        ALocalField: 'a'
      }),
      n
    )
  );

const PAGES: ReadonlyArray<Page> = [
  { resourceName: 'Property', records: [listing(1), listing(2), listing(3)], responseBytes: 3100 },
  { resourceName: 'Property', records: [listing(4), listing(5), listing(6)], responseBytes: 3350 },
  {
    resourceName: 'Property',
    records: [1, 2, 3].map(n => ({
      ...listing(n),
      Media: [
        { MediaURL: `https://example.org/${n}a.jpg`, MediaKey: `X${n}a`, Order: 1 },
        { MediaKey: `X${n}b`, LocalMediaField: true, Order: 2 }
      ]
    })),
    expansionInfo: [MEDIA],
    responseBytes: 5200
  },
  {
    resourceName: 'Property',
    records: [4, 5, 6].map(n => ({
      ...listing(n),
      ListAgent: { MemberFirstName: `Agent ${n}`, PostalCode: `9${n}000`, MemberKey: `A${n}` }
    })),
    expansionInfo: [LIST_AGENT],
    responseBytes: 4100
  },
  {
    resourceName: 'Member',
    records: [
      { MemberKey: 'A1', MemberFirstName: 'Ann', PostalCode: '73301' },
      { MemberFirstName: 'Bo', MemberKey: 'A2', PostalCode: '04101' }
    ],
    responseBytes: 900,
    gap: { stuckAt: '2026-03-01T00:00:00.000Z', steppedTo: '2026-02-28T23:59:59.000Z', recordsRead: 2 }
  },
  {
    resourceName: 'Office',
    records: [
      { OfficeName: 'One', OfficeKey: 'O1', ModificationTimestamp: '2026-01-01T00:00:00.000Z' },
      { OfficeKey: 'O2', OfficeName: 'Two' }
    ],
    responseBytes: 700,
    gap: { stuckAt: '2026-05-01T00:00:00.000Z', steppedTo: '2026-04-30T23:59:59.000Z', recordsRead: 2 }
  },
  { resourceName: 'Media', records: [{ Order: 3, MediaKey: 'X9', MediaURL: 'https://example.org/9.jpg' }], responseBytes: 400 }
];

/** One arrival order: the pages shuffled, and the records within each page shuffled. */
const arrivalOrder = (seed: number): ReadonlyArray<Page> =>
  shuffled(PAGES, seed).map((page, i) => ({ ...page, records: shuffled(page.records, seed + i) }));

const stateOf = (pages: ReadonlyArray<Page>): State => {
  const state = newReplicationState<State>();
  state.setMetadataMap(metadataReport);
  for (const { resourceName, records, expansionInfo, responseBytes, gap } of pages) {
    scorePayload({
      requestUri: `https://example.org/${resourceName}${expansionInfo ? `?$expand=${expansionInfo[0].fieldName}` : ''}`,
      jsonData: { value: records },
      resourceName,
      responseTimeMs: 100,
      responseBytes,
      expansionInfo,
      strategy: 'TimestampDesc',
      timestampWalkGap: gap,
      replicationStateServiceInstance: state
    });
  }
  return state;
};

const consolidated = (state: State): Consolidated =>
  consolidateResults({
    resourceAvailabilityMap: state.getResourceAvailabilityMap(),
    responses: state.getResponses(),
    topLevelResourceCounts: state.getTopLevelResourceCounts(),
    metadataMap: state.getMetadataMap()
  });

const fieldPath = ({ parentResourceName, resourceName, fieldName, lookupValue }: Row): string =>
  `${parentResourceName ? `${parentResourceName}>` : ''}${resourceName}.${fieldName}${lookupValue === undefined ? '' : `=${lookupValue}`}`;

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('the availability report rows are in the order of the metadata, not of arrival', () => {
  it('writes the same rows in the same order for every arrival order', () => {
    const reports = SEEDS.map(seed => consolidated(stateOf(arrivalOrder(seed))));
    expect(distinctResults(reports)).toBe(1);
    // ...and that one report is the one the pages give as written here
    expect(JSON.stringify(reports[0])).toBe(JSON.stringify(consolidated(stateOf(PAGES))));
  });

  const report = consolidated(stateOf(arrivalOrder(7)));

  it('lists the resources in the order the metadata lists them', () => {
    expect(report.resources.map(({ resourceName }) => resourceName)).toEqual(['Property', 'Office', 'Member', 'Media']);
  });

  it('lists a resource’s expansions in the order its navigation properties are declared', () => {
    expect(report.resources[0].expansions?.map(({ resourceName }) => resourceName)).toEqual(['Member', 'Media']);
  });

  it('lists fields in the order of the metadata, then the ones it does not list by name', () => {
    expect(report.fields.map(fieldPath)).toEqual([
      'Property.ListingKey',
      'Property.StandardStatus',
      'Property.PostalCode',
      'Property.City',
      'Property.Appliances',
      'Property.ModificationTimestamp',
      'Property.ALocalField',
      'Property.ZLocalField',
      'Property>Member.MemberKey',
      'Property>Member.PostalCode',
      'Property>Member.MemberFirstName',
      'Property>Media.MediaKey',
      'Property>Media.Order',
      'Property>Media.MediaURL',
      'Property>Media.LocalMediaField',
      'Office.OfficeKey',
      'Office.OfficeName',
      'Office.ModificationTimestamp',
      'Member.MemberKey',
      'Member.PostalCode',
      'Member.MemberFirstName',
      'Media.MediaKey',
      'Media.Order',
      'Media.MediaURL'
    ]);
  });

  it('lists lookup values in the order of the metadata (standard names, then legacy values), then the rest by name', () => {
    expect(report.lookupValues.map(fieldPath)).toEqual([
      'Property.StandardStatus=Pending',
      'Property.StandardStatus=Active Under Contract',
      'Property.StandardStatus=Closed',
      'Property.StandardStatus=ActiveUnderContract',
      'Property.StandardStatus=Auction',
      'Property.StandardStatus=Zoned Out',
      'Property.Appliances=Oven',
      'Property.Appliances=Dishwasher',
      'Property.Appliances=Wine Fridge'
    ]);
  });

  it('sorts the postal code lists', () => {
    expect(report.resources[0].postalCodes).toEqual(['02134', '10001', '60601', '90210']);
    expect(report.resources.find(({ resourceName }) => resourceName === 'Member')?.postalCodes).toEqual(['04101', '73301']);
  });

  it('changes no row and no number: only the order differs from first encounter', () => {
    // Every row with its numbers, each list sorted: the same in every order, whatever the writer does with the order.
    // This one holds before the rule too: it is the check that the rule moved rows and changed none.
    const sortedPostalCodes = <T extends { readonly postalCodes?: ReadonlyArray<string> }>(row: T) =>
      JSON.stringify({ ...row, postalCodes: [...(row.postalCodes ?? [])].sort() });
    const rowsOf = ({ resources, fields, lookupValues }: Consolidated) => ({
      resources: resources.map(({ expansions, ...resource }) => sortedPostalCodes(resource)).sort(),
      expansions: resources
        .flatMap(({ resourceName, expansions = [] }) => expansions.map(expansion => `${resourceName}>${sortedPostalCodes(expansion)}`))
        .sort(),
      fields: fields.map(row => JSON.stringify(row)).sort(),
      lookupValues: lookupValues.map(row => JSON.stringify(row)).sort()
    });
    const rows = SEEDS.map(seed => rowsOf(consolidated(stateOf(arrivalOrder(seed)))));
    expect(distinctResults(rows)).toBe(1);
    expect(rows[0].fields).toHaveLength(24);
    expect(rows[0].lookupValues).toHaveLength(9);
    expect(
      Object.fromEntries(report.resources.map(({ resourceName, numUniqueRecordsFetched }) => [resourceName, numUniqueRecordsFetched]))
    ).toEqual({
      Property: 6,
      Office: 2,
      Member: 2,
      Media: 1
    });
  });

  it('writes a byte-identical availability report file for every arrival order, its gaps in the order of the rule', async () => {
    const fileOf = async (seed: number): Promise<string> => {
      const outputPath = await mkdtemp(join(tmpdir(), 'writers-order-'));
      tempDirs.push(outputPath);
      await writeAnalyticsReports({
        outputPath,
        version: '2.0',
        serviceRootUri: 'https://example.org',
        replicationStateService: stateOf(arrivalOrder(seed))
      });
      const { generatedOn: _generatedOn, ...written } = JSON.parse(
        await readFile(join(outputPath, 'data-availability-report.json'), 'utf8')
      );
      return JSON.stringify(written);
    };
    const files = await Promise.all(SEEDS.map(fileOf));
    expect(new Set(files).size).toBe(1);
    const { resources, timestampWalkGaps } = JSON.parse(files[0]) as Consolidated & { timestampWalkGaps: ReadonlyArray<Row> };
    expect(resources.map(({ resourceName }) => resourceName)).toEqual(['Property', 'Office', 'Member', 'Media']);
    expect(timestampWalkGaps.map(({ resourceName }) => resourceName)).toEqual(['Office', 'Member']);
  });
});
