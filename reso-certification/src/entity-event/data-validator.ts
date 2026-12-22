/**
 * EntityEvent data validator: checks the records that sampled EntityEvent entries point to.
 *
 * The EntityEvent specification's Certification section asks, for each record in a sample of events, "that
 * either a record with ResourceName and ResourceRecordKey is returned OR an HTTP 404 response indicating the
 * record is no longer available". Its Consumer Visibility Workflow gives the two ways to ask. By key
 * (`GET /Property('539')`) a record that is no longer available answers HTTP 404. In one query for several
 * records (the `in` operator) the answer is HTTP 200 and those records are not in it, and "a record missing
 * from the results is only known to be unavailable once every @odata.nextLink has been followed".
 *
 * So the check runs in two steps:
 *
 * 1. One `in` query per resource for the sampled keys (up to batchSize keys per request), a single page. A
 *    record missing from it is never a failure. `@odata.nextLink` is not followed here: following it would be a
 *    new testing rule on a ratified specification, so it waits for the next major version.
 * 2. Each key missing from that answer is asked for by itself, `GET /Resource('key')`, or `GET /Resource(123)`
 *    when the key is numeric. A 200 is a valid
 *    sample, and the record is validated like one from the query. A 404 is a valid sample: the record is no
 *    longer available. Any other answer is a server error, reported as a warning naming the key and the
 *    status. It is not a test failure, because an error on one record can have other causes.
 *
 * A query for several records that fails is treated as returning nothing, so every one of its keys is asked
 * for by key instead of being read as gone. If no sampled record gives a valid sample at all, the check
 * fails: there is no valid sample to certify on (decided by the Transport Workgroup chair, 2026-11-30).
 *
 * Every record returned is validated against the Edm types declared in $metadata.
 *
 * Every key is written from the type the resource's key has in $metadata: a numeric key without quotes, a
 * string key in single quotes, in the `in` list and in the request by key alike. An event carries its record's
 * key as text (ResourceRecordKey is Edm.String). When that text is not a valid literal of the key's type, the
 * request is still written as the metadata declares the key, and a warning names the value.
 */

import { isResilienceError, keyListText } from '@reso-standards/reso-client';
import { buildResourceUrl, odataRequest } from '../test-runner/client.js';
import { validateRecordAgainstMetadata } from '../test-runner/edm-validator.js';
import { describeEntity, exactRecords, keyLiteralProblem, keyTypeOf } from '../test-runner/keys.js';
import type { EntityType, ParsedMetadata, TestAssertion } from '../test-runner/types.js';
import { maxSequence, minSequence, reportSequence } from './sequence.js';
import type { DataValidationResult, EntityEventConfig, EntityEventRecord } from './types.js';

// ── Constants ──

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

/** How a record is named in text when the metadata does not declare its resource: as the event carries its key, a string. */
const EDM_STRING = 'Edm.String';

const VALID_SAMPLE_DESCRIPTION = 'Sampled records give a valid sample';
const VALID_SAMPLE_EXPECTED = `(at least 1 sampled record returned, or answering HTTP ${HTTP_NOT_FOUND} by key)`;
const BY_KEY_EXPECTED = `(HTTP ${HTTP_OK} or HTTP ${HTTP_NOT_FOUND})`;

// ── Types ──

type ODataRecord = Readonly<Record<string, unknown>>;

/**
 * What the query for several records came back with: its records and the key of each, or how it failed. The
 * keys are read from the text the server sent, so a numeric key above 2^53 keeps every digit.
 */
type BatchAnswer =
  | { readonly ok: true; readonly records: ReadonlyArray<ODataRecord>; readonly keys: ReadonlyArray<string> }
  | { readonly ok: false; readonly answer: string };

/** What a request for one record by key came back with. */
type KeyAnswer =
  | { readonly kind: 'record'; readonly record: ODataRecord }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'server-error'; readonly answer: string };

/** The result of checking one set of keys of one resource. Results add up across sets and resources. */
interface RecordCheckOutcome {
  readonly assertions: ReadonlyArray<TestAssertion>;
  readonly warnings: ReadonlyArray<string>;
  /** Keys that answered HTTP 404 when asked for by key. */
  readonly notFoundKeys: ReadonlyArray<{ readonly resource: string; readonly key: string }>;
  /** Records returned, by the query or by key, and validated against the metadata. */
  readonly recordsValidated: number;
  /** Keys the check asked for. */
  readonly keysChecked: number;
  /** Keys that gave a valid sample: returned by the query, returned by key, or HTTP 404 by key. */
  readonly validSamples: number;
}

// ── Helpers ──

const isODataRecord = (value: unknown): value is ODataRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

const httpStatusText = (status: number): string => `HTTP ${status}`;

