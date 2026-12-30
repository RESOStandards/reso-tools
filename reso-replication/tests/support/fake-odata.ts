/**
 * A small OData server for tests: one resource, held in memory, answering `$filter`, `$orderby`, `$top`, `$select`
 * and `$count` the way the engine writes them. It records every request, and its rows can change between calls.
 *
 * `$filter` supports comparisons (`eq`, `ne`, `lt`, `le`, `gt`, `ge`) of a field with a literal, joined by `and` and
 * `or`, with parentheses. A quoted literal is a string; an unquoted one is a number when it reads as one, and
 * otherwise a string (a date-time, for instance). Strings compare by `collate`, which a test can set to order them
 * differently from the client, as a database collation can.
 */

import type { JsonRecord, JsonValue } from '../../src/identity/record-identity.js';
import type { HttpClient, JsonResponse } from '../../src/sources/http.js';

export type Collation = (a: string, b: string) => number;

/** Strings by UTF-16 code unit: the client's own order. */
export const CODE_UNIT: Collation = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A dictionary order, as a database with a language collation sorts: `a` before `B`, where code units put `B` first. */
export const DICTIONARY: Collation = (a, b) => a.localeCompare(b, 'en');

export interface FakeServerOptions {
  readonly resource: string;
  readonly rows: ReadonlyArray<JsonRecord>;
  readonly collate?: Collation;
  /** Answer `$count`. Default true. */
  readonly counts?: boolean;
  /** Fail a request whose URL this matches, with a 500. */
  readonly failWhen?: (url: string) => boolean;
}

export interface FakeServer extends HttpClient {
  readonly requests: ReadonlyArray<string>;
  /** Replaces the rows the server holds. */
  readonly setRows: (rows: ReadonlyArray<JsonRecord>) => void;
  readonly rows: () => ReadonlyArray<JsonRecord>;
}

type Piece = { readonly kind: 'word' | 'string' | 'open' | 'close'; readonly text: string };

const split = (filter: string): ReadonlyArray<Piece> =>
  [...filter.matchAll(/'((?:[^']|'')*)'|\(|\)|[^\s()]+/g)].map(match =>
    match[1] !== undefined
      ? { kind: 'string', text: match[1].replace(/''/g, "'") }
      : match[0] === '('
        ? { kind: 'open', text: '(' }
        : match[0] === ')'
          ? { kind: 'close', text: ')' }
          : { kind: 'word', text: match[0] }
  );

const literalOf = (piece: Piece): JsonValue => {
  if (piece.kind === 'string') return piece.text;
  if (piece.text === 'null') return null;
  const number = Number(piece.text);
  return Number.isFinite(number) ? number : piece.text;
};

const order = (left: JsonValue | undefined, right: JsonValue, collate: Collation): number | undefined => {
  if (left === undefined || left === null || right === null) return undefined;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') return collate(left, right);
  return undefined;
};

const OPERATORS: Readonly<Record<string, (ordering: number) => boolean>> = {
  eq: ordering => ordering === 0,
  ne: ordering => ordering !== 0,
  lt: ordering => ordering < 0,
  le: ordering => ordering <= 0,
  gt: ordering => ordering > 0,
  ge: ordering => ordering >= 0
};

type Predicate = (row: JsonRecord) => boolean;

const matcher = (filter: string, collate: Collation): Predicate => {
  const pieces = split(filter);
  const at = { i: 0 };
  const peek = (): Piece | undefined => pieces[at.i];
  const take = (): Piece => {
    const piece = pieces[at.i];
    if (piece === undefined) throw new Error(`The filter ended early: ${filter}`);
    at.i += 1;
    return piece;
  };
  const primary = (): Predicate => {
    if (peek()?.kind === 'open') {
      take();
      const inner = disjunction();
      take();
      return inner;
    }
    const field = take().text;
    const operator = OPERATORS[take().text];
    if (operator === undefined) throw new Error(`An operator the fake server does not know, in ${filter}`);
    const value = literalOf(take());
    return row => {
      if (value === null) return operator(row[field] === null || row[field] === undefined ? 0 : 1);
      const ordering = order(row[field], value, collate);
      return ordering !== undefined && operator(ordering);
    };
  };
  const conjunction = (): Predicate => {
    const first = primary();
    if (peek()?.text !== 'and') return first;
    take();
    const rest = conjunction();
    return row => first(row) && rest(row);
  };
  const disjunction = (): Predicate => {
    const first = conjunction();
    if (peek()?.text !== 'or') return first;
    take();
    const rest = disjunction();
    return row => first(row) || rest(row);
  };
  const predicate = disjunction();
  if (at.i !== pieces.length) throw new Error(`The fake server did not read all of ${filter}`);
  return predicate;
};

const sorter =
  (orderby: string, collate: Collation) =>
  (a: JsonRecord, b: JsonRecord): number =>
    orderby
      .split(',')
      .map(term => term.trim().split(/\s+/))
      .map(([field, direction]) => {
        const ordering = order(a[field], b[field] ?? null, collate) ?? 0;
        return direction === 'desc' ? -ordering : ordering;
      })
      .find(ordering => ordering !== 0) ?? 0;

export const fakeServer = (options: FakeServerOptions): FakeServer => {
  const collate = options.collate ?? CODE_UNIT;
  // Local to the fake: what it holds, and what it was asked.
  const held = { rows: options.rows };
  const requests: string[] = [];
  const getJson = async (url: string): Promise<JsonResponse> => {
    requests.push(url);
    if (options.failWhen?.(url)) throw Object.assign(new Error(`GET ${url} answered 500: injected`), { name: 'HttpError', status: 500 });
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith(`/${options.resource}`)) throw new Error(`The fake server holds only ${options.resource}: ${url}`);
    const query = parsed.searchParams;
    const filter = query.get('$filter');
    const orderby = query.get('$orderby');
    const select = query.get('$select');
    const top = query.has('$top') ? Number(query.get('$top')) : Number.POSITIVE_INFINITY;
    const matching = held.rows.filter(filter ? matcher(filter, collate) : () => true);
    const sorted = orderby ? [...matching].sort(sorter(orderby, collate)) : matching;
    const fields = select ? select.split(',') : undefined;
    const value = sorted
      .slice(0, top)
      .map(row => (fields ? Object.fromEntries(fields.filter(field => field in row).map(field => [field, row[field]])) : row));
    const counted = query.get('$count') === 'true' && options.counts !== false ? { '@odata.count': matching.length } : {};
    return { url, status: 200, body: { ...counted, value }, bytes: 0, ms: 1 };
  };
  return {
    getJson,
    requests,
    setRows: rows => {
      held.rows = rows;
    },
    rows: () => held.rows
  };
};
