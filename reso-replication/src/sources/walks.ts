/**
 * Walks over an OData resource: each yields pages of records and the position after each page, so a walk can resume
 * from any page it finished.
 *
 * - `nextLink`: server-driven paging, following `@odata.nextLink`, with `Prefer: odata.maxpagesize`.
 * - `keyset`: newest first by a timestamp field and the key, each page asking for what sorts after the last record
 *   it has: `(T lt t) or (T eq t and Key lt k)`. Exact: no record is skipped or repeated at a page boundary, which the
 *   earlier inclusive-boundary walk could only approximate, with a one-second step and a gap report when a page held a
 *   single timestamp. Needs a single-field key.
 */

import { formatLiteral } from '@reso-standards/odata-expression-parser';
import type { JsonRecord, JsonValue } from '../identity/record-identity.js';
import type { ModelDef } from '../model/types.js';
import type { HttpClient } from './http.js';

export type WalkStrategy =
  | {
      readonly kind: 'nextLink';
      readonly maxPageSize: number;
      readonly filter?: string;
      readonly orderby?: string;
    }
  | {
      readonly kind: 'keyset';
      /** The timestamp field to walk by, newest first. */
      readonly field: string;
      readonly top: number;
      readonly filter?: string;
    }
  | {
      /** One RESO Common Format payload file, read in pages of `pageSize` records. */
      readonly kind: 'rcf';
      /** The payload's name within the input. */
      readonly source: string;
      readonly pageSize: number;
    };

export interface WalkPlan {
  /** A label for logs, checkpoints and reports, unique within a run. */
  readonly name: string;
  readonly model: ModelDef;
  /** Navigation properties to `$expand`. */
  readonly expand: ReadonlyArray<string>;
  readonly strategy: WalkStrategy;
  /** Stop after this many top-level records. */
  readonly limit: number;
}

export interface Page {
  /** Where the page was read: a request URL, or a payload file and the record it starts at. */
  readonly url: string;
  readonly records: ReadonlyArray<JsonRecord>;
  /** The HTTP status; 0 for a page not read over HTTP, whose `ms` and `bytes` are 0 as well. */
  readonly status: number;
  readonly ms: number;
  readonly bytes: number;
  /** Where the walk is after this page; undefined when the walk is done. */
  readonly next: JsonValue | undefined;
}

const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The records of a response body's `value` array. */
export const recordsOf = (body: unknown): ReadonlyArray<JsonRecord> => {
  if (!isRecord(body) || !Array.isArray(body.value)) throw new Error('The response has no "value" array.');
  return body.value.filter(isRecord);
};

/** Joins query options into a query string, encoding each value; an option without a value is left out. */
export const queryString = (options: ReadonlyArray<readonly [string, string | undefined]>): string =>
  options
    .filter((option): option is readonly [string, string] => option[1] !== undefined && option[1] !== '')
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&');

const resourceUrl = (serviceRoot: string, plan: WalkPlan, options: ReadonlyArray<readonly [string, string | undefined]>): string => {
  const query = queryString([...options, ['$expand', plan.expand.length > 0 ? plan.expand.join(',') : undefined]]);
  return `${serviceRoot.replace(/\/+$/, '')}/${plan.model.name}${query ? `?${query}` : ''}`;
};

/**
 * A next link on the service's own origin. Servers behind a proxy or in a container often write their internal host
 * into next links; the path and query are theirs, the origin is the one the client was given.
 */
export const onServiceOrigin = (nextLink: string, serviceRoot: string): string => {
  const base = new URL(serviceRoot);
  const link = new URL(nextLink, base);
  const rebased = link.origin === base.origin ? link.toString() : `${base.origin}${link.pathname}${link.search}`;
  // A next link that resolves to the service root (a link such as `//Property?...`, whose resource became a host
  // name) would page through the service document. It is the server's error, and the walk stops on it.
  const trimmed = (path: string): string => path.replace(/\/+$/, '');
  if (trimmed(new URL(rebased).pathname) === trimmed(base.pathname)) {
    throw new Error(`The next link ${nextLink} does not address a resource: it resolves to the service root.`);
  }
  return rebased;
};

/** The response's `@odata.nextLink`, when it has one. */
export const nextLinkOf = (body: unknown): string | undefined => {
  if (!isRecord(body)) return undefined;
  const link = body['@odata.nextLink'];
  return typeof link === 'string' && link.length > 0 ? link : undefined;
};

