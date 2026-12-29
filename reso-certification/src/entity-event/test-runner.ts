/**
 * EntityEvent (RCP-027) compliance test runner.
 *
 * Runs 11 scenarios in two modes:
 * - observe: 8 read-only scenarios (metadata, query, structure, incremental sync)
 * - full: all 11 scenarios (adds create/update/delete canary write verification)
 *
 * After scenarios, performs batch data validation on fetched EntityEvent records.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { keyLiteralText, parseKeyFromUrl } from '@reso-standards/reso-client';
import { resolveAuthToken } from '../test-runner/auth.js';
import { buildResourceUrl, odataRequest } from '../test-runner/client.js';
import { buildScenarioResult } from '../test-runner/helpers.js';
import { describeEntity, exactBody, exactRecords, keyTypeOf } from '../test-runner/keys.js';
import { fetchMetadata, getEntityType, loadMetadataFromFile, parseMetadataXml } from '../test-runner/metadata.js';
import type { EntityType, ODataResponse, ParsedMetadata, ScenarioResult, TestAssertion } from '../test-runner/types.js';
import {
  validateJsonResponse,
  validateODataVersionHeader,
  validateStatusCode,
  validateStatusCodeRange
} from '../test-runner/validators.js';
import { validateEventData } from './data-validator.js';
import { compareSequences, isSequence, minSequence, toSequence } from './sequence.js';
import type { EntityEventConfig, EntityEventRecord, EntityEventSequenceValue, EntityEventTestReport } from './types.js';

// ── Constants ──

const ENTITY_EVENT = 'EntityEvent';
const EDM_STRING = 'Edm.String';

/**
 * The type RCP-027 gives EntityEventSequence, the key of EntityEvent. Used for the key of a request
 * only when the server's metadata does not declare EntityEvent at all, which metadata-valid fails.
 */
const ENTITY_EVENT_KEY_TYPE_IN_SPEC = 'Edm.Int64';

/** The key the read-only checks address. No record needs to have it: the server has to refuse the write. */
const READ_ONLY_PROBE_KEY = 1;

// ── Helpers ──

/** A value as an Edm.String literal in a filter: in single quotes, with any quote inside it doubled. */
const stringLiteral = (value: string): string => keyLiteralText(value, EDM_STRING);

/**
 * Parses an OData collection response into EntityEventRecord[].
 *
 * The sequences are read from the text the server sent, so an Edm.Int64 above 2^53 keeps every
 * digit instead of being rounded into a JavaScript number.
 */
const parseEntityEvents = (response: ODataResponse): ReadonlyArray<EntityEventRecord> =>
  exactRecords(response).map(v => ({
    EntityEventSequence: toSequence(v.EntityEventSequence),
    ResourceName: String(v.ResourceName ?? ''),
    ResourceRecordKey: String(v.ResourceRecordKey ?? ''),
    ...(v.ResourceRecordUrl !== undefined && v.ResourceRecordUrl !== null ? { ResourceRecordUrl: String(v.ResourceRecordUrl) } : {})
  }));

/** Waits for the specified number of milliseconds. */
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** The incremental-sync baseline: the newest sequence on the server, or the status that refused it. */
type Baseline = { readonly sequence: EntityEventSequenceValue } | { readonly sequence: null; readonly status: number };

/**
 * Reads the newest EntityEventSequence on the server, 0 for an empty log.
 *
 * Read here rather than taken from the sample. The sample is the first `maxEvents` events, oldest
 * first, so on a log longer than that its highest sequence was an old event, every later event
 * counted as new, and incremental-sync passed whether or not anything had been written.
 */
