import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { type RunEvent, WALK_DONE, replicate, runToEnd } from '../src/engine/run.js';
import { referenceModel } from '../src/model/reference.js';
import type { EngineModel } from '../src/model/types.js';
import { createHttpClient } from '../src/sources/http.js';
import { CONTEXT_FIELD, CONTEXT_MESSAGES, checkContext } from '../src/sources/rcf-context.js';
import { type RcfInput, openRcfInput, readPayload, scanRcfInput } from '../src/sources/rcf-read.js';
import { INVALID_CONTEXT_MODEL, RESOURCE_FIELD, planRcf, rcfSource, rcfVersion } from '../src/sources/rcf.js';
import { odataSource } from '../src/sources/source.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import { createFindings } from '../src/validate/findings.js';
import { createValidator } from '../src/validate/schema.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/rcf');

const PROPERTY_CONTEXT = 'urn:reso:metadata:2.0:resource:property';

/** A fresh directory holding these files. */
const inputOf = (files: Readonly<Record<string, unknown>>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'rcf-engine-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
};

const listings = (count: number, from = 1): ReadonlyArray<Record<string, unknown>> =>
  Array.from({ length: count }, (_, index) => ({ ListingKey: `L${from + index}`, City: 'Herndon' }));

const withInput = async <T>(path: string, use: (input: RcfInput) => Promise<T>): Promise<T> => {
  const input = await openRcfInput(path);
  try {
    return await use(input);
  } finally {
    await input.close();
  }
};

const recordsOf = async (input: RcfInput, source: string): Promise<ReadonlyArray<unknown>> => {
  const entry = input.entry(source);
  if (entry === undefined) throw new Error(`no ${source}`);
  const out: unknown[] = [];
  for await (const payload of readPayload(entry)) for await (const record of payload.records) out.push(record);
  return out;
};

describe('reading an RCF input', () => {
  it('lists a directory in name order, zips inside it by entry, and reads each payload header', async () => {
    const dir = inputOf({ 'b/second.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(1) } });
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ '@reso.context': PROPERTY_CONTEXT, value: listings(2) }));
    writeFileSync(join(dir, 'bundle.zip'), readFileSync(join(fixtures, 'bundle.zip')));
    await withInput(dir, async input => {
      expect(input.entries.map(entry => entry.source)).toEqual([
        'a.json',
        'b/second.json',
        'bundle.zip!/p1.json',
        'bundle.zip!/p2.json',
        'bundle.zip!/notrcf.json'
      ]);
      const headers = await scanRcfInput(input);
      // The zip's configuration file carries no context and is no payload.
      expect(headers.map(header => header.source)).toEqual(['a.json', 'b/second.json', 'bundle.zip!/p1.json', 'bundle.zip!/p2.json']);
      expect(headers[0]).toMatchObject({ resource: 'property', version: '2.0', context: PROPERTY_CONTEXT });
    });
  });

  it('reads any payload again by name, in any order, including one whose context follows its records', async () => {
    await withInput(join(fixtures, 'context-last.zip'), async input => {
      const headers = await scanRcfInput(input);
      expect(headers.map(header => [header.source, header.resource])).toEqual([
        ['early.json', 'member'],
        ['late.json', 'property']
      ]);
      expect(await recordsOf(input, 'late.json')).toEqual([{ ListingKey: 'L1' }, { ListingKey: 'L2' }, { ListingKey: 'L3' }]);
      expect(await recordsOf(input, 'early.json')).toEqual([{ MemberKey: 'M1' }]);
      expect(await recordsOf(input, 'late.json')).toHaveLength(3);
    });
  });

  it('reads a directory of single-record files, and refuses an input it cannot read', async () => {
    await withInput(join(fixtures, 'records'), async input => {
      expect((await scanRcfInput(input)).map(header => header.source)).toEqual(['a.json', 'b.json']);
      expect(await recordsOf(input, 'a.json')).toEqual([{ '@reso.context': PROPERTY_CONTEXT, ListingKey: '3', City: 'Vienna' }]);
    });
    await expect(openRcfInput(join(fixtures, 'notes.txt'))).rejects.toThrow(/Unsupported RCF input/);
  });
});

