/**
 * Mock OData server handlers for EntityEvent compliance testing.
 *
 * Maintains in-memory EntityEvent and canary resource stores.
 * EntityEvent entries are auto-generated when canary records are created/updated/deleted.
 *
 * The mock is a server that follows its own metadata. EntityEventSequence, the key of EntityEvent, is
 * Edm.Int64: a request that writes it in quotes, as a key or in a filter, is answered 400, and its values
 * start above 2^53, where a JavaScript number no longer holds an integer exactly. The canary resource's key
 * has the type its metadata declares, and a key written as another type is answered 400 too.
 */
import { formatKeyPredicate, isNumericKeyType } from '@reso-standards/reso-client';
import type { Request, Response } from 'express';

// ── Constants ──

const ENTITY_EVENT_KEY_FIELD = 'EntityEventSequence';
const EDM_STRING = 'Edm.String';
const DEFAULT_CANARY_KEY_FIELD = 'ListingKey';

/** The first sequence the mock gives: one above 2^53, the first integer a JavaScript number cannot hold. */
export const FIRST_SEQUENCE = 9007199254740993n;

const HTTP_BAD_REQUEST = 400;
const INTEGER_TEXT = /^-?\d+$/;

// ── State ──

/** In-memory EntityEvent store, ordered by sequence. */
let entityEvents: Array<{
  EntityEventSequence: bigint;
  ResourceName: string;
  ResourceRecordKey: string;
  ResourceRecordUrl?: string;
}> = [];

let nextSequence = FIRST_SEQUENCE;

/** The canary resource's key, as its metadata declares it. Set when the server starts. */
let canaryKey: { readonly field: string; readonly type: string } = { field: DEFAULT_CANARY_KEY_FIELD, type: EDM_STRING };

/** Every request to `/EntityEvent(<key>)` since the last reset, as the method and the path the mock received. */
let entityEventKeyRequests: string[] = [];

/** In-memory canary resource store, keyed by record key. */
const canaryStore = new Map<string, Record<string, unknown>>();

/** Base URL, set when the server starts. */
let baseUrl = 'http://localhost:8800';

/**
 * Ways the mock can misbehave when asked for the records events point to. Every one is off by default, so a mock
 * that sets none answers as it always has. They apply to the two reads the record check makes, the collection
 * query (`GET /Resource?$filter=...`) and the request by key (`GET /Resource('key')`), and to nothing else.
 */
export interface RecordCheckBehaviors {
  /** Keys the collection query leaves out of its answer although the records exist, as a first page would. */
  readonly batchOmitsKeys?: ReadonlyArray<string>;
  /** The status the collection query answers with instead of `200`. */
  readonly batchStatus?: number;
  /** The status a request by key answers with, per key, instead of the stored record: `404`, `500` and so on. */
  readonly keyStatuses?: Readonly<Record<string, number>>;
  /** Keys whose request by key gets no answer at all: the connection is closed without a response. */
  readonly keyDropsConnection?: ReadonlyArray<string>;
  /** A server with no valid sample: every record read, the collection query and each request by key, answers this status. */
  readonly noValidSampleStatus?: number;
}

const NO_RECORD_CHECK_BEHAVIORS: RecordCheckBehaviors = {};

let recordCheckBehaviors: RecordCheckBehaviors = NO_RECORD_CHECK_BEHAVIORS;

/** The query option the mock puts in the `@odata.nextLink` of a collection answer that left keys out. */
export const NEXT_PAGE_OPTION = '$skiptoken';

/** Every read of the canary resource since the last reset, as the path and query the mock received, in order. */
let recordReads: string[] = [];

// ── Helpers ──

/** A key as a request wrote it: its value, and whether it was in quotes. */
interface WrittenKey {
  readonly value: string;
  readonly quoted: boolean;
}

/** The key predicate at the end of a request path: `('abc')`, with doubled quotes inside, or `(123)`. */
const KEY_PREDICATE = /\((?:'((?:[^']|'')*)'|([^()',=]+))\)$/;

const writtenKey = (path: string): WrittenKey | undefined => {
  const match = decodeURIComponent(path).match(KEY_PREDICATE);
  if (!match) return undefined;
  return match[1] !== undefined ? { value: match[1].replaceAll("''", "'"), quoted: true } : { value: match[2], quoted: false };
};

/** True when the key was written as its type requires: a numeric key bare, any other key in quotes. */
const writtenAsType = (key: WrittenKey, edmType: string): boolean =>
  isNumericKeyType(edmType) ? !key.quoted && INTEGER_TEXT.test(key.value) : key.quoted;

/** The canary key a request names, when it is written as the key's type requires. */
const canaryKeyOf = (path: string): string | undefined => {
  const key = writtenKey(path);
  return key && writtenAsType(key, canaryKey.type) ? key.value : undefined;
};

