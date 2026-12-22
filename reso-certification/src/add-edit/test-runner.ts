import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseKeyFromUrl } from '@reso-standards/reso-client';
import {
  buildResourceUrl,
  buildScenarioResult,
  exactBody,
  extractPrimaryKey,
  fetchMetadata,
  getEntityType,
  keyTypeOf,
  loadMetadataFromFile,
  makeSchemaAssertion,
  odataRequest,
  parseMetadataXml,
  resolveAuthToken,
  stripPrimaryKey,
  validateEntityIdHeader,
  validateJsonResponse,
  validateLocationHeader,
  validateODataAnnotation,
  validateODataError,
  validateODataVersionHeader,
  validatePreferenceApplied,
  validateResponseContainsPayload,
  validateStatusCode,
  validateStatusCodeRange
} from '../test-runner/index.js';
import type {
  AddEditCleanup,
  EntityType,
  ODataResponse,
  ScenarioResult,
  TestAssertion,
  TestConfig,
  TestReport
} from '../test-runner/types.js';
import { describeCleanup } from './cleanup.js';
import { type AddEditPayloadName, type AddEditTestPlan, PAYLOAD_FILES, payloadsFor, planAddEditTests } from './plan.js';
import type { DeletePayload, ScenarioName } from './types.js';

/**
 * Rewrites a server-returned URL to use the configured service root.
 * Handles cases where the server returns internal hostnames (e.g., Docker service names).
 */
const rebaseUrl = (returnedUrl: string, configuredServerUrl: string): string => {
  try {
    const returned = new URL(returnedUrl);
    const configured = new URL(configuredServerUrl);
    returned.protocol = configured.protocol;
    returned.host = configured.host;
    return returned.toString();
  } catch {
    return returnedUrl;
  }
};

/** The tags each scenario reports. One table, so a scenario refused before it sends anything reports the same ones. */
const SCENARIO_TAGS: Readonly<Record<ScenarioName, ReadonlyArray<string>>> = {
  'create-succeeds-representation': [
    '@create',
    '@create-succeeds',
    '@add-edit-endorsement',
    '@rcp-010',
    '@2.1.0',
    '@return-representation'
  ],
  'create-succeeds-minimal': ['@create', '@create-succeeds', '@add-edit-endorsement', '@rcp-010', '@2.1.0', '@return-minimal'],
  'create-fails': ['@create', '@create-fails', '@add-edit-endorsement', '@rcp-010', '@1.0.2'],
  'update-succeeds-representation': [
    '@update',
    '@update-succeeds',
    '@add-edit-endorsement',
    '@rcp-010',
    '@2.0.0',
    '@return-representation'
  ],
  'update-succeeds-minimal': ['@update', '@update-succeeds', '@add-edit-endorsement', '@rcp-010', '@2.0.0', '@return-minimal'],
  'update-fails': ['@update', '@update-fails', '@add-edit-endorsement', '@rcp-010', '@1.0.2'],
  'delete-succeeds': ['@delete', '@delete-succeeds', '@add-edit-endorsement', '@rcp-010', '@2.0.0'],
  'delete-fails': ['@delete', '@delete-fails', '@add-edit-endorsement', '@rcp-010', '@2.0.0']
};

// ── Public API ──

/** The payloads a run loaded: the ones its plan needs, by name. */
type LoadedPayloads = Readonly<Partial<Record<AddEditPayloadName, Record<string, unknown>>>>;

/**
 * Runs the Add/Edit scenarios a run was given, against a server, one after another.
 *
 * 1. Loads metadata (from server or local file)
 * 2. Validates the target resource exists in metadata
 * 3. Reads the actions and formats into the scenarios to run (`planAddEditTests`): all eight when none are given
 * 4. Loads the payload files those scenarios need, and no others
 * 5. Runs each scenario in order: create, update, delete. An update or a delete whose payload names no record uses
 *    the record a create test just made. One with no record to use fails without sending anything, because a write
 *    with no key would go to the whole collection's URL.
 * 6. Returns a structured TestReport with per-scenario results and a summary
 */
