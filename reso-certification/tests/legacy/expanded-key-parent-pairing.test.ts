import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { generateJsonSchema, validate, combineErrors } = require(resolve(import.meta.dirname, '../../src/legacy/lib/schema/index.js'));
const { mergeSchemaValidationResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/schema-results.js'));
const { getReferenceMetadata } = require(resolve(import.meta.dirname, '../../src/etl/index.cjs'));

/**
 * The key of an expanded record is reported with the key of the record it was expanded from.
 *
 * An expanded record's key is listed on the entry's field for that expansion, under the expansion's own key field
 * (the key field rule, see writers-order-key-field.test.ts). A MediaKey alone does not say which listing the media
 * was served under, and a reader of the report needs the pair.
 *
 * THE PARENT KEY RULE: a field that lists the keys of expanded records also names the key field of the requested
 * resource (`parentKeyField`) and gives, for every key it lists, the keys of the records it was expanded from
 * (`parentKeys`: `{ [expanded key]: [parent key, ...] }`). One expanded record can be served under several parents,
 * so each key has a list. The list is empty when the parent record was served without a key value. Nothing that was
 * reported before changes: the entry's `keyField` and `keys`, the field's `keyField` and `keys`, and every count.
 */

type Json = Record<string, unknown>;
interface FieldNode {
  readonly count?: number;
  readonly sourceModel?: string;
  readonly sourceModelField?: string;
  readonly keyField?: string;
  readonly keys?: ReadonlyArray<string>;
  readonly parentKeyField?: string;
  readonly parentKeys?: Record<string, ReadonlyArray<string>>;
}
interface ResourceNode {
  readonly count: number;
  readonly keyField?: string;
  readonly keys?: ReadonlyArray<string>;
  readonly fields: Record<string, FieldNode>;
}
interface Report {
  readonly totalErrors: number;
  readonly totalWarnings: number;
  readonly errors: Record<string, { readonly resources: Record<string, ResourceNode> }>;
  readonly warnings: Record<string, { readonly resources: Record<string, ResourceNode> }>;
}

const NOT_ADVERTISED = 'Fields MUST be advertised in the metadata';

/** A Media record carrying a field the metadata does not advertise. No key value when `MediaKey` is undefined. */
const media = (MediaKey?: string): Json => ({ ...(MediaKey === undefined ? {} : { MediaKey }), NotInTheMetadata: 'x' });

/** A Property record with Media expanded. No key value when `ListingKey` is undefined. */
const listing = (ListingKey: string | undefined, mediaKeys: ReadonlyArray<string | undefined>): Json => ({
  ...(ListingKey === undefined ? {} : { ListingKey }),
  Media: mediaKeys.map(media)
});

const page = (...records: ReadonlyArray<Json>): Json => ({ value: records });

describe('an expanded record key is reported with the key of the record it was expanded from', async () => {
  const schema = await generateJsonSchema({ metadataReportJson: getReferenceMetadata('2.0') });

  const resultsOf = (pages: ReadonlyArray<Json>): unknown =>
    pages.reduce(
      (errorMap: unknown, jsonPayload) =>
        validate({ jsonSchema: schema, jsonPayload, resourceName: 'Property', version: '2.0', errorMap, acquisition: 'transport' }),
      {}
    );

  const reportOf = (results: unknown): Report => combineErrors(results) as Report;
  const entryOf = (results: unknown): ResourceNode => reportOf(results).errors[NOT_ADVERTISED].resources.Property;

  it('names the parent key field and lists each expanded key with its parent key', () => {
    const entry = entryOf(resultsOf([page(listing('L1', ['m1', 'm2']), listing('L2', ['m3']))]));

    expect(entry.fields.Media.parentKeyField).toBe('ListingKey');
    expect(entry.fields.Media.parentKeys).toEqual({ m1: ['L1'], m2: ['L1'], m3: ['L2'] });
  });

  it('keeps everything that was reported before as it was', () => {
    const { parentKeyField, parentKeys, ...before } = entryOf(resultsOf([page(listing('L1', ['m1', 'm2']), listing('L2', ['m3']))])).fields
      .Media;

    // The field node as the base commit wrote it, property for property and in the same order.
    expect(JSON.stringify(before)).toBe(
      JSON.stringify({
        count: 3,
        sourceModel: 'Media',
        sourceModelField: 'NotInTheMetadata',
        keyField: 'MediaKey',
        keys: ['m1', 'm2', 'm3']
      })
    );
    expect(parentKeyField).toBeDefined();
    expect(parentKeys).toBeDefined();
  });

  it('leaves the entry itself, and a field of the requested resource, without the new properties', () => {
    const own = { ListingKey: 'L1', NotInTheMetadata: 'x', Media: [media('m1')] };
    const entry = entryOf(resultsOf([page(own)]));

    expect(JSON.stringify({ ...entry, fields: undefined })).toBe(
      JSON.stringify({ fields: undefined, count: 2, keyField: 'ListingKey', keys: ['L1'] })
    );
    expect(JSON.stringify(entry.fields.NotInTheMetadata)).toBe(JSON.stringify({ count: 1 }));
  });

  it('lists every parent of an expanded record that is served under more than one, in sorted order', () => {
    const entry = entryOf(resultsOf([page(listing('L2', ['shared'])), page(listing('L10', ['shared']), listing('L1', ['shared', 'm1']))]));

    expect(entry.fields.Media.keys).toEqual(['m1', 'shared']);
    expect(entry.fields.Media.parentKeys).toEqual({ m1: ['L1'], shared: ['L1', 'L10', 'L2'] });
    expect(JSON.stringify(entry.fields.Media.parentKeys)).toBe(JSON.stringify({ m1: ['L1'], shared: ['L1', 'L10', 'L2'] }));
  });

  it('lists a parent once however many findings its expanded record has', () => {
    const twice = { ListingKey: 'L1', Media: [{ MediaKey: 'm1', NotInTheMetadata: 'x', AlsoNotInTheMetadata: 'y' }] };
    const entry = entryOf(resultsOf([page(twice), page(twice)]));

    expect(entry.fields.Media.count).toBe(4);
    expect(entry.fields.Media.parentKeys).toEqual({ m1: ['L1'] });
  });

  const PAGES: ReadonlyArray<Json> = [
    page(listing('L1', ['m1', 'shared']), listing('L2', ['m2'])),
    page(listing('L3', ['shared', 'm3'])),
    page(listing(undefined, ['orphan', 'shared'])),
    page(listing('L4', [undefined, 'm4'])),
    page(listing('L5', ['shared']), listing('L10', ['m10', 'm1']))
  ];

  const EXPECTED_MEDIA: FieldNode = {
    count: 12,
    sourceModel: 'Media',
    sourceModelField: 'NotInTheMetadata',
    keyField: 'MediaKey',
    keys: ['m1', 'm10', 'm2', 'm3', 'm4', 'orphan', 'shared'],
    parentKeyField: 'ListingKey',
    parentKeys: { m1: ['L1', 'L10'], m10: ['L10'], m2: ['L2'], m3: ['L3'], m4: ['L4'], orphan: [], shared: ['L1', 'L3', 'L5'] }
  };

  it('writes the same field, byte for byte, for every order of the pages', () => {
    const written = SEEDS.map(seed => JSON.stringify(entryOf(resultsOf(shuffled(PAGES, seed))).fields.Media));
    expect(distinctResults(written)).toBe(1);
    expect(written[0]).toBe(JSON.stringify(EXPECTED_MEDIA));
  });

  it('unites the pairs of two strategies when their results are merged, in either order', () => {
    const one = resultsOf([PAGES[0], PAGES[2], PAGES[3]]);
    const other = resultsOf([PAGES[1], PAGES[4], PAGES[3]]);

    // Each strategy met `shared` and `m1` under different listings: neither alone has all the parents.
    expect(entryOf(one).fields.Media.parentKeys).toMatchObject({ m1: ['L1'], shared: ['L1'] });
    expect(entryOf(other).fields.Media.parentKeys).toMatchObject({ m1: ['L10'], shared: ['L3', 'L5'] });

    const merged = [mergeSchemaValidationResults(one, other), mergeSchemaValidationResults(other, one)].map(
      results => entryOf(results).fields.Media
    );
    const { count: _count, ...expected } = EXPECTED_MEDIA;
    expect(merged.map(({ count: _merged, ...field }) => JSON.stringify(field))).toEqual([
      JSON.stringify(expected),
      JSON.stringify(expected)
    ]);
  });

  it('merges a set of results with itself to the same pairs', () => {
    const results = resultsOf(PAGES);
    expect(JSON.stringify(entryOf(mergeSchemaValidationResults(results, results)).fields.Media)).toBe(JSON.stringify(EXPECTED_MEDIA));
  });

  it('lists an expanded key with no parent key when the parent record has no key value', () => {
    const entry = entryOf(resultsOf([page(listing(undefined, ['m1']))]));

    expect(entry.fields.Media.keys).toEqual(['m1']);
    expect(entry.fields.Media.parentKeyField).toBe('ListingKey');
    expect(entry.fields.Media.parentKeys).toEqual({ m1: [] });
  });

  it('keeps the parents it knows when the same expanded record is also served under a parent with no key value', () => {
    const entry = entryOf(resultsOf([page(listing(undefined, ['m1'])), page(listing('L1', ['m1']))]));
    expect(entry.fields.Media.parentKeys).toEqual({ m1: ['L1'] });
  });

  it('lists nothing for an expanded record with no key value, as before, and still counts its finding', () => {
    const results = resultsOf([page(listing('L1', [undefined]))]);
    const entry = entryOf(results);

    expect(reportOf(results).totalErrors).toBe(1);
    expect(entry.count).toBe(1);
    expect(entry.fields.Media.count).toBe(1);
    expect(entry.fields.Media.keyField).toBe('MediaKey');
    expect(entry.fields.Media.keys).toEqual([]);
    expect(entry.fields.Media.parentKeyField).toBe('ListingKey');
    expect(entry.fields.Media.parentKeys).toEqual({});
  });

  it('pairs the record of a single-valued expansion with its parent', () => {
    const entry = entryOf(resultsOf([page({ ListingKey: 'L1', ListAgent: { MemberKey: 'A1', NotInTheMetadata: 'x' } })]));

    expect(entry.fields.ListAgent.keyField).toBe('MemberKey');
    expect(entry.fields.ListAgent.keys).toEqual(['A1']);
    expect(entry.fields.ListAgent.parentKeyField).toBe('ListingKey');
    expect(entry.fields.ListAgent.parentKeys).toEqual({ A1: ['L1'] });
  });

  it('pairs the expanded records of a payload that is one record, not a page', () => {
    const results = validate({
      jsonSchema: schema,
      jsonPayload: listing('L1', ['m1']),
      resourceName: 'Property',
      version: '2.0',
      errorMap: {},
      acquisition: 'transport'
    });
    expect(entryOf(results).fields.Media.parentKeys).toEqual({ m1: ['L1'] });
  });

  // The validator resolves one level of expansion: a finding two levels down (Property, ListAgent, Office) is filed
  // on the first-level field with the first-level record's key, as before. Its parent is the requested record.
  it('pairs a finding inside a nested expansion as the first-level record under the requested record', () => {
    const nested = { ListingKey: 'L1', ListAgent: { MemberKey: 'A1', Office: { OfficeKey: 'O1', NotInTheMetadata: 'x' } } };
    const entry = entryOf(resultsOf([page(nested)]));

    expect(Object.keys(entry.fields)).toEqual(['ListAgent']);
    expect(entry.fields.ListAgent.sourceModel).toBe('Member');
    expect(entry.fields.ListAgent.keys).toEqual(['A1']);
    expect(entry.fields.ListAgent.parentKeys).toEqual({ A1: ['L1'] });
  });

  it('takes a key that reads like an object property for what it is, a key', () => {
    const entry = entryOf(resultsOf([page(listing('constructor', ['__proto__', 'toString'])), page(listing('__proto__', ['toString']))]));

    expect(entry.fields.Media.keys).toEqual(expect.arrayContaining(['toString']));
    expect(JSON.parse(JSON.stringify(entry.fields.Media.parentKeys)).toString).toEqual(['__proto__', 'constructor']);
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it('changes no count and no total', () => {
    const counts = SEEDS.map(seed => {
      const results = resultsOf(shuffled(PAGES, seed));
      const report = reportOf(results);
      const entry = entryOf(results);
      return {
        totalErrors: report.totalErrors,
        totalWarnings: report.totalWarnings,
        entry: entry.count,
        entryKeyField: entry.keyField,
        entryKeys: entry.keys,
        fields: Object.entries(entry.fields).map(([name, field]) => `${name}=${field.count}`)
      };
    });
    expect(distinctResults(counts)).toBe(1);
    // Twelve expanded Media records, one finding each; no record of the requested resource has a finding of its own.
    expect(counts[0]).toEqual({
      totalErrors: 12,
      totalWarnings: 0,
      entry: 12,
      entryKeyField: undefined,
      entryKeys: [],
      fields: ['Media=12']
    });
  });

  it('adds nothing to a warning on an expanded record, which lists no keys', () => {
    const jsonPayload = {
      '@reso.context': 'urn:reso:metadata:2.0:resource:property',
      value: [{ ListingKey: 'L1', Media: [{ MediaKey: 'm1', ShortDescription: 'x'.repeat(5000) }] }]
    };
    const report = reportOf(
      validate({ jsonSchema: schema, jsonPayload, resourceName: 'Property', version: '2.0', errorMap: {}, acquisition: 'rcf' })
    );
    const warned = Object.values(report.warnings).map(({ resources }) => resources.Property?.fields?.Media);

    // The node as it was: a length warning on the expanded Media record, with no key and so no parent.
    expect(warned.map(field => JSON.stringify(field))).toEqual([
      JSON.stringify({ count: 1, sourceModel: 'Media', sourceModelField: 'ShortDescription' })
    ]);
  });
});