const sendBadKey = (res: Response, field: string, edmType: string): void => {
  res.set('OData-Version', '4.01');
  res.status(HTTP_BAD_REQUEST).json({
    error: { code: String(HTTP_BAD_REQUEST), message: `${field} is ${edmType}: the literal is not valid for that type` }
  });
};

/**
 * Sends a JSON body in which a bigint is written as a JSON number with every digit, which `JSON.stringify`
 * cannot do. This is how a server writes an Edm.Int64 above 2^53.
 */
const BIGINT_MARK = '@bigint:';
const MARKED_BIGINT = new RegExp(`"${BIGINT_MARK}(-?\\d+)"`, 'g');
const sendJson = (res: Response, body: unknown): void => {
  const text = JSON.stringify(body, (_key, value: unknown) => (typeof value === 'bigint' ? `${BIGINT_MARK}${value}` : value));
  res.type('application/json').send(text.replace(MARKED_BIGINT, '$1'));
};

/** A canary record's URL, with its key written as the key's type requires. */
const canaryUrl = (resource: string, key: string): string => `${baseUrl}/${resource}${formatKeyPredicate(key, canaryKey.type)}`;

const addEntityEvent = (resourceName: string, resourceRecordKey: string, withRecordUrl = true): void => {
  entityEvents.push({
    EntityEventSequence: nextSequence++,
    ResourceName: resourceName,
    ResourceRecordKey: resourceRecordKey,
    ...(withRecordUrl ? { ResourceRecordUrl: canaryUrl(resourceName, resourceRecordKey) } : {})
  });
};

/**
 * The first field in a filter that is numeric and compared with a quoted literal. A server that follows its
 * metadata answers such a filter 400: a quoted literal is a string.
 */
const quotedNumericField = (filter: string, numericFields: ReadonlyArray<string>): string | undefined =>
  filter
    .split(' and ')
    .map(clause => clause.trim().match(/^(\w+)\s+(?:eq|ne|gt|ge|lt|le|in)\s+(.+)$/))
    .find(match => match && numericFields.includes(match[1]) && match[2].includes("'"))?.[1];

/**
 * Parses a simple OData $filter string. Supports:
 * - `FieldName eq 'value'` (string equality)
 * - `FieldName eq value` (numeric equality)
 * - `FieldName gt value` (numeric greater than)
 * - `FieldName in ('v1','v2','v3')` (set membership)
 * - Combined with `and`
 */
const matchesFilter = (record: Record<string, unknown>, filter: string): boolean => {
  // Split on ' and ' (simple — doesn't handle nested parens in general, but works for our cases)
  const clauses = filter.split(' and ');
  return clauses.every(clause => {
    const trimmed = clause.trim();

    // Handle `in` operator: FieldName in ('v1','v2')
    const inMatch = trimmed.match(/^(\w+)\s+in\s+\((.+)\)$/);
    if (inMatch) {
      const field = inMatch[1];
      const values = inMatch[2].split(',').map(v => v.trim().replace(/^'|'$/g, ''));
      return values.includes(String(record[field]));
    }

    // Handle `gt` operator: FieldName gt value. Compared as integers of any size, never as numbers.
    const gtMatch = trimmed.match(/^(\w+)\s+gt\s+(\d+)$/);
    if (gtMatch) {
      const field = gtMatch[1];
      const threshold = BigInt(gtMatch[2]);
      const value = record[field];
      return (typeof value === 'bigint' || typeof value === 'number') && BigInt(value) > threshold;
    }

    // Handle `eq` operator: FieldName eq 'value' or FieldName eq value
    const eqMatch = trimmed.match(/^(\w+)\s+eq\s+'?([^']*)'?$/);
    if (eqMatch) {
      const field = eqMatch[1];
      const expected = eqMatch[2];
      return String(record[field]) === expected;
    }

    return true;
  });
};

// ── Public Configuration ──

export const setBaseUrl = (url: string): void => {
  baseUrl = url;
};

/** Sets the canary resource's key field and its Edm type, from the metadata the server serves. */
export const setCanaryKey = (field: string, type: string): void => {
  canaryKey = { field, type };
};

export const resetStore = (): void => {
  entityEvents = [];
  nextSequence = FIRST_SEQUENCE;
  canaryStore.clear();
  recordCheckBehaviors = NO_RECORD_CHECK_BEHAVIORS;
  recordReads = [];
  entityEventKeyRequests = [];
};

/** Sets the sequence the next event gets, to model a log that has reached a given size. `resetStore` puts it back. */
export const setNextSequence = (sequence: bigint): void => {
  nextSequence = sequence;
};

/** The requests to `/EntityEvent(<key>)` since the last reset, as `METHOD path`, in order. */
export const getEntityEventKeyRequests = (): ReadonlyArray<string> => [...entityEventKeyRequests];

