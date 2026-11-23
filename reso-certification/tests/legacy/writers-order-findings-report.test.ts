import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEEDS, distinctResults, shuffled } from '../helpers/shuffle.js';

const require = createRequire(import.meta.url);
const { generateJsonSchema, validate, combineErrors } = require(resolve(import.meta.dirname, '../../src/legacy/lib/schema/index.js'));
const { mergeSchemaValidationResults } = require(resolve(import.meta.dirname, '../../src/legacy/lib/replication/schema-results.js'));
const { getReferenceMetadata } = require(resolve(import.meta.dirname, '../../src/etl/index.cjs'));

/**
 * The schema findings report (the errors file and the warnings file) is written in one order, whatever order the
 * pages arrive in and whichever strategy is merged first.
 *
 * Its messages, resources, fields, lookup values and recorded values were in the order they were first met, and its
 * key lists in the order the records arrived. The same findings in another order gave a different file.
 *
 * The rule: every name (message, resource, field, lookup value, recorded value) and every key list is sorted,
 * comparing by UTF-16 code unit. The report writer has no metadata, and most of what it names is exactly what the
 * metadata does not list, so there is no metadata order to follow here.
 */

type Json = Record<string, unknown>;
interface Page {
  readonly resourceName: string;
  readonly jsonPayload: Json;
}
interface FieldNode {
  readonly lookups?: Record<string, unknown>;
  readonly values?: Record<string, unknown>;
  readonly keys?: ReadonlyArray<string>;
}
interface ResourceNode {
  readonly keys?: ReadonlyArray<string>;
  readonly fields: Record<string, FieldNode>;
}
type Section = Record<string, { readonly resources: Record<string, ResourceNode> }>;
interface Report {
  readonly totalErrors: number;
  readonly totalWarnings: number;
  readonly errors: Section;
  readonly warnings: Section;
}

const property = (records: ReadonlyArray<Json>, context?: string): Page => ({
  resourceName: 'Property',
  jsonPayload: { ...(context ? { '@reso.context': context } : {}), value: records }
});
const member = (records: ReadonlyArray<Json>, context?: string): Page => ({
  resourceName: 'Member',
  jsonPayload: { ...(context ? { '@reso.context': context } : {}), value: records }
});

/** Each page meets findings no other page does, so the order of the pages decides the order they are first met in. */
const PAGES: ReadonlyArray<Page> = [
  property([
    { ListingKey: 'L9', ZNotAdvertised: 1 },
    { ListingKey: 'L2', BedroomsTotal: 'three' }
  ]),
  property([
    { ListingKey: 'L1', ANotAdvertised: 1, BedroomsTotal: 'two' },
    { ListingKey: 'L5', StandardStatus: 'Zoned Out' }
  ]),
  property([
    { ListingKey: 'L7', StandardStatus: 'Auction', BathroomsFull: 'one' },
    { ListingKey: 'L3', MNotAdvertised: 1, BedroomsTotal: '' }
  ]),
  property([
    { ListingKey: 'L4', Media: [{ MediaKey: 'X2', MediaLocal: 1 }] },
    { ListingKey: 'L6', Media: [{ MediaKey: 'X1', MediaLocal: 1 }] }
  ]),
  // a context that names another resource: a warning on the transport path
  property([{ ListingKey: 'L8' }], 'urn:reso:metadata:2.0:resource:office'),
  member(
    [
      { MemberKey: 'A2', ZNotAdvertised: 1 },
      { MemberKey: 'A1', BNotAdvertised: 1 }
    ],
    'urn:reso:metadata:1.7:resource:member'
  ),
  member([{ MemberKey: 'A3', MemberLoginId: 5 }])
];

describe('the schema findings report is written in one order, whatever order the pages arrive in', async () => {
  const schema = await generateJsonSchema({ metadataReportJson: getReferenceMetadata('2.0') });

  const resultsOf = (pages: ReadonlyArray<Page>): unknown =>
    pages.reduce(
      (errorMap: unknown, { resourceName, jsonPayload }) =>
        validate({ jsonSchema: schema, jsonPayload, resourceName, version: '2.0', errorMap, acquisition: 'transport' }),
      {}
    );

  /** The report as the file holds it, without the time it was written. */
  const fileOf = (results: unknown): string => {
    const { generatedOn: _generatedOn, ...report } = combineErrors(results);
    return JSON.stringify(report);
  };

  const isSorted = (names: ReadonlyArray<string>): boolean => names.every((name, i) => i === 0 || names[i - 1] < name);

  const report = JSON.parse(fileOf(resultsOf(shuffled(PAGES, 5)))) as Report;

  it('has the findings this file is about: several messages, resources, fields, values and keys', () => {
    expect(Object.keys(report.errors).length).toBeGreaterThanOrEqual(3);
    expect(Object.keys(report.warnings).length).toBeGreaterThanOrEqual(2);
    expect(report.totalErrors).toBeGreaterThanOrEqual(12);
    expect(report.errors['Fields MUST be advertised in the metadata'].resources.Property.keys).toEqual(['L1', 'L3', 'L9']);
    expect(report.errors['Fields MUST be advertised in the metadata'].resources.Property.fields.Media.keys).toEqual(['X1', 'X2']);
  });

  it('writes the same file for every order of the pages', () => {
    expect(distinctResults(SEEDS.map(seed => fileOf(resultsOf(shuffled(PAGES, seed)))))).toBe(1);
  });

  it('writes the same file when two strategies are merged, whichever saw which order and whichever is merged first', () => {
    const files = SEEDS.flatMap(seed => {
      const a = resultsOf(shuffled(PAGES, seed));
      const b = resultsOf(shuffled(PAGES, seed + 100));
      return [fileOf(mergeSchemaValidationResults(a, b)), fileOf(mergeSchemaValidationResults(b, a))];
    });
    expect(distinctResults(files)).toBe(1);
    // every strategy saw the same records, so the merged report is one strategy's report
    expect(files[0]).toBe(fileOf(resultsOf(PAGES)));
  });

  it('sorts every name and every key list by code unit', () => {
    for (const section of [report.errors, report.warnings]) {
      expect(isSorted(Object.keys(section)), 'messages').toBe(true);
      for (const { resources } of Object.values(section)) {
        expect(isSorted(Object.keys(resources)), 'resources').toBe(true);
        for (const resource of Object.values(resources)) {
          expect(isSorted(resource.keys ?? []), 'record keys').toBe(true);
          expect(isSorted(Object.keys(resource.fields)), 'fields').toBe(true);
          for (const field of Object.values(resource.fields)) {
            expect(isSorted(Object.keys(field.lookups ?? {})), 'lookup values').toBe(true);
            expect(isSorted(Object.keys(field.values ?? {})), 'recorded values').toBe(true);
            expect(isSorted(field.keys ?? []), 'expanded record keys').toBe(true);
          }
        }
      }
    }
  });

  it('changes no finding and no count: the same report once every list is sorted', () => {
    // Every leaf of the report with its path, sorted. This holds before the rule too: the rule moves, it changes nothing.
    const leaves = (value: unknown, path = ''): string[] =>
      Array.isArray(value)
        ? value.flatMap(item => leaves(item, `${path}[]`))
        : value && typeof value === 'object'
          ? Object.entries(value).flatMap(([name, inner]) => leaves(inner, `${path}/${name}`))
          : [`${path} = ${JSON.stringify(value)}`];
    const contents = SEEDS.map(seed => leaves(JSON.parse(fileOf(resultsOf(shuffled(PAGES, seed))))).sort());
    expect(distinctResults(contents)).toBe(1);
  });
});