export const runAllScenarios = async (config: TestConfig): Promise<TestReport> => {
  const authToken = await resolveAuthToken(config.auth);

  const metadataXml = config.metadataPath
    ? await loadMetadataFromFile(config.metadataPath)
    : await fetchMetadata(config.serverUrl, authToken);

  const metadata = parseMetadataXml(metadataXml);
  const entityType = getEntityType(metadata, config.resource);

  if (!entityType) {
    throw new Error(
      `Entity type "${config.resource}" not found in metadata. Available: ${metadata.entityTypes.map(et => et.name).join(', ')}`
    );
  }

  const planned = planAddEditTests({ actions: config.actions, formats: config.formats });
  if ('problems' in planned) throw new Error(planned.problems.join(' '));

  const payloads = await readPayloads(config.payloadsDir, payloadsFor(planned.plan));
  const { results: scenarios, created, removed, stopped } = await runPlan(planned.plan, config, authToken, payloads, entityType);
  if (stopped !== undefined) {
    // The records it created are cleaned up before the reason it stopped is reported, so a run that ends early never
    // leaves on the provider's server what a run that finishes would have removed.
    const cleanup = await cleanUp(planned.plan, config, authToken, created, removed, entityType).catch(() => undefined);
    const reason = stopped.error instanceof Error ? stopped.error.message : String(stopped.error);
    const outcome = cleanup === undefined ? '. Removing the records it created could not finish.' : describeCleanup(cleanup);
    throw new Error(`The run stopped at ${stopped.scenario}: ${reason}${outcome}`, { cause: stopped.error });
  }
  const cleanup = await cleanUp(planned.plan, config, authToken, created, removed, entityType);

  const passed = scenarios.filter(s => s.passed).length;
  const failed = scenarios.filter(s => !s.passed).length;

  return {
    serverUrl: config.serverUrl,
    resource: config.resource,
    timestamp: new Date().toISOString(),
    scenarios,
    summary: {
      total: scenarios.length,
      passed,
      failed,
      skipped: 0
    },
    cleanup
  };
};

// ── Payload Loading ──

/**
 * Loads the payload files a plan needs from a directory, and no others: a run that tests only create needs only
 * create-succeeds.json and create-fails.json. A file it needs and cannot find is named.
 */
export const readPayloads = async (payloadsDir: string, names: ReadonlyArray<AddEditPayloadName>): Promise<LoadedPayloads> => {
  const read = await Promise.all(
    names.map(async name => {
      const content = await readFile(join(payloadsDir, PAYLOAD_FILES[name]), 'utf-8').catch(() => undefined);
      return [name, content] as const;
    })
  );
  // Every missing file, in the order the tests use them, so the message is the same on every run.
  const missing = read.filter(([, content]) => content === undefined).map(([name]) => PAYLOAD_FILES[name]);
  if (missing.length > 0) throw new Error(`The payloads folder has no ${missing.join(', ')}, which this run's tests need`);
  return Object.fromEntries(read.map(([name, content]) => [name, JSON.parse(content ?? '{}') as Record<string, unknown>]));
};

/** A payload the plan needs. Loading it is checked above, so its absence here is a bug, not a configuration. */
const payloadOf = (payloads: LoadedPayloads, name: AddEditPayloadName): Record<string, unknown> => {
  const payload = payloads[name];
  if (payload === undefined) throw new Error(`No ${name} payload was loaded for a test that needs it`);
  return payload;
};

// ── Running a Plan ──

/**
 * The key a header names: from an entity URL (`OData-EntityId`, `Location`), or the key itself, which is what
 * RESO's `EntityId` carries (RCP-010's examples read `EntityId: "12345"`), quoted or not.
 *
 * An entity URL ends in its key, `Resource('key')` with doubled quotes inside or `Resource(123)`: both forms are
 * read, whatever the key's type, because the server wrote it. Malformed escapes name no record, so the next
 * header is read instead.
 */
const keyFromHeader = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text.endsWith(')')) return parseKeyFromUrl(text);
  const bare = text.replace(/^"(.*)"$/, '$1');
  return bare !== '' && !bare.includes('/') ? bare : undefined;
};

/**
 * The key a create gave the record it made: from the record it returned, else from the headers that name it,
 * `EntityId` first. Undefined when the create did not succeed. Exported so each response shape can be tested.
 */
export const createdKeyOf = (response: ODataResponse, entityType: EntityType): string | undefined => {
  if (response.status !== 201 && response.status !== 204) return undefined;
  const keyProp = entityType.keyProperties[0];
  // Read from the text the server sent, so a numeric key above 2^53 keeps every digit.
  const body = exactBody(response);
  const fromBody = keyProp && body && typeof body === 'object' ? (body as Record<string, unknown>)[keyProp] : undefined;
  if (fromBody !== undefined && fromBody !== null && String(fromBody) !== '') return String(fromBody);
  return (
    keyFromHeader(response.headers.entityid) ??
    keyFromHeader(response.headers['odata-entityid']) ??
    keyFromHeader(response.headers.location)
  );
};

