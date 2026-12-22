import { describe, expect, it } from 'vitest';
import type { ODataRequester } from '../../src/test-runner/requester.js';
import type { EntityType, ODataResponse } from '../../src/test-runner/types.js';
import { buildScenarioQuery } from '../../src/web-api-core/queries.js';
import { resolveTestParams } from '../../src/web-api-core/sampling.js';
import type { StructuralScenario } from '../../src/web-api-core/scenarios.js';
import type { StandardMap } from '../../src/web-api-core/standard-map.js';
import { runStructuralScenario } from '../../src/web-api-core/test-runner.js';

/**
 * Fetch by key on a resource whose key is numeric.
 *
 * Web API Core 2.5.3: "How the key is referenced depends on its type." The key's type comes from the server's
 * metadata. A numeric key is written without quotes, `EntityEvent(16306586587758593)`, and a string key in single
 * quotes. The key value is the one the server sent: an Edm.Int64 above 2^53 is not the number it rounds to.
 *
 * The server here follows its metadata. A key written as the wrong type is answered 400, and a key no record has
 * is answered 404, which is what the rounded value gets.
 */

const SERVER = 'http://x';
const HEADERS = { 'odata-version': '4.01' };
const FETCH_BY_KEY: StructuralScenario = {
  tag: 'fetch-by-key',
  name: 'Fetch by key field',
  category: 'structural',
  assertion: 'fetch-by-key',
  minVersion: '2.0.0'
};

const standardMap: StandardMap = {
  isStandardField: () => true,
  isStandardValue: () => false,
  standardValues: () => new Set<string>(),
  standardValuesForField: () => undefined,
  isClosedEnumField: () => false
};

const entityType = (name: string, keyField: string, keyType: string): EntityType => ({
  name,
  keyProperties: [keyField],
  properties: [
    { name: keyField, type: keyType },
    { name: 'ResourceName', type: 'Edm.String' }
  ]
});

/** A response as the client builds one: the text the server sent, and that text read by JSON.parse. */
const answer = (status: number, text: string): ODataResponse => ({
  status,
  headers: HEADERS,
  body: text === '' ? null : JSON.parse(text),
  rawBody: text
});

/**
 * A server with one resource. Its records are JSON text, so a numeric key has every digit on the wire. `numeric`
 * says how the key must be written: bare when true, in single quotes when false.
 */
const serverOf = (
  resource: string,
  keyField: string,
  numeric: boolean,
  records: ReadonlyArray<{ readonly key: string; readonly json: string }>
): { readonly requester: ODataRequester; readonly calls: string[] } => {
  const calls: string[] = [];
  const byKey = new RegExp(`^${SERVER}/${resource}\\((.*)\\)$`);
  return {
    calls,
    requester: {
      request: async ({ url }) => {
        calls.push(url);
        const written = decodeURIComponent(url).match(byKey)?.[1];
        if (written === undefined) return answer(200, `{"value":[${records.map(r => r.json).join(',')}]}`);
        const quoted = /^'.*'$/.test(written);
        if (quoted === numeric) return answer(400, '{"error":{"code":"400","message":"The key literal is not valid for its type"}}');
        const key = quoted ? written.slice(1, -1).replaceAll("''", "'") : written;
        const record = records.find(r => r.key === key);
        return record ? answer(200, record.json) : answer(404, '');
      }
    }
  };
};

const fetchByKey = async (type: EntityType, server: { readonly requester: ODataRequester; readonly calls: string[] }) => {
  const params = await resolveTestParams(SERVER, type.name, type, 'tok', [], standardMap, undefined, server.requester);
  const query = buildScenarioQuery(SERVER, type.name, FETCH_BY_KEY, params);
  if (!query) throw new Error('no fetch-by-key query was built');
  const result = await runStructuralScenario(SERVER, type.name, 'fetch-by-key', query, params, 'tok', 0, server.requester);
  return { params, query, result };
};

