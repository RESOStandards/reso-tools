import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { generateJsonSchema, validate, combineErrors } = require(resolve(import.meta.dirname, '../../src/legacy/lib/schema/index.js'));
const { mergeSchemaValidationResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/schema-results.js'));
const { getReferenceMetadata } = require(resolve(import.meta.dirname, '../../src/etl/index.cjs'));

/**
 * The key field that labels the record keys of a schema finding is decided by a rule, not by which page arrives first.
 *
 * A finding on a resource's own record and a finding on a record expanded into it are filed under the same entry
 * (the message, then the requested resource). That entry had one `keyField` and one `keys` list, and the label was
 * whichever key field the first finding carried: `ListingKey` when a Property record came first, `MediaKey` when an
 * expanded Media record did. Either way one of the two kinds of key sat under the other's name.
 *
 * The rule: each key is listed under the key field of the resource its record belongs to. The entry's own `keyField`
 * and `keys` are the requested resource's records. An expanded record's key is listed on the entry's field for that
 * expansion, with that expansion's key field.
 */

type Json = Record<string, unknown>;
interface FieldNode {
  readonly count?: number;
  readonly keyField?: string;
  readonly keys?: ReadonlyArray<string>;
}
interface ResourceNode {
  readonly count: number;
  readonly keyField?: string;
  readonly keys?: ReadonlyArray<string>;
  readonly fields: Record<string, FieldNode>;
}
interface Report {
  readonly totalErrors: number;
  readonly errors: Record<string, { readonly resources: Record<string, ResourceNode> }>;
}

const NOT_ADVERTISED = 'Fields MUST be advertised in the metadata';

/** A Property page whose own records carry a field the metadata does not advertise. */
const ownPage = (keys: ReadonlyArray<string>): Json => ({
  value: keys.map(ListingKey => ({ ListingKey, NotInTheMetadata: 'x' }))
});

/** A Property page, fetched with Media expanded, whose Media records carry a field the metadata does not advertise. */
const expandedPage = (keys: ReadonlyArray<string>): Json => ({
  value: keys.map(ListingKey => ({ ListingKey, Media: [{ MediaKey: `media-of-${ListingKey}`, NotInTheMetadata: 'x' }] }))
});

const PAGES: ReadonlyArray<Json> = [
  expandedPage(['L1', 'L2']),
  ownPage(['L1', 'L2']),
  expandedPage(['L3', 'L4']),
  ownPage(['L3', 'L4']),
  expandedPage(['L5']),
  ownPage(['L5'])
];

const LISTING_KEYS = ['L1', 'L2', 'L3', 'L4', 'L5'];
const MEDIA_KEYS = LISTING_KEYS.map(key => `media-of-${key}`);

describe('the key field of a schema finding is decided by rule, not by the first page to arrive', async () => {
  const schema = await generateJsonSchema({ metadataReportJson: getReferenceMetadata('2.0') });

  const resultsOf = (pages: ReadonlyArray<Json>): unknown =>
    pages.reduce(
      (errorMap: unknown, jsonPayload) =>
        validate({ jsonSchema: schema, jsonPayload, resourceName: 'Property', version: '2.0', errorMap, acquisition: 'transport' }),
      {}
    );

  const entryOf = (results: unknown): ResourceNode => (combineErrors(results) as Report).errors[NOT_ADVERTISED].resources.Property;

  /** What the entry says about keys, with the lists sorted: this file is about the labels, not the order. */
  const labelsOf = (entry: ResourceNode) => ({
    keyField: entry.keyField,
    keys: [...(entry.keys ?? [])].sort(),
    expanded: Object.fromEntries(
      Object.entries(entry.fields)
        .filter(([, field]) => field.keyField !== undefined || field.keys !== undefined)
        .map(([name, field]) => [name, { keyField: field.keyField, keys: [...(field.keys ?? [])].sort() }])
        .sort(([a], [b]) => (a < b ? -1 : 1))
    )
  });

  const EXPECTED = {
    keyField: 'ListingKey',
    keys: LISTING_KEYS,
    expanded: { Media: { keyField: 'MediaKey', keys: [...MEDIA_KEYS].sort() } }
  };

  it('labels the same keys the same way whichever page arrives first', () => {
    const ownFirst = labelsOf(entryOf(resultsOf([ownPage(['L1']), expandedPage(['L1'])])));
    const expandedFirst = labelsOf(entryOf(resultsOf([expandedPage(['L1']), ownPage(['L1'])])));
    expect(expandedFirst).toEqual(ownFirst);
    expect(ownFirst).toEqual({
      keyField: 'ListingKey',
      keys: ['L1'],
      expanded: { Media: { keyField: 'MediaKey', keys: ['media-of-L1'] } }
    });
  });

  it('gives one labeling for every order of the pages', () => {
    const labelings = SEEDS.map(seed => labelsOf(entryOf(resultsOf(shuffled(PAGES, seed)))));
    expect(distinctResults(labelings)).toBe(1);
    expect(labelings[0]).toEqual(EXPECTED);
  });

  it('lists an expanded record under its own key field when no record of the resource itself has a finding', () => {
    const entry = entryOf(resultsOf([expandedPage(['L1', 'L2'])]));
    expect(entry.keyField).toBeUndefined();
    expect(entry.keys).toEqual([]);
    expect(labelsOf(entry).expanded).toEqual({ Media: { keyField: 'MediaKey', keys: ['media-of-L1', 'media-of-L2'] } });
  });

  it('labels the keys the same way when two strategies are merged, in either order', () => {
    const expandedWalk = resultsOf([expandedPage(['L1', 'L2']), expandedPage(['L3', 'L4']), expandedPage(['L5'])]);
    const ownWalk = resultsOf([ownPage(['L1', 'L2']), ownPage(['L3', 'L4']), ownPage(['L5'])]);
    expect(labelsOf(entryOf(mergeSchemaValidationResults(expandedWalk, ownWalk)))).toEqual(EXPECTED);
    expect(labelsOf(entryOf(mergeSchemaValidationResults(ownWalk, expandedWalk)))).toEqual(EXPECTED);
  });

  it('changes no count: the entry and its fields count what they counted', () => {
    const counts = SEEDS.map(seed => {
      const results = resultsOf(shuffled(PAGES, seed)) as { stats: { totalErrors: number } };
      const entry = entryOf(results);
      return {
        totalErrors: results.stats.totalErrors,
        entry: entry.count,
        fields: Object.entries(entry.fields)
          .map(([name, field]) => `${name}=${field.count}`)
          .sort()
      };
    });
    expect(distinctResults(counts)).toBe(1);
    expect(counts[0]).toEqual({ totalErrors: 10, entry: 10, fields: ['Media=5', 'NotInTheMetadata=5'] });
  });
});