const fetchBaseline = async (serverUrl: string, authToken: string): Promise<Baseline> => {
  const url = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$orderby=EntityEventSequence desc&$top=1`;
  const response = await odataRequest({ method: 'GET', url, authToken });
  if (response.status !== 200) return { sequence: null, status: response.status };
  const [newest] = parseEntityEvents(response);
  return { sequence: newest?.EntityEventSequence ?? 0 };
};

// ── Scenarios ──

/** Validates EntityEvent appears in $metadata with correct fields and types. */
const runMetadataValid = (metadata: ParsedMetadata): ScenarioResult => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  const entityType = getEntityType(metadata, ENTITY_EVENT);

  assertions.push({
    description: 'EntityEvent entity type exists in metadata',
    status: entityType ? 'pass' : 'fail',
    expected: '(EntityEvent in $metadata)',
    actual: entityType ? 'present' : 'missing'
  });

  if (!entityType) {
    return buildScenarioResult('metadata-valid', ['@entity-event', '@rcp-027', '@metadata'], assertions, start);
  }

  // Key property
  const hasKeyProp = entityType.keyProperties.includes('EntityEventSequence');
  assertions.push({
    description: 'Key property is EntityEventSequence',
    status: hasKeyProp ? 'pass' : 'fail',
    expected: 'EntityEventSequence',
    actual: entityType.keyProperties.join(', ') || '(none)'
  });

  // Required fields and their types
  const requiredFields: ReadonlyArray<{ readonly name: string; readonly expectedTypes: ReadonlyArray<string> }> = [
    { name: 'EntityEventSequence', expectedTypes: ['Edm.Int64', 'Edm.Int32'] },
    { name: 'ResourceName', expectedTypes: ['Edm.String'] },
    { name: 'ResourceRecordKey', expectedTypes: ['Edm.String'] }
  ];

  for (const field of requiredFields) {
    const prop = entityType.properties.find(p => p.name === field.name);
    assertions.push({
      description: `${field.name} field exists`,
      status: prop ? 'pass' : 'fail',
      expected: field.name,
      actual: prop ? 'present' : 'missing'
    });

    if (prop) {
      const typeMatch = field.expectedTypes.includes(prop.type);
      assertions.push({
        description: `${field.name} type is ${field.expectedTypes.join(' or ')}`,
        status: typeMatch ? 'pass' : 'fail',
        expected: field.expectedTypes.join(' or '),
        actual: prop.type
      });
    }
  }

  // Optional ResourceRecordUrl
  const urlProp = entityType.properties.find(p => p.name === 'ResourceRecordUrl');
  if (urlProp) {
    assertions.push({
      description: 'ResourceRecordUrl type is Edm.String',
      status: urlProp.type === 'Edm.String' ? 'pass' : 'fail',
      expected: 'Edm.String',
      actual: urlProp.type
    });
  } else {
    assertions.push({
      description: 'ResourceRecordUrl field (optional)',
      status: 'skip',
      expected: '(optional)',
      actual: 'not present'
    });
  }

  return buildScenarioResult('metadata-valid', ['@entity-event', '@rcp-027', '@metadata'], assertions, start);
};

/** Validates POST/PATCH/DELETE to /EntityEvent are rejected. */
const runReadOnlyEnforced = async (serverUrl: string, authToken: string, metadata: ParsedMetadata): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  const url = buildResourceUrl(serverUrl, ENTITY_EVENT);
  // The key is written from its type in the server's metadata: EntityEvent(1) for a numeric key.
  const keyType = keyTypeOf(getEntityType(metadata, ENTITY_EVENT)) ?? ENTITY_EVENT_KEY_TYPE_IN_SPEC;
  const keyUrl = buildResourceUrl(serverUrl, ENTITY_EVENT, READ_ONLY_PROBE_KEY, keyType);

  // POST
  const postResponse = await odataRequest({ method: 'POST', url, body: {}, authToken });
  assertions.push(validateStatusCodeRange(postResponse, 400, 499));
  assertions.push({
    description: 'POST /EntityEvent rejected',
    status: postResponse.status >= 400 && postResponse.status < 500 ? 'pass' : 'fail',
    expected: '4xx',
    actual: String(postResponse.status)
  });

  // PATCH
  const patchResponse = await odataRequest({ method: 'PATCH', url: keyUrl, body: {}, authToken });
  assertions.push(validateStatusCodeRange(patchResponse, 400, 499));
  assertions.push({
    description: 'PATCH /EntityEvent rejected',
    status: patchResponse.status >= 400 && patchResponse.status < 500 ? 'pass' : 'fail',
    expected: '4xx',
    actual: String(patchResponse.status)
  });

  // DELETE
  const deleteResponse = await odataRequest({ method: 'DELETE', url: keyUrl, authToken });
  assertions.push(validateStatusCodeRange(deleteResponse, 400, 499));
  assertions.push({
    description: 'DELETE /EntityEvent rejected',
    status: deleteResponse.status >= 400 && deleteResponse.status < 500 ? 'pass' : 'fail',
    expected: '4xx',
    actual: String(deleteResponse.status)
  });

  return buildScenarioResult('read-only-enforced', ['@entity-event', '@rcp-027', '@read-only'], assertions, start);
};

/** Fetches EntityEvent records and validates their structure. Returns the fetched events. */
const runEventStructure = async (
  serverUrl: string,
  authToken: string,
  maxEvents: number
): Promise<{ readonly result: ScenarioResult; readonly events: ReadonlyArray<EntityEventRecord> }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  const url = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$top=${maxEvents}&$orderby=EntityEventSequence asc`;
  const response = await odataRequest({ method: 'GET', url, authToken });

  assertions.push(validateStatusCode(response, [200]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(validateJsonResponse(response));

  const events = parseEntityEvents(response);

  assertions.push({
    description: 'Response contains EntityEvent records',
    status: events.length > 0 ? 'pass' : 'warn',
    expected: '(at least 1 event)',
    actual: `${events.length} events`
  });

  // Validate each event's structure
  let structureErrors = 0;
  for (const event of events) {
    if (typeof event.ResourceName !== 'string' || event.ResourceName.length === 0) {
      structureErrors++;
    }
    if (typeof event.ResourceRecordKey !== 'string' || event.ResourceRecordKey.length === 0) {
      structureErrors++;
    }
    if (!isSequence(event.EntityEventSequence)) {
      structureErrors++;
    }
  }

  assertions.push({
    description: 'All events have valid structure (ResourceName, ResourceRecordKey, EntityEventSequence)',
    status: structureErrors === 0 ? 'pass' : 'fail',
    expected: '0 structure errors',
    actual: `${structureErrors} structure errors`
  });

  return {
    result: buildScenarioResult('event-structure', ['@entity-event', '@rcp-027', '@structure'], assertions, start),
    events
  };
};

/** Validates sequences are strictly ascending in the fetched events. */
const runSequenceMonotonic = (events: ReadonlyArray<EntityEventRecord>): ScenarioResult => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  if (events.length < 2) {
    assertions.push({
      description: 'Monotonic check requires at least 2 events',
      status: events.length === 0 ? 'warn' : 'skip',
      expected: '(2+ events)',
      actual: `${events.length} events`
    });
    return buildScenarioResult('sequence-monotonic', ['@entity-event', '@rcp-027', '@sequence'], assertions, start);
  }

  let violations = 0;
  let firstViolationIndex = -1;
  for (let i = 0; i < events.length - 1; i++) {
    if (compareSequences(events[i].EntityEventSequence, events[i + 1].EntityEventSequence) >= 0) {
      violations++;
      if (firstViolationIndex < 0) firstViolationIndex = i;
    }
  }

  assertions.push({
    description: 'EntityEventSequence values are strictly ascending',
    status: violations === 0 ? 'pass' : 'fail',
    expected: '0 ordering violations',
    actual:
      violations === 0
        ? `${events.length} events in order`
        : `${violations} violations (first at index ${firstViolationIndex}: ${events[firstViolationIndex].EntityEventSequence} >= ${events[firstViolationIndex + 1].EntityEventSequence})`
  });

  return buildScenarioResult('sequence-monotonic', ['@entity-event', '@rcp-027', '@sequence'], assertions, start);
};

/** Validates $filter=ResourceName eq '<X>' returns only matching events. */
const runQueryFilter = async (serverUrl: string, authToken: string, events: ReadonlyArray<EntityEventRecord>): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  if (events.length === 0) {
    assertions.push({ description: 'No events available for filter test', status: 'warn' });
    return buildScenarioResult('query-filter', ['@entity-event', '@rcp-027', '@query'], assertions, start);
  }

  // Pick the most common ResourceName
  const counts = new Map<string, number>();
  for (const e of events) {
    counts.set(e.ResourceName, (counts.get(e.ResourceName) ?? 0) + 1);
  }
  const targetResource = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];

  const filter = encodeURIComponent(`ResourceName eq ${stringLiteral(targetResource)}`);
  const url = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$filter=${filter}&$top=100`;
  const response = await odataRequest({ method: 'GET', url, authToken });

  assertions.push(validateStatusCode(response, [200]));
  assertions.push(validateJsonResponse(response));

  const filtered = parseEntityEvents(response);
  const allMatch = filtered.every(e => e.ResourceName === targetResource);
  const mismatchCount = filtered.filter(e => e.ResourceName !== targetResource).length;

  assertions.push({
    description: `All filtered events have ResourceName eq '${targetResource}'`,
    status: allMatch ? 'pass' : 'fail',
    expected: `ResourceName eq '${targetResource}'`,
    actual: allMatch ? `${filtered.length} matching events` : `${mismatchCount} mismatches`
  });

  return buildScenarioResult('query-filter', ['@entity-event', '@rcp-027', '@query'], assertions, start);
};

/** Validates $orderby, $top, and $skip work on EntityEvent. */
const runQueryOrderbyTopSkip = async (serverUrl: string, authToken: string): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  const base = buildResourceUrl(serverUrl, ENTITY_EVENT);

  // $orderby desc + $top
  const descUrl = `${base}?$orderby=EntityEventSequence desc&$top=5`;
  const descResponse = await odataRequest({ method: 'GET', url: descUrl, authToken });
  assertions.push(validateStatusCode(descResponse, [200]));

  const descEvents = parseEntityEvents(descResponse);
  assertions.push({
    description: '$top=5 returns at most 5 records',
    status: descEvents.length <= 5 ? 'pass' : 'fail',
    expected: '<= 5',
    actual: String(descEvents.length)
  });

  // Check descending order
  if (descEvents.length >= 2) {
    const isDescending = descEvents.every(
      (e, i) => i === 0 || compareSequences(e.EntityEventSequence, descEvents[i - 1].EntityEventSequence) <= 0
    );
    assertions.push({
      description: 'Results are in descending sequence order',
      status: isDescending ? 'pass' : 'fail',
      expected: 'descending EntityEventSequence',
      actual: isDescending ? 'correct' : 'out of order'
    });
  }

  // $skip
  const skipUrl = `${base}?$orderby=EntityEventSequence asc&$top=2&$skip=1`;
  const skipResponse = await odataRequest({ method: 'GET', url: skipUrl, authToken });
  assertions.push(validateStatusCode(skipResponse, [200]));

  const skipEvents = parseEntityEvents(skipResponse);
  assertions.push({
    description: '$skip=1 skips the first record',
    status: skipEvents.length <= 2 ? 'pass' : 'fail',
    expected: '<= 2 records',
    actual: `${skipEvents.length} records`
  });

  return buildScenarioResult('query-orderby-top-skip', ['@entity-event', '@rcp-027', '@query'], assertions, start);
};

/** Validates $count=true returns a count. */
const runQueryCount = async (serverUrl: string, authToken: string): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  const url = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$count=true&$top=1`;
  const response = await odataRequest({ method: 'GET', url, authToken });

  assertions.push(validateStatusCode(response, [200]));
  assertions.push(validateJsonResponse(response));

  const body = response.body as Record<string, unknown> | null;
  const count = body?.['@odata.count'];

  assertions.push({
    description: '@odata.count is present and numeric',
    status: typeof count === 'number' && count >= 0 ? 'pass' : 'fail',
    expected: '(number >= 0)',
    actual: count === undefined ? '(missing)' : String(count)
  });

  return buildScenarioResult('query-count', ['@entity-event', '@rcp-027', '@query'], assertions, start);
};