describe('the @reso.context check', () => {
  it('holds an RCF payload to its context: present, well formed and naming the run version', () => {
    expect(checkContext({ context: PROPERTY_CONTEXT, acquisition: 'rcf', version: '2.0', resource: 'Property' })).toEqual([]);
    expect(checkContext({ context: undefined, acquisition: 'rcf' })).toEqual([
      { field: CONTEXT_FIELD, severity: 'error', rule: 'context', message: CONTEXT_MESSAGES.required }
    ]);
    const [malformed] = checkContext({ context: 'urn:reso:metadata:2.0:resource:Property', acquisition: 'rcf' });
    expect(malformed).toMatchObject({ severity: 'error' });
    expect(malformed.message.startsWith(CONTEXT_MESSAGES.malformed)).toBe(true);
    const [mismatch] = checkContext({ context: PROPERTY_CONTEXT, acquisition: 'rcf', version: '2.1.0' });
    expect(mismatch.message).toBe(`${CONTEXT_MESSAGES.versionMismatch}: context "2.0", run "2.1.0"`);
    // Further segments are additional parameters; a field element is no payload context.
    expect(checkContext({ context: `${PROPERTY_CONTEXT}:x:y`, acquisition: 'rcf', version: '2.0' })).toEqual([]);
    expect(checkContext({ context: `${PROPERTY_CONTEXT}:field:City`, acquisition: 'rcf' })).toHaveLength(1);
  });

  it('holds a page from a Web API to it only from Data Dictionary 3.0, and warns before', () => {
    expect(checkContext({ context: undefined, acquisition: 'transport', version: '2.1' })).toEqual([]);
    expect(checkContext({ context: 'nonsense', acquisition: 'transport', version: '2.1' })[0]).toMatchObject({ severity: 'warning' });
    expect(checkContext({ context: undefined, acquisition: 'transport', version: '3.0' })).toEqual([
      { field: CONTEXT_FIELD, severity: 'error', rule: 'context', message: CONTEXT_MESSAGES.requiredTransport }
    ]);
    expect(checkContext({ context: undefined, acquisition: 'transport', version: '3.0', embedded: true })).toEqual([]);
  });
});