describe('fetch-by-key on a numeric key', () => {
  const SEQUENCE = '16306586587758593';
  const eventJson = (sequence: string): string => `{"EntityEventSequence":${sequence},"ResourceName":"Property"}`;
  const EntityEvent = entityType('EntityEvent', 'EntityEventSequence', 'Edm.Int64');

  it('takes the key type from the metadata and the exact key value from the response', async () => {
    // JSON.parse reads this sequence as its even neighbor, which is not a record the server has.
    expect(String(JSON.parse(SEQUENCE))).toBe('16306586587758592');
    const server = serverOf('EntityEvent', 'EntityEventSequence', true, [{ key: SEQUENCE, json: eventJson(SEQUENCE) }]);

    const { params } = await fetchByKey(EntityEvent, server);

    expect(params.keyType).toBe('Edm.Int64');
    expect(params.keyValue).toBe(SEQUENCE);
  });

  it('requests the record without quotes and passes', async () => {
    const server = serverOf('EntityEvent', 'EntityEventSequence', true, [{ key: SEQUENCE, json: eventJson(SEQUENCE) }]);

    const { query, result } = await fetchByKey(EntityEvent, server);

    expect(query.url).toBe(`${SERVER}/EntityEvent(${SEQUENCE})`);
    expect(server.calls.at(-1)).toBe(`${SERVER}/EntityEvent(${SEQUENCE})`);
    expect(result.assertions.filter(a => !a.passed)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.assertions.map(a => a.message)).toContain(`Key EntityEventSequence=${SEQUENCE} returned`);
  });

  it('requests a small numeric key without quotes too', async () => {
    const server = serverOf('EntityEvent', 'EntityEventSequence', true, [{ key: '42', json: eventJson('42') }]);

    const { query, result } = await fetchByKey(EntityEvent, server);

    expect(query.url).toBe(`${SERVER}/EntityEvent(42)`);
    expect(result.passed).toBe(true);
  });

  it('writes a sampled value that is not a number as the metadata declares the key, and says so', async () => {
    // The metadata says Edm.Int64 and the server sent text. The request is not quoted as a fallback.
    const json = '{"EntityEventSequence":"abc","ResourceName":"Property"}';
    const server = serverOf('EntityEvent', 'EntityEventSequence', true, [{ key: 'abc', json }]);

    const { query, result } = await fetchByKey(EntityEvent, server);

    expect(query.url).toBe(`${SERVER}/EntityEvent(abc)`);
    const message = result.assertions.map(a => a.message).join(' ');
    expect(message).toContain('EntityEventSequence is Edm.Int64 in the metadata');
    expect(message).toContain('"abc" is not a valid Edm.Int64 literal');
  });
});

describe('fetch-by-key on a string key', () => {
  const Property = entityType('Property', 'ListingKey', 'Edm.String');
  const propertyJson = (key: string): string => JSON.stringify({ ListingKey: key, ResourceName: 'Property' });

  it('requests the record in single quotes and passes', async () => {
    const server = serverOf('Property', 'ListingKey', false, [{ key: 'ABC123', json: propertyJson('ABC123') }]);

    const { params, query, result } = await fetchByKey(Property, server);

    expect(params.keyType).toBe('Edm.String');
    expect(query.url).toBe(`${SERVER}/Property('ABC123')`);
    expect(result.passed).toBe(true);
  });

  it('quotes a string key that is all digits', async () => {
    const server = serverOf('Property', 'ListingKey', false, [{ key: '12345', json: propertyJson('12345') }]);

    const { query, result } = await fetchByKey(Property, server);

    expect(query.url).toBe(`${SERVER}/Property('12345')`);
    expect(result.passed).toBe(true);
  });

  it('doubles a single quote inside the key and percent-encodes it', async () => {
    const key = "O'Brien Way";
    const server = serverOf('Property', 'ListingKey', false, [{ key, json: propertyJson(key) }]);

    const { query, result } = await fetchByKey(Property, server);

    expect(query.url).toBe(`${SERVER}/Property('O''Brien%20Way')`);
    expect(result.passed).toBe(true);
  });
});