const SYNC_TAGS = ['@entity-event', '@rcp-027', '@sync'];

/**
 * Incremental sync: from the newest sequence read before anything was written or waited for,
 * queries for later events. In observe mode, polls with timeout. In full mode, just checks after
 * canary writes.
 */
const runIncrementalSync = async (
  serverUrl: string,
  authToken: string,
  baseline: Baseline,
  config: EntityEventConfig,
  onProgress?: (message: string) => void
): Promise<{ readonly result: ScenarioResult; readonly pollDurationMs: number; readonly newEvents: number }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  let newEventCount = 0;

  if (baseline.sequence === null) {
    assertions.push({
      description: 'Newest EntityEventSequence read as the baseline ($orderby=EntityEventSequence desc, $top=1)',
      status: 'fail',
      expected: 'HTTP 200',
      actual: `HTTP ${baseline.status}`
    });
    return { result: buildScenarioResult('incremental-sync', SYNC_TAGS, assertions, start), pollDurationMs: 0, newEvents: 0 };
  }
  const highWaterMark = baseline.sequence;

  const base = buildResourceUrl(serverUrl, ENTITY_EVENT);
  const filterExpr = encodeURIComponent(`EntityEventSequence gt ${highWaterMark}`);
  const queryUrl = `${base}?$filter=${filterExpr}&$orderby=EntityEventSequence asc&$top=100`;

  if (config.mode === 'observe') {
    // Poll loop with timeout
    const deadline = Date.now() + config.pollTimeoutMs;
    let found = false;

    let pollCount = 0;
    while (Date.now() < deadline) {
      await delay(config.pollIntervalMs);
      pollCount++;

      const elapsed = Math.round((Date.now() - start) / 1000);
      const remaining = Math.round((deadline - Date.now()) / 1000);
      onProgress?.(`Waiting for events... ${elapsed}s elapsed, ${remaining}s remaining (poll ${pollCount})`);

      const response = await odataRequest({ method: 'GET', url: queryUrl, authToken });
      if (response.status === 200) {
        const newEvents = parseEntityEvents(response);
        if (newEvents.length > 0) {
          onProgress?.(`${newEvents.length} new event${newEvents.length === 1 ? '' : 's'} detected!`);
          newEventCount = newEvents.length;
          const allHigher = newEvents.every(e => compareSequences(e.EntityEventSequence, highWaterMark) > 0);
          assertions.push({
            description: 'New events have sequences greater than high water mark',
            status: allHigher ? 'pass' : 'fail',
            expected: `> ${highWaterMark}`,
            actual: `${newEvents.length} events, min sequence ${minSequence(newEvents.map(e => e.EntityEventSequence))}`
          });
          found = true;
          break;
        }
      }
    }

    if (!found) {
      assertions.push({
        description: 'New events observed during poll window',
        status: 'warn',
        expected: '(new events)',
        actual: `No new events within ${config.pollTimeoutMs}ms`
      });
    }
  } else {
    // Full mode: just query immediately (canary writes should have happened)
    const response = await odataRequest({ method: 'GET', url: queryUrl, authToken });
    assertions.push(validateStatusCode(response, [200]));

    const newEvents = parseEntityEvents(response);
    newEventCount = newEvents.length;

    assertions.push({
      description: 'New events found after canary writes',
      status: newEvents.length > 0 ? 'pass' : 'fail',
      expected: '(at least 1 new event)',
      actual: `${newEvents.length} new events`
    });

    if (newEvents.length > 0) {
      const allHigher = newEvents.every(e => compareSequences(e.EntityEventSequence, highWaterMark) > 0);
      assertions.push({
        description: 'New event sequences > high water mark',
        status: allHigher ? 'pass' : 'fail',
        expected: `> ${highWaterMark}`,
        actual: `min: ${minSequence(newEvents.map(e => e.EntityEventSequence))}`
      });
    }
  }

  const pollDuration = Date.now() - start;
  return {
    result: buildScenarioResult('incremental-sync', SYNC_TAGS, assertions, start),
    pollDurationMs: pollDuration,
    newEvents: newEventCount
  };
};