/** A non-empty key, or undefined. A falsy key makes `buildResourceUrl` answer with the collection's URL. */
const keyOf = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value) === '' ? undefined : String(value);

/** A scenario that cannot name its record fails without sending anything. */
const refused = (name: ScenarioName, start: number, description: string, actual: string): ScenarioResult =>
  buildScenarioResult(name, SCENARIO_TAGS[name], [{ description, status: 'fail', expected: 'a record to act on', actual }], start);

interface ScenarioRun {
  readonly result: ScenarioResult;
  /** The key of the record a create made, for the updates and deletes after it, and for the cleanup. */
  readonly createdKey?: string;
  /** The key of a record the run created that its delete test removed, confirmed gone. */
  readonly removedKey?: string;
}

/** Run one scenario, with the keys of the records the create tests before it made. */
const runScenario = async (
  name: ScenarioName,
  config: TestConfig,
  authToken: string,
  payloads: LoadedPayloads,
  entityType: EntityType,
  created: ReadonlyArray<string>
): Promise<ScenarioRun> => {
  const start = Date.now();
  const keyProp = entityType.keyProperties[0];

  // An update names its record by the resource's key, or takes the first record a create made.
  const updateWith = async (
    payload: Record<string, unknown>,
    run: (payload: Record<string, unknown>) => Promise<ScenarioResult>
  ): Promise<ScenarioRun> => {
    const key = keyProp ? (keyOf(payload[keyProp]) ?? created[0]) : undefined;
    if (key === undefined || keyProp === undefined) {
      return {
        result: refused(
          name,
          start,
          'Update names its record',
          `The payload names no ${keyProp ?? 'key'}, and no create test made a record to update`
        )
      };
    }
    return { result: await run({ ...payload, [keyProp]: key }) };
  };

  switch (name) {
    case 'create-succeeds-representation':
    case 'create-succeeds-minimal': {
      const run = name === 'create-succeeds-representation' ? runCreateSucceedsRepresentation : runCreateSucceedsMinimal;
      const { result, response } = await run(config, authToken, payloadOf(payloads, 'createSucceeds'), entityType);
      return { result, createdKey: createdKeyOf(response, entityType) };
    }
    case 'create-fails': {
      // A create that should fail and made a record anyway still made one, and the cleanup removes it.
      const { result, response } = await runCreateFails(config, authToken, payloadOf(payloads, 'createFails'), entityType);
      return { result, createdKey: createdKeyOf(response, entityType) };
    }
    case 'update-succeeds-representation':
      return updateWith(payloadOf(payloads, 'updateSucceeds'), payload =>
        runUpdateSucceedsRepresentation(config, authToken, payload, entityType)
      );
    case 'update-succeeds-minimal':
      return updateWith(payloadOf(payloads, 'updateSucceeds'), payload => runUpdateSucceedsMinimal(config, authToken, payload, entityType));
    case 'update-fails':
      return updateWith(payloadOf(payloads, 'updateFails'), payload => runUpdateFails(config, authToken, payload, entityType));
    case 'delete-succeeds': {
      // A delete names its record by url or id, or takes the last record a create made.
      const payload = payloadOf(payloads, 'deleteSucceeds') as DeletePayload;
      const id = keyOf(payload.id) ?? created.at(-1);
      if (!keyOf(payload.url) && id === undefined) {
        return {
          result: refused(
            name,
            start,
            'Delete names its record',
            'The payload names no id or url, and no create test made a record to delete'
          )
        };
      }
      const ownRecord = keyOf(payload.url) === undefined && keyOf(payload.id) === undefined;
      const { result, gone } = await runDeleteSucceeds(config, authToken, keyOf(payload.url) ? payload : { id }, entityType);
      return { result, ...(ownRecord && gone && id !== undefined ? { removedKey: id } : {}) };
    }
    case 'delete-fails': {
      // A delete that should fail names a record that does not exist. It never takes a created one.
      const payload = payloadOf(payloads, 'deleteFails') as DeletePayload;
      if (!keyOf(payload.url) && !keyOf(payload.id)) {
        return {
          result: refused(name, start, 'Delete names its record', 'The payload names no id or url for a record that does not exist')
        };
      }
      return { result: await runDeleteFails(config, authToken, payload, entityType) };
    }
  }
};

