import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newReplicationState } from '../helpers/replication-state.js';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { scorePayload, consolidateResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/utils.js'));

/**
 * A record is the same record whatever order its fields are written in.
 *
 * A JSON object is an unordered set of name and value pairs, so a server may write one record's fields in another
 * order from one response to the next (one strategy to the next, or alone and inside an expansion). The run's record
 * set told records apart by their serialized text, so such a record was counted once per order: more distinct records
 * than the server holds, and every field frequency raised with them. A count must never be high.
 *
 * The order of an ARRAY is data and stays part of the record: these tests pin that too, so the rule cannot be
 * widened by accident.
 */

type Json = Record<string, unknown>;
interface State {
  readonly setMetadataMap: (report: unknown) => void;
  readonly getResourceAvailabilityMap: () => unknown;
  readonly getResponses: () => ReadonlyArray<unknown>;
}
interface Counted {
  readonly resourceName: string;
  readonly numUniqueRecordsFetched?: number;
  readonly expansions?: ReadonlyArray<Counted>;
}
interface Consolidated {
  readonly resources: ReadonlyArray<Counted>;
  readonly fields: ReadonlyArray<{
    readonly resourceName: string;
    readonly fieldName: string;
    readonly parentResourceName?: string;
    readonly frequency: number;
  }>;
}
interface Fetch {
  readonly resourceName: string;
  readonly records: ReadonlyArray<Json>;
  readonly expansionInfo?: ReadonlyArray<{ readonly fieldName: string; readonly modelName: string }>;
}

const MEDIA = { fieldName: 'Media', modelName: 'Media' };

/** The same properties and values, written in the order the seed gives. Arrays are left as they are. */
const inFieldOrder = (record: Json, seed: number): Json => Object.fromEntries(shuffled(Object.entries(record), seed));

/** What a run counted after these fetches: distinct records per resource and expansion, and every field frequency. */
const countsOf = (
  fetches: ReadonlyArray<Fetch>
): { readonly distinct: Record<string, number>; readonly frequencies: Record<string, number> } => {
  const state = newReplicationState<State>();
  for (const { resourceName, records, expansionInfo } of fetches) {
    scorePayload({
      requestUri: `https://example.org/${resourceName}${expansionInfo ? `?$expand=${expansionInfo[0].fieldName}` : ''}`,
      jsonData: { value: records },
      resourceName,
      responseTimeMs: 1,
      responseBytes: 1,
      expansionInfo,
      replicationStateServiceInstance: state
    });
  }
  const { resources, fields }: Consolidated = consolidateResults({
    resourceAvailabilityMap: state.getResourceAvailabilityMap(),
    responses: state.getResponses()
  });
  return {
    distinct: Object.fromEntries(
      resources.flatMap(resource => [
        [resource.resourceName, resource.numUniqueRecordsFetched ?? 0],
        ...(resource.expansions ?? []).map(expansion => [
          `${resource.resourceName}>${expansion.resourceName}`,
          expansion.numUniqueRecordsFetched ?? 0
        ])
      ])
    ),
    frequencies: Object.fromEntries(
      fields.map(field => [
        `${field.parentResourceName ? `${field.parentResourceName}>` : ''}${field.resourceName}.${field.fieldName}`,
        field.frequency
      ])
    )
  };
};

const property = (records: ReadonlyArray<Json>, expansionInfo?: Fetch['expansionInfo']): Fetch => ({
  resourceName: 'Property',
  records,
  expansionInfo
});

describe('a record fetched again with its fields in another order is the same record', () => {
  it('counts one record once when two fetches write its two fields in opposite orders', () => {
    const counts = countsOf([property([{ ListingKey: 'L1', City: 'Alpha' }]), property([{ City: 'Alpha', ListingKey: 'L1' }])]);
    expect(counts.distinct).toEqual({ Property: 1 });
    expect(counts.frequencies).toEqual({ 'Property.ListingKey': 1, 'Property.City': 1 });
  });

  it('counts the same records and frequencies for every order of the fields, on the second fetch of each record', () => {
    const records: ReadonlyArray<Json> = Array.from({ length: 12 }, (_unused, n) => ({
      ListingKey: `L${n}`,
      ModificationTimestamp: `2026-01-${String(n + 1).padStart(2, '0')}T00:00:00.000Z`,
      City: `City ${n % 3}`,
      BedroomsTotal: n % 4,
      Appliances: ['Oven', 'Dishwasher'],
      ...(n % 2 ? { PublicRemarks: `Remarks ${n}` } : {})
    }));
    const once = countsOf([property(records)]);
    expect(once.distinct).toEqual({ Property: 12 });

    const twice = SEEDS.map(seed => countsOf([property(records), property(records.map((record, n) => inFieldOrder(record, seed + n)))]));
    expect(distinctResults(twice)).toBe(1);
    expect(twice[0]).toEqual(once);
  });

  it('looks inside a value that is an object, and inside the objects of an array', () => {
    const counts = countsOf([
      property([
        {
          ListingKey: 'L1',
          Address: { City: 'Alpha', Geo: { Lat: 1, Lon: 2 } },
          Rooms: [
            { Type: 'Bed', Level: 1 },
            { Type: 'Bath', Level: 2 }
          ]
        }
      ]),
      property([
        {
          Rooms: [
            { Level: 1, Type: 'Bed' },
            { Level: 2, Type: 'Bath' }
          ],
          Address: { Geo: { Lon: 2, Lat: 1 }, City: 'Alpha' },
          ListingKey: 'L1'
        }
      ])
    ]);
    expect(counts.distinct).toEqual({ Property: 1 });
    expect(counts.frequencies).toEqual({ 'Property.ListingKey': 1, 'Property.Address': 1, 'Property.Rooms': 1 });
  });

  it('counts an expanded record once, and its parent once, when the second fetch reorders both', () => {
    const counts = countsOf([
      property(
        [
          {
            ListingKey: 'L1',
            City: 'Alpha',
            Media: [
              { MediaKey: 'M1', Order: 1 },
              { MediaKey: 'M2', Order: 2 }
            ]
          }
        ],
        [MEDIA]
      ),
      property(
        [
          {
            Media: [
              { Order: 1, MediaKey: 'M1' },
              { Order: 2, MediaKey: 'M2' }
            ],
            City: 'Alpha',
            ListingKey: 'L1'
          }
        ],
        [MEDIA]
      ),
      // the parent alone, in a third order: the expansion is taken out before the parent is told apart
      property([{ City: 'Alpha', ListingKey: 'L1' }])
    ]);
    expect(counts.distinct).toEqual({ Property: 1, 'Property>Media': 2 });
    expect(counts.frequencies).toEqual({
      'Property.ListingKey': 1,
      'Property.City': 1,
      'Property>Media.MediaKey': 2,
      'Property>Media.Order': 2
    });
  });
});

describe('what still makes two records', () => {
  it('counts a record once when it is fetched twice as the same text', () => {
    const record = { ListingKey: 'L1', City: 'Alpha' };
    expect(countsOf([property([record]), property([{ ...record }])]).distinct).toEqual({ Property: 1 });
  });

  it('counts two records when one value differs', () => {
    const counts = countsOf([property([{ ListingKey: 'L1', City: 'Alpha' }]), property([{ City: 'Beta', ListingKey: 'L1' }])]);
    expect(counts.distinct).toEqual({ Property: 2 });
    expect(counts.frequencies).toEqual({ 'Property.ListingKey': 2, 'Property.City': 2 });
  });

  it('counts two records when one has a field the other does not, even an empty one', () => {
    expect(countsOf([property([{ ListingKey: 'L1' }]), property([{ ListingKey: 'L1', City: null }])]).distinct).toEqual({ Property: 2 });
  });

  it('keeps the order of an array as data: the same values in another order are another record', () => {
    const counts = countsOf([
      property([{ ListingKey: 'L1', Appliances: ['Oven', 'Dishwasher'] }]),
      property([{ ListingKey: 'L1', Appliances: ['Dishwasher', 'Oven'] }])
    ]);
    expect(counts.distinct).toEqual({ Property: 2 });
  });

  it('keeps a record reached alone and the same record reached through an expansion apart, in either field order', () => {
    const counts = countsOf([
      { resourceName: 'Media', records: [{ MediaKey: 'M1', Order: 1 }] },
      property([{ ListingKey: 'L1', Media: [{ Order: 1, MediaKey: 'M1' }] }], [MEDIA])
    ]);
    expect(counts.distinct).toEqual({ Media: 1, Property: 1, 'Property>Media': 1 });
  });
});