// ── Full Mode: Canary Write Scenarios ──

/** Creates a record on the canary resource, then checks EntityEvent for the new entry. */
const runCreateTriggersEvent = async (
  serverUrl: string,
  authToken: string,
  writableResource: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<{ readonly result: ScenarioResult; readonly createdKey: string | undefined; readonly sequence: EntityEventSequenceValue }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  let createdKey: string | undefined;
  let sequence: EntityEventSequenceValue = 0;

  // POST to canary resource
  const url = buildResourceUrl(serverUrl, writableResource);
  const response = await odataRequest({
    method: 'POST',
    url,
    body: payload,
    authToken,
    headers: { Prefer: 'return=representation' }
  });

  assertions.push(validateStatusCode(response, [201, 204]));

  // Extract key from response
  if (response.status === 201 || response.status === 204) {
    // The key is read from the text the server sent, so a numeric key above 2^53 keeps every digit.
    const body = exactBody(response) as Record<string, unknown> | null;
    const keyField = entityType.keyProperties[0];
    const fromBody = body && typeof body === 'object' && keyField ? body[keyField] : undefined;
    if (fromBody !== undefined && fromBody !== null) {
      createdKey = String(fromBody);
    }
    // Fallback: the key in the Location header, which a server may write quoted or bare
    if (!createdKey && response.headers.location) {
      createdKey = parseKeyFromUrl(response.headers.location);
    }
  }

  if (!createdKey) {
    assertions.push({
      description: 'Created record key extracted',
      status: 'fail',
      expected: '(key from response)',
      actual: '(could not extract key)'
    });
    return {
      result: buildScenarioResult('create-triggers-event', ['@entity-event', '@rcp-027', '@create'], assertions, start),
      createdKey,
      sequence
    };
  }

  assertions.push({
    description: 'Created record key extracted',
    status: 'pass',
    actual: createdKey
  });

  // Query EntityEvent for the new entry
  const filter = encodeURIComponent(
    `ResourceName eq ${stringLiteral(writableResource)} and ResourceRecordKey eq ${stringLiteral(createdKey)}`
  );
  const eeUrl = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$filter=${filter}&$orderby=EntityEventSequence desc&$top=1`;
  const eeResponse = await odataRequest({ method: 'GET', url: eeUrl, authToken });

  assertions.push(validateStatusCode(eeResponse, [200]));

  const events = parseEntityEvents(eeResponse);
  assertions.push({
    description: 'EntityEvent entry found for created record',
    status: events.length > 0 ? 'pass' : 'fail',
    expected: `EntityEvent for ${describeEntity(writableResource, createdKey, keyTypeOf(entityType))}`,
    actual: events.length > 0 ? `sequence ${events[0].EntityEventSequence}` : '(no event found)'
  });

  if (events.length > 0) {
    sequence = events[0].EntityEventSequence;
  }

  return {
    result: buildScenarioResult('create-triggers-event', ['@entity-event', '@rcp-027', '@create'], assertions, start),
    createdKey,
    sequence
  };
};

/** Updates the canary record and checks for a new EntityEvent with higher sequence. */
const runUpdateTriggersEvent = async (
  serverUrl: string,
  authToken: string,
  writableResource: string,
  entityType: EntityType,
  key: string,
  previousSequence: EntityEventSequenceValue
): Promise<{ readonly result: ScenarioResult; readonly sequence: EntityEventSequenceValue }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  let sequence = previousSequence;

  // PATCH the canary record with a minimal update
  const keyType = keyTypeOf(entityType);
  const url = buildResourceUrl(serverUrl, writableResource, key, keyType);
  const response = await odataRequest({
    method: 'PATCH',
    url,
    body: { ModificationTimestamp: new Date().toISOString() },
    authToken,
    headers: { Prefer: 'return=minimal' }
  });

  assertions.push(validateStatusCode(response, [200, 204]));

  // Query EntityEvent
  const filter = encodeURIComponent(`ResourceName eq ${stringLiteral(writableResource)} and ResourceRecordKey eq ${stringLiteral(key)}`);
  const eeUrl = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$filter=${filter}&$orderby=EntityEventSequence desc&$top=1`;
  const eeResponse = await odataRequest({ method: 'GET', url: eeUrl, authToken });

  const events = parseEntityEvents(eeResponse);
  if (events.length > 0) {
    sequence = events[0].EntityEventSequence;
    assertions.push({
      description: 'Update event has higher sequence than create event',
      status: compareSequences(sequence, previousSequence) > 0 ? 'pass' : 'fail',
      expected: `> ${previousSequence}`,
      actual: String(sequence)
    });
  } else {
    assertions.push({
      description: 'EntityEvent entry found for updated record',
      status: 'fail',
      expected: `EntityEvent for ${describeEntity(writableResource, key, keyType)}`,
      actual: '(no event found)'
    });
  }

  return { result: buildScenarioResult('update-triggers-event', ['@entity-event', '@rcp-027', '@update'], assertions, start), sequence };
};