/** What running a plan came to: each scenario's result, the records the run created, and those its delete removed. */
interface PlanRun {
  readonly results: ReadonlyArray<ScenarioResult>;
  readonly created: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  /** The scenario that threw, and what it threw, when one did: the plan stops there, keeping what it created. */
  readonly stopped?: { readonly scenario: ScenarioName; readonly error: unknown };
}

/** Run a plan's scenarios in order, handing each the keys of the records the creates before it made. */
const runPlan = async (
  plan: AddEditTestPlan,
  config: TestConfig,
  authToken: string,
  payloads: LoadedPayloads,
  entityType: EntityType
): Promise<PlanRun> => {
  const created: string[] = [];
  const removed: string[] = [];
  const results: ScenarioResult[] = [];
  for (const name of plan.scenarios) {
    const run = await runScenario(name, config, authToken, payloads, entityType, created).catch((error: unknown) => ({ error }));
    if ('error' in run) return { results, created, removed, stopped: { scenario: name, error: run.error } };
    if (run.createdKey !== undefined) created.push(run.createdKey);
    if (run.removedKey !== undefined) removed.push(run.removedKey);
    results.push(run.result);
  }
  return { results, created, removed };
};

/**
 * Remove what the run created, when delete is tested: every record a create made that the delete test did not
 * already remove, by its own key, never the collection's URL. A record already gone (404) counts as removed. When
 * delete is not tested, nothing is deleted and the records are named as left.
 */
const cleanUp = async (
  plan: AddEditTestPlan,
  config: TestConfig,
  authToken: string,
  created: ReadonlyArray<string>,
  removedByTest: ReadonlyArray<string>,
  entityType: EntityType
): Promise<AddEditCleanup> => {
  const remaining = created.filter(key => !removedByTest.includes(key));
  if (!plan.actions.includes('delete')) return { removed: [...removedByTest], notRemoved: [], left: remaining };
  const answers = [];
  for (const key of remaining) {
    const url = buildResourceUrl(config.serverUrl, config.resource, key, keyTypeOf(entityType));
    const response = await odataRequest({ method: 'DELETE', url, authToken });
    answers.push({ key, status: response.status });
  }
  const gone = (status: number): boolean => (status >= 200 && status < 300) || status === 404;
  return {
    removed: [...removedByTest, ...answers.filter(answer => gone(answer.status)).map(answer => answer.key)],
    notRemoved: answers.filter(answer => !gone(answer.status)),
    left: []
  };
};

// ── Create Scenarios ──

