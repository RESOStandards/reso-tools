/**
 * The timestamp walk pages by timestamp and key, so it is exact at page seams: every record is read once, even when
 * more records share one timestamp than a page holds.
 *
 * A walk that pages by the timestamp alone cannot be: an inclusive bound (`le`) reads the boundary records again and
 * stalls on a block of shared timestamps larger than a page; an exclusive one (`lt`) skips the rest of the block.
 *
 * Offline: a fake server evaluates the walk's `$filter`, `$orderby` and `$top` over synthetic records.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STRATEGIES, ddPlans } from '../src/engine/plans.js';
import { buildModel } from '../src/model/build-model.js';
import type { HttpClient, JsonResponse } from '../src/sources/http.js';
import { walk } from '../src/sources/walks.js';

const ROOT = 'http://server.test';
const engine = buildModel(readFileSync(new URL('./fixtures/small-metadata.xml', import.meta.url), 'utf8'));

interface Row {
  readonly ListingKey: string;
  readonly ModificationTimestamp: string | null;
}

const T1 = '2026-12-01T00:00:00.000Z';
const T2 = '2026-12-02T00:00:00.000Z';
const T3 = '2026-12-03T00:00:00.000Z';
// Five records share T2: more than a page of two holds.
const ROWS: ReadonlyArray<Row> = [
  { ListingKey: 'a', ModificationTimestamp: T3 },
  { ListingKey: 'b', ModificationTimestamp: T2 },
  { ListingKey: 'c', ModificationTimestamp: T2 },
  { ListingKey: "d'e", ModificationTimestamp: T2 },
  { ListingKey: 'f', ModificationTimestamp: T2 },
  { ListingKey: 'g', ModificationTimestamp: T2 },
  { ListingKey: 'h', ModificationTimestamp: T1 }
];

// A small evaluator for the filters a timestamp walk writes: comparisons joined by `and` and `or`, with parentheses.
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

const compare = (left: string | null, op: string, right: string): boolean => {
  if (left === null) return false;
  if (op === 'eq') return left === right;
  if (op === 'lt') return left < right;
  if (op === 'le') return left <= right;
  if (op === 'gt') return left > right;
  if (op === 'ge') return left >= right;
  throw new Error(`operator ${op}`);
};

const matcher = (filter: string): ((row: Row) => boolean) => {
  const tokens = split(filter);
  const at = { i: 0 };
  const peek = (): Piece | undefined => tokens[at.i];
  const take = (): Piece => {
    const piece = tokens[at.i];
    if (piece === undefined) throw new Error(`filter ended early: ${filter}`);
    at.i += 1;
    return piece;
  };
  const primary = (): ((row: Row) => boolean) => {
    if (peek()?.kind === 'open') {
      take();
      const inner = disjunction();
      take();
      return inner;
    }
    const field = take().text;
    const op = take().text;
    const value = take().text;
    return row => compare(field === 'ListingKey' ? row.ListingKey : row.ModificationTimestamp, op, value);
  };
  const conjunction = (): ((row: Row) => boolean) => {
    const first = primary();
    if (peek()?.text !== 'and') return first;
    take();
    const rest = conjunction();
    return row => first(row) && rest(row);
  };
  const disjunction = (): ((row: Row) => boolean) => {
    const first = conjunction();
    if (peek()?.text !== 'or') return first;
    take();
    const rest = disjunction();
    return row => first(row) || rest(row);
  };
  return disjunction();
};

const newestFirst = (a: Row, b: Row): number =>
  (b.ModificationTimestamp ?? '').localeCompare(a.ModificationTimestamp ?? '') || (a.ListingKey < b.ListingKey ? 1 : -1);

const serverOf = (rows: ReadonlyArray<Row>): HttpClient & { readonly requests: string[] } => {
  const requests: string[] = [];
  return {
    requests,
    getJson: async (url: string): Promise<JsonResponse> => {
      requests.push(url);
      const query = new URL(url).searchParams;
      const filter = query.get('$filter');
      const top = Number(query.get('$top') ?? rows.length);
      const value = rows
        .filter(filter ? matcher(filter) : () => true)
        .sort(newestFirst)
        .slice(0, top);
      return { url, status: 200, body: { value }, bytes: 0, ms: 1 };
    }
  };
};

const keysetPlan = (limit = 100) => {
  const [plan] = ddPlans(engine, { strategies: [STRATEGIES.timestampDesc], models: ['Property'], expand: 'none', pageSize: 2, limit });
  if (plan === undefined || plan.strategy.kind !== 'keyset') throw new Error('expected a keyset plan for Property');
  return plan;
};

const read = async (rows: ReadonlyArray<Row>, limit?: number) => {
  const server = serverOf(rows);
  const keys: string[] = [];
  for await (const page of walk(server, ROOT, keysetPlan(limit))) keys.push(...page.records.map(record => String(record.ListingKey)));
  return { keys, requests: server.requests };
};

describe('the timestamp walk', () => {
  it('reads every record once across a block of shared timestamps larger than a page', async () => {
    const { keys } = await read(ROWS);
    expect(keys).toEqual(['a', 'g', 'f', "d'e", 'c', 'b', 'h']);
  });

  it('reads every record once when a page ends exactly at the end of the block', async () => {
    const rows = ROWS.filter(row => row.ListingKey !== 'h' && row.ListingKey !== 'a');
    const { keys } = await read([...rows, { ListingKey: 'h', ModificationTimestamp: T1 }]);
    expect(keys).toEqual(['g', 'f', "d'e", 'c', 'b', 'h']);
  });

  it('resumes from a stored position without reading a record twice or skipping one', async () => {
    const server = serverOf(ROWS);
    const plan = keysetPlan();
    const first = walk(server, ROOT, plan);
    const page1 = await first.next();
    const page2 = await first.next();
    const position = page2.done ? undefined : page2.value.next;
    const rest: string[] = [];
    for await (const page of walk(server, ROOT, plan, position)) rest.push(...page.records.map(record => String(record.ListingKey)));
    const before = [page1, page2].flatMap(step => (step.done ? [] : step.value.records.map(record => String(record.ListingKey))));
    expect([...before, ...rest]).toEqual(['a', 'g', 'f', "d'e", 'c', 'b', 'h']);
  });

  it('stops at the record limit', async () => {
    const { keys } = await read(ROWS, 3);
    expect(keys).toEqual(['a', 'g', 'f']);
  });
});