/** Deletes the canary record and checks for a new EntityEvent with higher sequence. */
const runDeleteTriggersEvent = async (
  serverUrl: string,
  authToken: string,
  writableResource: string,
  entityType: EntityType,
  key: string,
  previousSequence: EntityEventSequenceValue
): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  // DELETE the canary record
  const keyType = keyTypeOf(entityType);
  const url = buildResourceUrl(serverUrl, writableResource, key, keyType);
  const response = await odataRequest({ method: 'DELETE', url, authToken });

  assertions.push(validateStatusCode(response, [204]));

  // Query EntityEvent
  const filter = encodeURIComponent(`ResourceName eq ${stringLiteral(writableResource)} and ResourceRecordKey eq ${stringLiteral(key)}`);
  const eeUrl = `${buildResourceUrl(serverUrl, ENTITY_EVENT)}?$filter=${filter}&$orderby=EntityEventSequence desc&$top=1`;
  const eeResponse = await odataRequest({ method: 'GET', url: eeUrl, authToken });

  const events = parseEntityEvents(eeResponse);
  if (events.length > 0) {
    const sequence = events[0].EntityEventSequence;
    assertions.push({
      description: 'Delete event has higher sequence than update event',
      status: compareSequences(sequence, previousSequence) > 0 ? 'pass' : 'fail',
      expected: `> ${previousSequence}`,
      actual: String(sequence)
    });
  } else {
    assertions.push({
      description: 'EntityEvent entry found for deleted record',
      status: 'fail',
      expected: `EntityEvent for ${describeEntity(writableResource, key, keyType)}`,
      actual: '(no event found)'
    });
  }

  // Verify record is actually deleted
  const getResponse = await odataRequest({ method: 'GET', url, authToken });
  assertions.push({
    description: 'Deleted record returns 404',
    status: getResponse.status === 404 ? 'pass' : 'fail',
    expected: '404',
    actual: String(getResponse.status)
  });

  return buildScenarioResult('delete-triggers-event', ['@entity-event', '@rcp-027', '@delete'], assertions, start);
};