describe('planning and running an RCF input', () => {
  let engine: EngineModel;
  beforeAll(async () => {
    engine = await referenceModel('2.0');
  });

  it('builds the model from the Data Dictionary reference, enumerations from CSDL', () => {
    const property = engine.models.get('Property');
    expect(property?.keyFields).toEqual(['ListingKey']);
    const status = property?.fields.get('StandardStatus')?.enumeration;
    expect(status?.kind).toBe('enumType');
    const members = status?.kind === 'enumType' ? engine.enumerations.get(status.typeName)?.members : undefined;
    expect(members?.map(member => member.name)).toContain('ActiveUnderContract');
  });

  it('states the reference as it is: a lookup with no standard values, and a whole-number decimal with its precision', async () => {
    const dd21 = await referenceModel('2.1');
    const property = dd21.models.get('Property');
    const city = property?.fields.get('City');
    expect(city?.typeKind).toBe('enumType');
    expect(city?.enumeration?.kind === 'enumType' ? dd21.enumerations.get(city.enumeration.typeName)?.members : undefined).toEqual([]);
    expect(property?.fields.get('BedroomsTotal')).toMatchObject({ type: 'Edm.Decimal', precision: 3, scale: 0 });
    expect(dd21.undeclaredTypes).toEqual([]);
    // On the RCF path a lookup is still text, and a whole number past the reference's precision is a SHOULD.
    const validator = createValidator(dd21, { acquisition: 'rcf' });
    expect(validator.validate('Property', { ListingKey: 'L1', City: 12345 }).map(v => [v.field, v.severity, v.rule])).toEqual([
      ['City', 'error', 'type']
    ]);
    expect(
      validator.validate('Property', { ListingKey: 'L1', City: 'Anywhere', BedroomsTotal: 1234 }).map(v => [v.field, v.severity])
    ).toEqual([['BedroomsTotal', 'warning']]);
  });

  it('plans one walk per payload and finds what is wrong with each payload once', async () => {
    const dir = inputOf({
      'a-property.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(2) },
      'b-capital.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:Property', value: listings(1, 10) },
      'c-other-version.json': { '@reso.context': 'urn:reso:metadata:2.1:resource:member', value: [{ MemberKey: 'M1' }] },
      'd-unknown.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:nosuchresource', value: [{ X: 1 }] },
      'e-unreadable.json': { '@reso.context': 'not a context', value: [{ X: 1 }] },
      'f-odata.json': { '@odata.context': '$metadata#Member', value: [{ MemberKey: 'M2' }] }
    });
    await withInput(dir, async input => {
      const headers = await scanRcfInput(input);
      expect(rcfVersion(headers)).toBe('2.0');
      const planning = planRcf(engine, headers, { version: rcfVersion(headers) });
      expect(planning.plans.map(plan => [plan.name, plan.model.name])).toEqual([
        ['rcf:a-property.json', 'Property'],
        ['rcf:b-capital.json', 'Property'],
        ['rcf:c-other-version.json', 'Member'],
        ['rcf:f-odata.json', 'Member']
      ]);
      expect(planning.refused).toEqual(['d-unknown.json', 'e-unreadable.json']);
      const found = Object.fromEntries(planning.findings.map(finding => [finding.source, finding]));
      expect(Object.keys(found)).toEqual(['b-capital.json', 'c-other-version.json', 'd-unknown.json', 'e-unreadable.json', 'f-odata.json']);
      expect(found['b-capital.json'].violations.map(violation => violation.field)).toEqual([CONTEXT_FIELD]);
      expect(found['c-other-version.json'].violations[0].message).toContain(CONTEXT_MESSAGES.versionMismatch);
      expect(found['d-unknown.json']).toMatchObject({ model: 'nosuchresource' });
      expect(found['d-unknown.json'].violations.map(violation => violation.field)).toEqual([RESOURCE_FIELD]);
      // The context's own error is the record of a payload it cannot name; a second would count it twice.
      expect(found['e-unreadable.json']).toMatchObject({ model: INVALID_CONTEXT_MODEL });
      expect(found['e-unreadable.json'].violations.map(violation => violation.field)).toEqual([CONTEXT_FIELD]);
      expect(found['f-odata.json'].violations[0].message).toBe(CONTEXT_MESSAGES.required);
    });
  });

  it('holds and validates RCF records as a run holds records from a Web API, payload findings apart', async () => {
    const dir = inputOf({
      'a.json': {
        '@reso.context': PROPERTY_CONTEXT,
        value: [...listings(3), { ListingKey: 'L4', StandardStatus: 'NotAStatus', LocalField: 1, ListPrice: 'cheap' }]
      },
      'b.json': { '@reso.context': 'urn:reso:metadata:2.0:resource:Property', value: listings(2, 5) }
    });
    await withInput(dir, async input => {
      const planning = planRcf(engine, await scanRcfInput(input), { version: '2.0', pageSize: 2 });
      const findings = createFindings();
      for (const finding of planning.findings) findings.addPayload(finding.model, finding.source, finding.violations);
      const store = createMemoryStore();
      const result = await runToEnd({
        engine,
        source: rcfSource(input),
        plans: planning.plans,
        store,
        validator: createValidator(engine, { acquisition: 'rcf' }),
        findings
      });
      expect(result.status).toBe('complete');
      expect(result.walks.map(walk => [walk.walk, walk.pages, walk.records, walk.end])).toEqual([
        ['rcf:a.json', 2, 4, 'done'],
        ['rcf:b.json', 1, 2, 'done']
      ]);
      expect(store.countKeys('Property')).toBe(6);
      expect(result.requests).toEqual([]);
      expect(result.serverCounts.size).toBe(0);
      // On the RCF path a local field and a value outside an enumeration are accepted; a declared field's type is a MUST.
      expect(result.findings.totals()).toEqual({ errors: 1, warnings: 0 });
      expect(result.findings.payloadTotals()).toEqual({ errors: 1, warnings: 0 });
      const rows = result.findings.rows('error');
      expect(rows.map(row => [row.FieldKey, row.Records])).toEqual([
        ['Property.@reso.context', 1],
        ['Property.ListPrice', 1]
      ]);
      expect(rows[0].SampleKeys).toEqual(['b.json']);
    });
  });

  it('resumes a file at the record after the last page it held, and skips a finished one', async () => {
    const dir = inputOf({
      'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(3) },
      'b.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(5, 10) }
    });
    await withInput(dir, async input => {
      const planning = planRcf(engine, await scanRcfInput(input), { version: '2.0', pageSize: 2 });
      const store = createMemoryStore();
      const options = { engine, source: rcfSource(input), plans: planning.plans, store };
      // Stop after the first page of b.json: a.json is done, b.json holds two records.
      const run = replicate(options);
      const pages = { count: 0 };
      for await (const event of run) {
        if (event.type !== 'page') continue;
        pages.count += 1;
        if (pages.count === 3) break;
      }
      expect(store.checkpoint('rcf:a.json')).toEqual(WALK_DONE);
      expect(store.checkpoint('rcf:b.json')).toEqual({ offset: 2 });
      expect(store.countKeys('Property')).toBe(5);

      const events: RunEvent[] = [];
      const resumed = await runToEnd(options, event => events.push(event));
      expect(resumed.resumed).toBe(true);
      expect(resumed.walks.map(walk => [walk.walk, walk.end, walk.records])).toEqual([
        ['rcf:a.json', 'skipped', 0],
        ['rcf:b.json', 'done', 3]
      ]);
      expect(events.find(event => event.type === 'walk-start')).toMatchObject({ walk: 'rcf:b.json', resumedFrom: { offset: 2 } });
      expect(store.countKeys('Property')).toBe(8);
    });
  });

  it('refuses to read a walk from a source of the other kind', async () => {
    const dir = inputOf({ 'a.json': { '@reso.context': PROPERTY_CONTEXT, value: listings(1) } });
    await withInput(dir, async input => {
      const [plan] = planRcf(engine, await scanRcfInput(input)).plans;
      expect(() => odataSource(createHttpClient(), 'http://localhost:1').pages(plan)).toThrow(/reads RESO Common Format files/);
      const odataPlan = { ...plan, strategy: { kind: 'nextLink' as const, maxPageSize: 10 } };
      await expect(rcfSource(input).pages(odataPlan).next()).rejects.toThrow(/walks a Web API/);
    });
  });
});