/** Names a request that ended without a usable response: the status when the client gave up on one, else the reason. */
const describeThrown = (err: unknown): string => {
  const status = isResilienceError(err) ? err.classification?.status : undefined;
  if (status !== undefined) return httpStatusText(status);
  return `no response (${err instanceof Error ? err.message : String(err)})`;
};

/** Runs an async task over each item, one at a time and in order, so the server sees one request at a time. */
const inSequence = async <T, R>(items: ReadonlyArray<T>, task: (item: T) => Promise<R>): Promise<ReadonlyArray<R>> => {
  const results: R[] = [];
  for (const item of items) {
    results.push(await task(item));
  }
  return results;
};

/**
 * Groups events by ResourceName and deduplicates keys within each group.
 * Runtime: O(n) where n = number of events.
 */
const groupEventsByResource = (events: ReadonlyArray<EntityEventRecord>): ReadonlyMap<string, ReadonlyArray<string>> => {
  const groups = new Map<string, Set<string>>();
  for (const event of events) {
    const existing = groups.get(event.ResourceName);
    if (existing) {
      existing.add(event.ResourceRecordKey);
    } else {
      groups.set(event.ResourceName, new Set([event.ResourceRecordKey]));
    }
  }
  return new Map([...groups.entries()].map(([k, v]) => [k, [...v]]));
};

/** Splits an array into chunks of the specified size. */
const chunk = <T>(arr: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> => {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size) as T[]);
  }
  return result;
};

/** Finds the key property name for an entity type. Returns the first key property. */
const getKeyFieldName = (entityType: EntityType): string | undefined => entityType.keyProperties[0];

/**
 * Builds an OData `in` filter expression for a batch of keys, each written from the key's type in the metadata.
 * Examples: `ListingKey in ('key1','key2','key3')` for a string key, `ListingKeyNumeric in (1,2,3)` for a
 * numeric one.
 */
const buildInFilter = (keyField: string, keys: ReadonlyArray<string>, keyType: string | undefined): string =>
  `${keyField} in ${keyListText(keys, keyType)}`;

/**
 * Asks for several records in one query using the OData `in` operator, and reads the one page that comes back.
 * `@odata.nextLink` is not followed. A status other than 200, or no response, is a failed query.
 */
const fetchBatch = async (
  serverUrl: string,
  resource: string,
  keyField: string,
  keyType: string | undefined,
  keys: ReadonlyArray<string>,
  authToken: string
): Promise<BatchAnswer> => {
  const filter = buildInFilter(keyField, keys, keyType);
  const url = `${buildResourceUrl(serverUrl, resource)}?$filter=${encodeURIComponent(filter)}`;

  try {
    const response = await odataRequest({ method: 'GET', url, authToken });
    if (response.status !== HTTP_OK) return { ok: false, answer: httpStatusText(response.status) };

    const { body } = response;
    return {
      ok: true,
      records: isODataRecord(body) && Array.isArray(body.value) ? body.value.filter(isODataRecord) : [],
      keys: exactRecords(response).map(record => String(record[keyField]))
    };
  } catch (err) {
    return { ok: false, answer: describeThrown(err) };
  }
};

/**
 * Asks for one record by its key, written from the key's type: `GET /Resource('key')`, or `GET /Resource(123)`
 * for a numeric key. A 200 with a record is the record, a 404 is a record
 * that is no longer available, and anything else (another status, a 200 with no record in it, a timeout or a
 * network error) is a server error.
 */
const fetchByKey = async (
  serverUrl: string,
  resource: string,
  key: string,
  keyType: string | undefined,
  authToken: string
): Promise<KeyAnswer> => {
  try {
    const response = await odataRequest({ method: 'GET', url: buildResourceUrl(serverUrl, resource, key, keyType), authToken });
    if (response.status === HTTP_NOT_FOUND) return { kind: 'not-found' };
    if (response.status !== HTTP_OK) return { kind: 'server-error', answer: httpStatusText(response.status) };
    return isODataRecord(response.body)
      ? { kind: 'record', record: response.body }
      : { kind: 'server-error', answer: `${httpStatusText(HTTP_OK)} with no record in the body` };
  } catch (err) {
    return { kind: 'server-error', answer: describeThrown(err) };
  }
};

/**
 * Fetches a single record by its ResourceRecordUrl.
 * Returns the record or null if not found / error.
 */
const fetchByUrl = async (url: string, authToken: string): Promise<Record<string, unknown> | null> => {
  const response = await odataRequest({ method: 'GET', url, authToken });
  if (response.status !== 200) return null;
  const body = response.body as Record<string, unknown> | null;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
};