/** The reads of the canary resource since the last reset: collection queries and requests by key, in order. */
export const getRecordReads = (): ReadonlyArray<string> => [...recordReads];

/** Turns record-check misbehaviors on. `resetStore` turns every one off again. */
export const setRecordCheckBehaviors = (behaviors: RecordCheckBehaviors): void => {
  recordCheckBehaviors = behaviors;
};

export const seedEntityEvents = (
  events: ReadonlyArray<{
    ResourceName: string;
    ResourceRecordKey: string;
  }>,
  options?: {
    /** Whether each event carries the optional ResourceRecordUrl. On by default, as it always has been. */
    readonly recordUrls?: boolean;
  }
): void => {
  for (const e of events) {
    addEntityEvent(e.ResourceName, e.ResourceRecordKey, options?.recordUrls ?? true);
  }
};

export const seedCanaryRecord = (key: string, record: Record<string, unknown>): void => {
  canaryStore.set(key, record);
};

// ── Route Handlers ──

export const handleMetadata =
  (metadataXml: string) =>
  (_req: Request, res: Response): void => {
    res.type('application/xml').send(metadataXml);
  };

export const handleTokenEndpoint =
  () =>
  (_req: Request, res: Response): void => {
    res.json({ access_token: 'mock-access-token', token_type: 'Bearer', expires_in: 3600 });
  };

/** GET /EntityEvent — collection query with $filter, $orderby, $top, $skip, $count. */
export const handleEntityEventQuery =
  () =>
  (req: Request, res: Response): void => {
    let results = [...entityEvents];

    // $filter
    const filter = req.query.$filter as string | undefined;
    if (filter) {
      if (quotedNumericField(filter, [ENTITY_EVENT_KEY_FIELD]) !== undefined) {
        sendBadKey(res, ENTITY_EVENT_KEY_FIELD, 'Edm.Int64');
        return;
      }
      results = results.filter(r => matchesFilter(r as unknown as Record<string, unknown>, filter));
    }

    // $orderby
    const orderby = req.query.$orderby as string | undefined;
    if (orderby) {
      const desc = orderby.includes('desc');
      const ascending = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
      results.sort((a, b) =>
        desc ? ascending(b.EntityEventSequence, a.EntityEventSequence) : ascending(a.EntityEventSequence, b.EntityEventSequence)
      );
    }

    // $count
    const includeCount = req.query.$count === 'true';
    const totalCount = results.length;

    // $skip
    const skip = Number(req.query.$skip) || 0;
    if (skip > 0) {
      results = results.slice(skip);
    }

    // $top
    const top = Number(req.query.$top);
    if (top > 0) {
      results = results.slice(0, top);
    }

    const body: Record<string, unknown> = {
      '@odata.context': `${baseUrl}/$metadata#EntityEvent`,
      value: results
    };

    if (includeCount) {
      body['@odata.count'] = totalCount;
    }

    res.set('OData-Version', '4.01');
    sendJson(res, body);
  };

/** The EntityEvent key a request names, or undefined after answering 400 for a key that is not a bare integer. */
const entityEventKeyOf = (req: Request, res: Response): string | undefined => {
  entityEventKeyRequests.push(`${req.method} ${req.path}`);
  const key = writtenKey(req.path);
  if (key && writtenAsType(key, 'Edm.Int64')) return key.value;
  sendBadKey(res, ENTITY_EVENT_KEY_FIELD, 'Edm.Int64');
  return undefined;
};

/** GET /EntityEvent(key): single entity by key. The key is Edm.Int64, so a quoted key is answered 400. */
export const handleEntityEventByKey =
  () =>
  (req: Request, res: Response): void => {
    const key = entityEventKeyOf(req, res);
    if (key === undefined) return;
    const event = entityEvents.find(e => String(e.EntityEventSequence) === key);

    res.set('OData-Version', '4.01');
    if (event) {
      sendJson(res, { '@odata.context': `${baseUrl}/$metadata#EntityEvent/$entity`, ...event });
    } else {
      res.status(404).send();
    }
  };

/** POST/PATCH/DELETE /EntityEvent: 405 (read-only resource), after a 400 for a key that is not a bare integer. */
export const handleEntityEventWrite =
  () =>
  (req: Request, res: Response): void => {
    if (req.path !== '/EntityEvent' && entityEventKeyOf(req, res) === undefined) return;
    res.set('OData-Version', '4.01');
    res.status(405).json({
      error: { code: '405', message: 'EntityEvent is a read-only resource' }
    });
  };