async function* nextLinkWalk(http: HttpClient, serviceRoot: string, plan: WalkPlan, from: JsonValue | undefined): AsyncGenerator<Page> {
  if (plan.strategy.kind !== 'nextLink') return;
  const { maxPageSize, filter, orderby } = plan.strategy;
  const headers = { Prefer: `odata.maxpagesize=${maxPageSize}` };
  const state = {
    url:
      typeof from === 'string'
        ? from
        : resourceUrl(serviceRoot, plan, [
            ['$filter', filter],
            ['$orderby', orderby]
          ]),
    seen: 0
  };
  while (state.seen < plan.limit) {
    const response = await http.getJson(state.url, headers);
    const records = recordsOf(response.body).slice(0, plan.limit - state.seen);
    state.seen += records.length;
    const link = nextLinkOf(response.body);
    const next = link && state.seen < plan.limit && records.length > 0 ? onServiceOrigin(link, serviceRoot) : undefined;
    yield { url: response.url, records, status: response.status, ms: response.ms, bytes: response.bytes, next };
    if (next === undefined) return;
    state.url = next;
  }
}

/** The keyset position: the last record's timestamp and key. */
interface KeysetPosition {
  readonly t: string;
  readonly k: string | number;
}

const isKeysetPosition = (value: JsonValue | undefined): value is KeysetPosition & JsonRecord =>
  isRecord(value) && typeof value.t === 'string' && (typeof value.k === 'string' || typeof value.k === 'number');

async function* keysetWalk(http: HttpClient, serviceRoot: string, plan: WalkPlan, from: JsonValue | undefined): AsyncGenerator<Page> {
  if (plan.strategy.kind !== 'keyset') return;
  const { field, top, filter } = plan.strategy;
  const [keyField] = plan.model.keyFields;
  if (plan.model.keyFields.length !== 1 || keyField === undefined)
    throw new Error(`A keyset walk needs a single-field key; ${plan.model.name} has ${plan.model.keyFields.length}.`);
  const keyType = plan.model.fields.get(keyField)?.type ?? 'Edm.String';
  const fieldType = plan.model.fields.get(field)?.type;
  if (fieldType === undefined) throw new Error(`${plan.model.name} does not declare ${field}, so it cannot be walked by it.`);
  const after = (position: KeysetPosition): string =>
    `(${field} lt ${formatLiteral(position.t, fieldType)} or (${field} eq ${formatLiteral(position.t, fieldType)} and ${keyField} lt ${formatLiteral(position.k, keyType)}))`;
  const state: { position: KeysetPosition | undefined; seen: number } = {
    position: isKeysetPosition(from) ? { t: from.t, k: from.k } : undefined,
    seen: 0
  };
  while (state.seen < plan.limit) {
    const conditions = [filter ? `(${filter})` : undefined, state.position ? after(state.position) : undefined].filter(
      (c): c is string => c !== undefined
    );
    const url = resourceUrl(serviceRoot, plan, [
      ['$filter', conditions.length > 0 ? conditions.join(' and ') : undefined],
      ['$orderby', `${field} desc,${keyField} desc`],
      ['$top', String(Math.min(top, plan.limit - state.seen))]
    ]);
    const response = await http.getJson(url);
    const records = recordsOf(response.body);
    state.seen += records.length;
    const last = records[records.length - 1];
    const t = last?.[field];
    const k = last?.[keyField];
    const position = typeof t === 'string' && (typeof k === 'string' || typeof k === 'number') ? { t, k } : undefined;
    // A page that ends on a record without the timestamp cannot be continued from: records without it are not
    // reached by this walk (OData sorts nulls last when descending), and the walk ends.
    const next = records.length > 0 && position && state.seen < plan.limit ? position : undefined;
    yield { url: response.url, records, status: response.status, ms: response.ms, bytes: response.bytes, next };
    if (next === undefined) return;
    state.position = next;
  }
}

/** The pages of a walk, from the start or from a position a previous run recorded. */
export const walk = (http: HttpClient, serviceRoot: string, plan: WalkPlan, from?: JsonValue): AsyncGenerator<Page> => {
  if (plan.strategy.kind === 'nextLink') return nextLinkWalk(http, serviceRoot, plan, from);
  if (plan.strategy.kind === 'keyset') return keysetWalk(http, serviceRoot, plan, from);
  throw new Error(`${plan.name} reads RESO Common Format files, not a Web API.`);
};

/** The total the server reports for a resource, or undefined when it does not answer `$count`. */
export const serverCount = async (http: HttpClient, serviceRoot: string, model: ModelDef, filter?: string): Promise<number | undefined> => {
  const url = `${serviceRoot.replace(/\/+$/, '')}/${model.name}?${queryString([
    ['$filter', filter],
    ['$top', '0'],
    ['$count', 'true']
  ])}`;
  try {
    const response = await http.getJson(url);
    const count = isRecord(response.body) ? response.body['@odata.count'] : undefined;
    return typeof count === 'number' ? count : undefined;
  } catch {
    return undefined;
  }
};