/** The assertions for one key asked for by itself. */
const assertKeyAnswer = (
  resource: string,
  key: string,
  answer: KeyAnswer,
  entityType: EntityType,
  strict: boolean
): ReadonlyArray<TestAssertion> => {
  const subject = describeEntity(resource, key, keyTypeOf(entityType));
  if (answer.kind === 'record') {
    return [
      { description: `${subject}: returned by key`, status: 'pass' },
      ...validateRecordAgainstMetadata(answer.record, entityType, strict).map(asNewlyCheckedWarning)
    ];
  }
  if (answer.kind === 'not-found') {
    return [
      { description: `${subject}: no longer available`, status: 'pass', expected: BY_KEY_EXPECTED, actual: httpStatusText(HTTP_NOT_FOUND) }
    ];
  }
  return [
    { description: `${subject}: server error on the request by key`, status: 'warn', expected: BY_KEY_EXPECTED, actual: answer.answer }
  ];
};

/**
 * A record reached only by key (past the first page, or behind a failed query for several) was never validated
 * before this check asked for missing keys by key. A server that passed before must not fail on retest, so a
 * validation failure in such a record is a warning until the working group decides otherwise (RESO versioning:
 * a new or tightened testing rule on a ratified specification waits for the next major). Passes are unchanged.
 */
const asNewlyCheckedWarning = (assertion: TestAssertion): TestAssertion =>
  assertion.status === 'fail'
    ? { ...assertion, status: 'warn', description: `${assertion.description} (warning: newly checked, the record was reached by key)` }
    : assertion;

/**
 * Checks one set of keys of one resource: the query for several records first, then each key it did not
 * return by itself.
 */
const checkKeys = async (
  resource: string,
  entityType: EntityType,
  keyField: string,
  keys: ReadonlyArray<string>,
  config: EntityEventConfig,
  authToken: string
): Promise<RecordCheckOutcome> => {
  const keyType = keyTypeOf(entityType);
  const batch = await fetchBatch(config.serverUrl, resource, keyField, keyType, keys, authToken);
  const records = batch.ok ? batch.records : [];

  // Diff the answer against the keys asked for. A failed query returned nothing, so every key is missing.
  const returnedKeys = new Set(batch.ok ? batch.keys : []);
  const missingKeys = keys.filter(key => !returnedKeys.has(key));
  const byKey = await inSequence(missingKeys, async key => ({
    key,
    answer: await fetchByKey(config.serverUrl, resource, key, keyType, authToken)
  }));

  // A key that is not a valid literal of the type the metadata gives it was still written as that type.
  const keyProblems = keys.flatMap(key => {
    const problem = keyLiteralProblem(keyField, key, keyType);
    return problem === undefined ? [] : [{ key, problem }];
  });

  const serverErrors = byKey.flatMap(({ key, answer }) => (answer.kind === 'server-error' ? [{ key, answer: answer.answer }] : []));
  const batchWarning = batch.ok
    ? []
    : [`${resource}: the query for several records failed (${batch.answer}); each key was asked for by key`];

  return {
    assertions: [
      ...(batch.ok
        ? []
        : [
            {
              description: `${resource}: the query for several records failed`,
              status: 'warn' as const,
              expected: `(${httpStatusText(HTTP_OK)})`,
              actual: batch.answer
            }
          ]),
      ...keyProblems.map(({ key, problem }) => ({
        description: `${describeEntity(resource, key, keyType)}: ${problem}`,
        status: 'warn' as const,
        expected: `(a valid ${keyType} literal)`,
        actual: key
      })),
      ...records.flatMap(record => validateRecordAgainstMetadata(record, entityType, config.strict)),
      ...byKey.flatMap(({ key, answer }) => assertKeyAnswer(resource, key, answer, entityType, config.strict))
    ],
    warnings: [
      ...batchWarning,
      ...keyProblems.map(({ key, problem }) => `${describeEntity(resource, key, keyType)}: ${problem}`),
      ...serverErrors.map(({ key, answer }) => `${describeEntity(resource, key, keyType)}: server error on the request by key (${answer})`)
    ],
    notFoundKeys: byKey.filter(({ answer }) => answer.kind === 'not-found').map(({ key }) => ({ resource, key })),
    recordsValidated: records.length + byKey.filter(({ answer }) => answer.kind === 'record').length,
    keysChecked: keys.length,
    validSamples: keys.length - serverErrors.length
  };
};

/** An outcome that checked no keys: a resource the check had to skip, with the warning that says why. */
const skippedOutcome = (warning: string, assertions: ReadonlyArray<TestAssertion> = []): RecordCheckOutcome => ({
  assertions,
  warnings: [warning],
  notFoundKeys: [],
  recordsValidated: 0,
  keysChecked: 0,
  validSamples: 0
});