/** POST with Prefer: return=representation. Validates 201 response, OData annotations, and follow-up GET. */
const runCreateSucceedsRepresentation = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<{ readonly result: ScenarioResult; readonly response: ODataResponse }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource);
  const response = await odataRequest({
    method: 'POST',
    url,
    body: payload,
    authToken,
    headers: { Prefer: 'return=representation' }
  });

  assertions.push(validateStatusCode(response, [201, 204]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(validateEntityIdHeader(response));
  assertions.push(...validateLocationHeader(response, config.resource));
  // A returned representation (201) MUST carry return=representation; a 204 is not held to it (RCP-10, transport #265).
  assertions.push(validatePreferenceApplied(response, 'return=representation', { onStatus: [201] }));

  if (response.status !== 204) {
    assertions.push(validateJsonResponse(response));
    assertions.push(...validateODataAnnotation(response, '@odata.context', 'MAY'));
    assertions.push(...validateODataAnnotation(response, '@odata.id', 'MAY'));
    assertions.push(...validateODataAnnotation(response, '@odata.editLink', 'MUST'));
    assertions.push(...validateResponseContainsPayload(response.body, payload));
  }

  // Follow-up GET
  const locationUrl = response.headers.location;
  if (locationUrl) {
    const getResponse = await odataRequest({
      method: 'GET',
      url: rebaseUrl(locationUrl, config.serverUrl),
      authToken
    });
    assertions.push(validateStatusCode(getResponse, [200]));
    assertions.push(validateODataVersionHeader(getResponse));
    assertions.push(...validateResponseContainsPayload(getResponse.body, payload));
  }

  return {
    result: buildScenarioResult('create-succeeds-representation', SCENARIO_TAGS['create-succeeds-representation'], assertions, start),
    response
  };
};

/** POST with Prefer: return=minimal. Validates 204 response with headers only, and follow-up GET. */
const runCreateSucceedsMinimal = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<{ readonly result: ScenarioResult; readonly response: ODataResponse }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource);
  const response = await odataRequest({
    method: 'POST',
    url,
    body: payload,
    authToken,
    headers: { Prefer: 'return=minimal' }
  });

  assertions.push(validateStatusCode(response, [201, 204]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(validateEntityIdHeader(response));
  assertions.push(...validateLocationHeader(response, config.resource));
  // Optional on the minimal 204; when sent it must say return=minimal (RCP-10, transport #272).
  assertions.push(validatePreferenceApplied(response, 'return=minimal', { onStatus: [204], ifPresent: true }));

  // Follow-up GET
  const locationUrl = response.headers.location;
  if (locationUrl) {
    const getResponse = await odataRequest({
      method: 'GET',
      url: rebaseUrl(locationUrl, config.serverUrl),
      authToken
    });
    assertions.push(validateStatusCode(getResponse, [200]));
    assertions.push(validateODataVersionHeader(getResponse));
    assertions.push(...validateResponseContainsPayload(getResponse.body, payload));
  }

  return {
    result: buildScenarioResult('create-succeeds-minimal', SCENARIO_TAGS['create-succeeds-minimal'], assertions, start),
    response
  };
};

/** POST with known-bad payload. Validates 400 response and OData error format with field-level details. */
const runCreateFails = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<{ readonly result: ScenarioResult; readonly response: ODataResponse }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource);
  const response = await odataRequest({
    method: 'POST',
    url,
    body: payload,
    authToken,
    headers: { Prefer: 'return=representation' }
  });

  assertions.push(validateStatusCode(response, [400]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(...validateODataError(response, entityType));

  return { result: buildScenarioResult('create-fails', SCENARIO_TAGS['create-fails'], assertions, start), response };
};

// ── Update Scenarios ──

/** A failure reported as a warning, with the reason in its description. Passes and skips are unchanged. */
const asWarning =
  (reason: string) =>
  (check: TestAssertion): TestAssertion =>
    check.status === 'fail' ? { ...check, status: 'warn', description: `${check.description} (warning: ${reason})` } : check;

/**
 * The follow-up GET after an update goes to the URL the PATCH was made to (RCP-10, transport #265). Before that change
 * the GET went to the Location header and was skipped when there was none, so an update answered without Location was
 * never followed up. A failure on that newly checked path is a warning, not a fail: a server that passed under the old
 * tests must not fail on retest, and making it a fail is a working-group decision (warn-then-fail).
 */
const followUpAfterUpdate = async (
  patchUrl: string,
  response: ODataResponse,
  authToken: string,
  sendPayload: Record<string, unknown>
): Promise<ReadonlyArray<TestAssertion>> => {
  const getResponse = await odataRequest({ method: 'GET', url: patchUrl, authToken });
  const checks: ReadonlyArray<TestAssertion> = [
    validateStatusCode(getResponse, [200]),
    validateODataVersionHeader(getResponse),
    ...validateResponseContainsPayload(getResponse.body, sendPayload)
  ];
  const followedUpBefore = Boolean(response.headers.location);
  return followedUpBefore ? checks : checks.map(asWarning('newly checked: the update was answered without a Location header'));
};

/** PATCH with Prefer: return=representation. Validates 200 response, @odata.etag, and follow-up GET. */
const runUpdateSucceedsRepresentation = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  const targetKey = extractPrimaryKey(payload, entityType);
  const sendPayload = stripPrimaryKey(payload, entityType);

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource, targetKey, keyTypeOf(entityType));
  const response = await odataRequest({
    method: 'PATCH',
    url,
    body: sendPayload,
    authToken,
    headers: { Prefer: 'return=representation' }
  });

  assertions.push(validateStatusCode(response, [200, 204]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(validateEntityIdHeader(response));
  // Location and Preference-Applied apply to the 200 that returns the representation (RCP-10, transport #265).
  assertions.push(...validateLocationHeader(response, config.resource, { onStatus: [200] }));
  assertions.push(validatePreferenceApplied(response, 'return=representation', { onStatus: [200] }));

  if (response.status !== 204) {
    assertions.push(validateJsonResponse(response));
    assertions.push(...validateODataAnnotation(response, '@odata.etag', 'MUST'));
    assertions.push(...validateODataAnnotation(response, '@odata.context', 'MAY'));
    assertions.push(...validateODataAnnotation(response, '@odata.id', 'MAY'));
    assertions.push(...validateODataAnnotation(response, '@odata.editLink', 'MUST'));
    assertions.push(...validateResponseContainsPayload(response.body, sendPayload));
  }

  assertions.push(...(await followUpAfterUpdate(url, response, authToken, sendPayload)));

  return buildScenarioResult('update-succeeds-representation', SCENARIO_TAGS['update-succeeds-representation'], assertions, start);
};

/** PATCH with Prefer: return=minimal. Validates 204 response with headers only, and follow-up GET. */
const runUpdateSucceedsMinimal = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  const targetKey = extractPrimaryKey(payload, entityType);
  const sendPayload = stripPrimaryKey(payload, entityType);

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource, targetKey, keyTypeOf(entityType));
  const response = await odataRequest({
    method: 'PATCH',
    url,
    body: sendPayload,
    authToken,
    headers: { Prefer: 'return=minimal' }
  });

  assertions.push(validateStatusCode(response, [200, 204]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(validateEntityIdHeader(response));
  // Location applies to a 200 (RCP-10, transport #265).
  assertions.push(...validateLocationHeader(response, config.resource, { onStatus: [200] }));

  assertions.push(...(await followUpAfterUpdate(url, response, authToken, sendPayload)));

  return buildScenarioResult('update-succeeds-minimal', SCENARIO_TAGS['update-succeeds-minimal'], assertions, start);
};

/** PATCH with known-bad payload. Validates 400 response and OData error format with field-level details. */
const runUpdateFails = async (
  config: TestConfig,
  authToken: string,
  payload: Record<string, unknown>,
  entityType: EntityType
): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];
  const targetKey = extractPrimaryKey(payload, entityType);
  const sendPayload = stripPrimaryKey(payload, entityType);

  assertions.push(makeSchemaAssertion(payload, entityType));

  const url = buildResourceUrl(config.serverUrl, config.resource, targetKey, keyTypeOf(entityType));
  const response = await odataRequest({
    method: 'PATCH',
    url,
    body: sendPayload,
    authToken,
    headers: { Prefer: 'return=representation' }
  });

  assertions.push(validateStatusCode(response, [400]));
  assertions.push(validateODataVersionHeader(response));
  assertions.push(...validateODataError(response, entityType));

  return buildScenarioResult('update-fails', SCENARIO_TAGS['update-fails'], assertions, start);
};