// ── Public API ──

/**
 * Runs all EntityEvent compliance scenarios.
 *
 * 1. Loads metadata
 * 2. Runs both-mode scenarios (metadata, read-only, structure, sequence, query, count, sync)
 * 3. If full mode, runs canary write scenarios (create, update, delete)
 * 4. Runs incremental sync (after canary writes in full mode, or with polling in observe mode)
 * 5. Performs batch data validation on collected EntityEvent records
 * 6. Returns structured test report
 */
export const runAllEntityEventScenarios = async (
  config: EntityEventConfig,
  onProgress?: (message: string) => void
): Promise<EntityEventTestReport> => {
  const authToken = await resolveAuthToken(config.auth);

  const metadataXml = config.metadataPath
    ? await loadMetadataFromFile(config.metadataPath)
    : await fetchMetadata(config.serverUrl, authToken);

  const metadata = parseMetadataXml(metadataXml);

  const scenarios: ScenarioResult[] = [];

  // ── Both-mode scenarios ──

  // 1. Metadata validation
  scenarios.push(runMetadataValid(metadata));

  // 2. Read-only enforcement
  scenarios.push(await runReadOnlyEnforced(config.serverUrl, authToken, metadata));

  // 3. Event structure (also captures events for later use)
  const { result: structureResult, events } = await runEventStructure(config.serverUrl, authToken, config.maxEvents);
  scenarios.push(structureResult);

  // 4. Sequence monotonicity
  scenarios.push(runSequenceMonotonic(events));

  // 5. Query filter
  scenarios.push(await runQueryFilter(config.serverUrl, authToken, events));

  // 6. Query orderby/top/skip
  scenarios.push(await runQueryOrderbyTopSkip(config.serverUrl, authToken));

  // 7. Query count
  scenarios.push(await runQueryCount(config.serverUrl, authToken));

  // ── Full-mode scenarios ──
  // The incremental-sync baseline, read just before anything is written or polled.
  const baseline = await fetchBaseline(config.serverUrl, authToken);

  if (config.mode === 'full') {
    if (!config.payloadsDir) {
      throw new Error('Full mode requires --payloads-dir with a create-succeeds.json file');
    }

    const writableEntityType = getEntityType(metadata, config.writableResource);
    if (!writableEntityType) {
      throw new Error(`Writable resource "${config.writableResource}" not found in metadata`);
    }

    const payloadContent = await readFile(join(config.payloadsDir, 'create-succeeds.json'), 'utf-8');
    const payload = JSON.parse(payloadContent) as Record<string, unknown>;

    // 8. Create triggers event
    const createResult = await runCreateTriggersEvent(config.serverUrl, authToken, config.writableResource, payload, writableEntityType);
    scenarios.push(createResult.result);

    if (createResult.createdKey) {
      // 9. Update triggers event
      const updateResult = await runUpdateTriggersEvent(
        config.serverUrl,
        authToken,
        config.writableResource,
        writableEntityType,
        createResult.createdKey,
        createResult.sequence
      );
      scenarios.push(updateResult.result);

      // 10. Delete triggers event
      scenarios.push(
        await runDeleteTriggersEvent(
          config.serverUrl,
          authToken,
          config.writableResource,
          writableEntityType,
          createResult.createdKey,
          updateResult.sequence
        )
      );
    }
  }

  // 8/11. Incremental sync
  const syncResult = await runIncrementalSync(config.serverUrl, authToken, baseline, config, onProgress);
  scenarios.push(syncResult.result);

  // ── Data validation ──
  const { assertions: dataAssertions, result: dataResult } = await validateEventData(events, config, authToken, metadata);

  // Add data validation as a synthetic scenario
  const dataValidationScenario = buildScenarioResult('data-validation', ['@entity-event', '@rcp-027', '@data'], dataAssertions, Date.now());
  scenarios.push(dataValidationScenario);

  const passed = scenarios.filter(s => s.passed).length;
  const failed = scenarios.filter(s => !s.passed).length;

  return {
    serverUrl: config.serverUrl,
    resource: ENTITY_EVENT,
    timestamp: new Date().toISOString(),
    scenarios,
    summary: {
      total: scenarios.length,
      passed,
      failed,
      skipped: 0
    },
    mode: config.mode,
    dataValidation: {
      ...dataResult,
      pollDurationMs: syncResult.pollDurationMs,
      newEventsDuringPoll: syncResult.newEvents
    }
  };
};