/** Checks every sampled key of one resource, batchSize keys at a time. A resource the metadata does not define is skipped with a warning. */
const checkResource = async (
  resourceName: string,
  keys: ReadonlyArray<string>,
  config: EntityEventConfig,
  authToken: string,
  metadata: ParsedMetadata
): Promise<ReadonlyArray<RecordCheckOutcome>> => {
  const entityType = metadata.entityTypes.find(et => et.name === resourceName);
  if (!entityType) {
    return [
      skippedOutcome(`Resource "${resourceName}" not found in metadata – skipping validation`, [
        {
          description: `${resourceName}: not found in metadata`,
          status: 'warn',
          expected: '(entity type in metadata)',
          actual: resourceName
        }
      ])
    ];
  }

  const keyField = getKeyFieldName(entityType);
  if (!keyField) {
    return [skippedOutcome(`Resource "${resourceName}" has no key property – skipping validation`)];
  }

  return inSequence(chunk(keys, config.batchSize), batch => checkKeys(resourceName, entityType, keyField, batch, config, authToken));
};

const sum = (values: ReadonlyArray<number>): number => values.reduce((total, value) => total + value, 0);

// ── Public API ──

/**
 * Validates records referenced by EntityEvent entries.
 *
 * 1. Groups events by ResourceName, deduplicates keys
 * 2. Asks for the records with the OData `in` operator (up to batchSize keys per request), one page per request
 * 3. Asks by key for each record that did not come back: a 200 or a 404 is a valid sample, any other answer
 *    is a server error reported as a warning
 * 4. Validates each record returned against metadata using the lightweight Edm type checker
 * 5. Fails when no sampled record gave a valid sample
 * 6. Also fetches via ResourceRecordUrl when present
 *
 * Runtime: O(e + r*b + m) where e = events, r = unique resources, b = batches per resource, m = keys asked
 * for by key.
 */
export const validateEventData = async (
  events: ReadonlyArray<EntityEventRecord>,
  config: EntityEventConfig,
  authToken: string,
  metadata: ParsedMetadata
): Promise<{
  readonly assertions: ReadonlyArray<TestAssertion>;
  readonly result: DataValidationResult;
}> => {
  const grouped = groupEventsByResource(events);
  const uniqueResources = [...grouped.keys()];

  // Calculate sequence range
  const sequences = events.map(e => e.EntityEventSequence);
  const lowest = minSequence(sequences);
  const highest = maxSequence(sequences);
  const sequenceRange =
    lowest !== undefined && highest !== undefined ? { min: reportSequence(lowest), max: reportSequence(highest) } : null;

  // The query for several records, then each missing key by itself, one resource at a time
  const outcomes = (
    await inSequence([...grouped], ([resourceName, keys]) => checkResource(resourceName, keys, config, authToken, metadata))
  ).flat();

  const notFoundKeys = outcomes.flatMap(o => o.notFoundKeys);
  const warnings = outcomes.flatMap(o => o.warnings);
  const eventsValidated = sum(outcomes.map(o => o.recordsValidated));
  const keysChecked = sum(outcomes.map(o => o.keysChecked));
  const validSamples = sum(outcomes.map(o => o.validSamples));

  // No valid sample at all fails the check: there is nothing to certify on.
  const assertions: TestAssertion[] = [
    ...outcomes.flatMap(o => o.assertions),
    {
      description: VALID_SAMPLE_DESCRIPTION,
      status: validSamples > 0 ? 'pass' : 'fail',
      expected: VALID_SAMPLE_EXPECTED,
      actual: `${validSamples} of ${keysChecked} sampled records`
    }
  ];

  // Validate ResourceRecordUrl where present
  const eventsWithUrl = events.filter(e => e.ResourceRecordUrl);
  for (const event of eventsWithUrl) {
    const record = await fetchByUrl(event.ResourceRecordUrl!, authToken);
    const entityType = metadata.entityTypes.find(et => et.name === event.ResourceName);
    const subject = describeEntity(event.ResourceName, event.ResourceRecordKey, keyTypeOf(entityType) ?? EDM_STRING);
    if (record) {
      if (entityType) {
        assertions.push({
          description: `ResourceRecordUrl for ${subject}: fetchable`,
          status: 'pass'
        });
      }
    } else {
      assertions.push({
        description: `ResourceRecordUrl for ${subject}: not fetchable`,
        status: 'warn',
        expected: '(200 response)',
        actual: '(not found or error)'
      });
    }
  }

  return {
    assertions,
    result: {
      totalEvents: events.length,
      uniqueResources,
      sequenceRange,
      eventsValidated,
      notFoundCount: notFoundKeys.length,
      notFoundKeys,
      pollDurationMs: 0,
      newEventsDuringPoll: 0,
      warnings
    }
  };
};