// ── Delete Scenarios ──

/**
 * DELETE to a known-good resource URL. Validates 204 response, then performs
 * a follow-up GET to confirm the resource returns 404 (actually deleted).
 * The delete URL is built from either the payload's `url` field or its `id` + the resource name.
 */
const runDeleteSucceeds = async (
  config: TestConfig,
  authToken: string,
  deletePayload: DeletePayload,
  entityType: EntityType
): Promise<{ readonly result: ScenarioResult; readonly gone: boolean }> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  const deleteUrl = deletePayload.url
    ? `${config.serverUrl}/${deletePayload.url}`
    : buildResourceUrl(config.serverUrl, config.resource, deletePayload.id, keyTypeOf(entityType));

  const response = await odataRequest({
    method: 'DELETE',
    url: deleteUrl,
    authToken
  });

  assertions.push(validateStatusCode(response, [204]));
  assertions.push(validateODataVersionHeader(response));

  // Follow-up GET should return 404
  const getResponse = await odataRequest({
    method: 'GET',
    url: deleteUrl,
    authToken
  });
  assertions.push(validateStatusCode(getResponse, [404]));
  assertions.push(validateODataVersionHeader(getResponse));

  return {
    result: buildScenarioResult('delete-succeeds', SCENARIO_TAGS['delete-succeeds'], assertions, start),
    gone: getResponse.status === 404
  };
};

/**
 * DELETE to a non-existent resource URL. Validates that the server returns
 * a 4xx status code (400-499) and the OData-Version header.
 */
const runDeleteFails = async (
  config: TestConfig,
  authToken: string,
  deletePayload: DeletePayload,
  entityType: EntityType
): Promise<ScenarioResult> => {
  const start = Date.now();
  const assertions: TestAssertion[] = [];

  const deleteUrl = deletePayload.url
    ? `${config.serverUrl}/${deletePayload.url}`
    : buildResourceUrl(config.serverUrl, config.resource, deletePayload.id, keyTypeOf(entityType));

  const response = await odataRequest({
    method: 'DELETE',
    url: deleteUrl,
    authToken
  });

  assertions.push(validateStatusCodeRange(response, 400, 499));
  assertions.push(validateODataVersionHeader(response));

  return buildScenarioResult('delete-fails', SCENARIO_TAGS['delete-fails'], assertions, start);
};