/** POST /{canaryResource} — create a record. */
export const handleCanaryCreate =
  (resource: string) =>
  (req: Request, res: Response): void => {
    const body = req.body as Record<string, unknown>;
    const key = String(body[canaryKey.field] ?? Date.now());
    // A numeric key is a number in the record, with every digit; any other key is text.
    const keyValue = isNumericKeyType(canaryKey.type) && INTEGER_TEXT.test(key) ? BigInt(key) : key;
    const record = { ...body, [canaryKey.field]: keyValue, ModificationTimestamp: new Date().toISOString() };
    canaryStore.set(key, record);
    addEntityEvent(resource, key);

    const locationUrl = canaryUrl(resource, key);
    res.set({ 'OData-Version': '4.01', Location: locationUrl, EntityId: key, 'Preference-Applied': 'return=representation' });
    res.status(201);
    sendJson(res, {
      '@odata.context': `${baseUrl}/$metadata#${resource}/$entity`,
      '@odata.id': locationUrl,
      '@odata.editLink': locationUrl,
      ...record
    });
  };

/** PATCH /{canaryResource}('key') — update a record. */
export const handleCanaryUpdate =
  (resource: string) =>
  (req: Request, res: Response): void => {
    const key = canaryKeyOf(req.path);
    if (key === undefined) {
      sendBadKey(res, canaryKey.field, canaryKey.type);
      return;
    }
    if (!canaryStore.has(key)) {
      res.set('OData-Version', '4.01');
      res.status(404).send();
      return;
    }
    const existing = canaryStore.get(key)!;
    const updated = { ...existing, ...(req.body as Record<string, unknown>), ModificationTimestamp: new Date().toISOString() };
    canaryStore.set(key, updated);
    addEntityEvent(resource, key);

    res.set({ 'OData-Version': '4.01', 'Preference-Applied': 'return=minimal' });
    res.status(204).send();
  };

/** DELETE /{canaryResource}('key') — delete a record. */
export const handleCanaryDelete =
  (resource: string) =>
  (req: Request, res: Response): void => {
    const key = canaryKeyOf(req.path);
    if (key === undefined) {
      sendBadKey(res, canaryKey.field, canaryKey.type);
      return;
    }
    if (!canaryStore.has(key)) {
      res.set('OData-Version', '4.01');
      res.status(404).send();
      return;
    }
    canaryStore.delete(key);
    addEntityEvent(resource, key);

    res.set('OData-Version', '4.01');
    res.status(204).send();
  };

/** GET /{canaryResource}('key') — read a single record. */
export const handleCanaryGet =
  (resource: string) =>
  (req: Request, res: Response): void => {
    const key = canaryKeyOf(req.path);
    recordReads.push(req.originalUrl);

    if (key === undefined) {
      sendBadKey(res, canaryKey.field, canaryKey.type);
      return;
    }

    if (key && recordCheckBehaviors.keyDropsConnection?.includes(key)) {
      req.socket.destroy();
      return;
    }

    const forcedStatus = recordCheckBehaviors.noValidSampleStatus ?? (key ? recordCheckBehaviors.keyStatuses?.[key] : undefined);
    if (forcedStatus !== undefined) {
      res.set('OData-Version', '4.01');
      res.status(forcedStatus).send();
      return;
    }

    if (!key || !canaryStore.has(key)) {
      res.set('OData-Version', '4.01');
      res.status(404).send();
      return;
    }
    const record = canaryStore.get(key)!;
    res.set('OData-Version', '4.01');
    sendJson(res, {
      '@odata.context': `${baseUrl}/$metadata#${resource}/$entity`,
      ...record
    });
  };

/** GET /{canaryResource} — collection query with $filter support. */
export const handleCanaryQuery =
  (resource: string) =>
  (req: Request, res: Response): void => {
    recordReads.push(req.originalUrl);

    const forcedStatus = recordCheckBehaviors.noValidSampleStatus ?? recordCheckBehaviors.batchStatus;
    if (forcedStatus !== undefined) {
      res.set('OData-Version', '4.01');
      res.status(forcedStatus).send();
      return;
    }

    // A collection answer that leaves keys out is a first page: the keys it left out are the next page.
    const omitted = new Set(recordCheckBehaviors.batchOmitsKeys ?? []);
    const isNextPage = req.query[NEXT_PAGE_OPTION] !== undefined;
    let records = [...canaryStore.entries()].filter(([key]) => omitted.has(key) === isNextPage).map(([, record]) => record);

    const filter = req.query.$filter as string | undefined;
    if (filter) {
      if (isNumericKeyType(canaryKey.type) && quotedNumericField(filter, [canaryKey.field]) !== undefined) {
        sendBadKey(res, canaryKey.field, canaryKey.type);
        return;
      }
      records = records.filter(r => matchesFilter(r, filter));
    }

    res.set('OData-Version', '4.01');
    sendJson(res, {
      '@odata.context': `${baseUrl}/$metadata#${resource}`,
      value: records,
      ...(omitted.size > 0 && !isNextPage ? { '@odata.nextLink': `${baseUrl}/${resource}?${NEXT_PAGE_OPTION}=next` } : {})
    });
  };
