/**
 * Snapshot server for the sampling A/B (#386): a local OData provider over a RECORD-level snapshot.
 *
 * Why records and not saved pages: the interleaved walk issues requests the archived run never made
 * (a Timestamp Descending page carrying a different `$expand` at a watermark the old run reached
 * under another one, a NextLink chain resumed after a rotation). A page replay keyed by URL cannot
 * answer those, so the A/B serves the DISTINCT RECORDS a capture produced and evaluates each query
 * over them. The old driver and the new one then see the same provider, and the differ compares
 * what each one concluded.
 *
 * What it answers, which is what the legacy replication iterator and its count probe send:
 *   - count probe        GET /{Resource}?$count=true                          → { @odata.count }
 *   - TopAndSkip         GET /{Resource}?$top=N&$skip=M                       → records [M, M+N)
 *   - TimestampAsc/Desc  GET /{Resource}?$top=N&$filter=<ts op iso>[ and …]&$orderby=<ts asc|desc>
 *   - NextLink           GET /{Resource} (+ Prefer: odata.maxpagesize=N), then the @odata.nextLink,
 *                        which carries the request's own $filter/$orderby/$expand the way a real server
 *                        bakes them into its continuation
 *   - $expand=A,B        children attached by a declared join, so an expansion rides on a parent page
 *                        exactly as a provider delivers it
 *
 * Faults are opt-in and deliberately crude: each is one transport defect the acceptance test has to
 * show the new walk still surfaces at the chosen depth floor.
 *
 * Every request URL is logged so a test can count requests per strategy by URL shape; the legacy
 * engine does not record the strategy on its responses trace.
 */

import type { Server } from 'node:http';
import express from 'express';

export interface ExpansionJoin {
  /** The child resource whose records are attached. */
  readonly resource: string;
  /** Field on the parent record the join compares. */
  readonly parentKey: string;
  /** Field on the child record the join compares. */
  readonly childKey: string;
}

export interface SnapshotFaults {
  /**
   * A pager that repeats: the page after `page` of `resource` is served as `page` again, for walks
   * driven by `$skip` or by the server's continuation. The walk still advances afterwards, so the
   * records of the skipped page are what the fault costs.
   */
  readonly repeatPage?: { readonly resource: string; readonly page: number };
  /**
   * A timestamp gap: records of `resource` with a timestamp in [from, to] are omitted from every
   * response to a timestamp-FILTERED request. A walk without the filter still sees them, which is
   * what makes this a masked failure under today's three full passes.
   */
  readonly dropWindow?: { readonly resource: string; readonly from: string; readonly to: string };
}

export interface SnapshotServerOptions {
  /** Records per resource, the distinct set a capture produced. */
  readonly resources: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>;
  /** Per parent resource, per expansion field name, how the children attach. */
  readonly expansions?: Readonly<Record<string, Readonly<Record<string, ExpansionJoin>>>>;
  /** Timestamp field the strategies filter and order on (the engine hardcodes ModificationTimestamp). */
  readonly timestampField?: string;
  readonly faults?: SnapshotFaults;
}

export interface SnapshotServer {
  readonly url: string;
  /** Every request path and query received, in order. */
  readonly requests: ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

const DEFAULT_PAGE_SIZE = 100;

const toInt = (v?: string): number | undefined => (v == null ? undefined : Number.parseInt(v, 10));

const timeOf = (record: Record<string, unknown>, tsField: string): number => new Date(String(record[tsField])).getTime();

/** The timestamp boundary clause the timestamp strategies emit; other clauses (OriginatingSystem) are ignored. */
const parseTimestampClause = (filter: string | undefined, tsField: string): { op: string; bound: number } | undefined => {
  const match = filter?.match(new RegExp(`${tsField}\\s+(ge|gt|le|lt)\\s+(\\S+)`));
  return match ? { op: match[1], bound: new Date(match[2]).getTime() } : undefined;
};

const applyTimestampClause = (
  records: ReadonlyArray<Record<string, unknown>>,
  clause: { op: string; bound: number } | undefined,
  tsField: string
): ReadonlyArray<Record<string, unknown>> => {
  if (!clause) return records;
  return records.filter(r => {
    const t = timeOf(r, tsField);
    if (clause.op === 'ge') return t >= clause.bound;
    if (clause.op === 'gt') return t > clause.bound;
    if (clause.op === 'le') return t <= clause.bound;
    return t < clause.bound;
  });
};

/**
 * No `$orderby` keeps insertion order, the server's default (what TopAndSkip and NextLink rely on).
 * With `$orderby <ts> asc|desc` sort by the timestamp, tie-broken by the first key-like field so
 * equal-timestamp paging is deterministic.
 */
const applyOrderby = (
  records: ReadonlyArray<Record<string, unknown>>,
  orderby: string | undefined,
  tsField: string
): ReadonlyArray<Record<string, unknown>> => {
  if (!orderby) return records;
  const desc = orderby.toLowerCase().includes('desc');
  const keyOf = (r: Record<string, unknown>): string => String(r.ListingKey ?? r.MediaKey ?? Object.values(r)[0] ?? '');
  return [...records].sort((a, b) => {
    const ta = timeOf(a, tsField);
    const tb = timeOf(b, tsField);
    if (ta !== tb) return desc ? tb - ta : ta - tb;
    return desc ? keyOf(b).localeCompare(keyOf(a)) : keyOf(a).localeCompare(keyOf(b));
  });
};

const parseMaxPageSize = (prefer: string | undefined): number | undefined => {
  const match = prefer?.match(/odata\.maxpagesize\s*=\s*(\d+)/i);
  return match ? Number.parseInt(match[1], 10) : undefined;
};

/** Attach the requested expansions to one parent record by the declared joins. Unknown names are ignored, as a server ignores them. */
const expandRecord = (
  record: Record<string, unknown>,
  expand: ReadonlyArray<string>,
  joins: Readonly<Record<string, ExpansionJoin>> | undefined,
  resources: SnapshotServerOptions['resources']
): Record<string, unknown> => {
  const attached = expand.flatMap(name => {
    const join = joins?.[name];
    if (!join) return [];
    const children = (resources[join.resource] ?? []).filter(child => child[join.childKey] === record[join.parentKey]);
    return [[name, children] as const];
  });
  return { ...record, ...Object.fromEntries(attached) };
};

export const startSnapshotServer = async (opts: SnapshotServerOptions): Promise<SnapshotServer> => {
  const tsField = opts.timestampField ?? 'ModificationTimestamp';
  const requests: string[] = [];
  const app = express();

  app.get('/:resource', (req, res) => {
    const resource = req.params.resource;
    const rows = opts.resources[resource];
    requests.push(req.originalUrl);
    if (!rows) {
      res.status(404).json({ error: { code: '404', message: `No resource '${resource}' in the snapshot` } });
      return;
    }

    const q = req.query as Record<string, string | undefined>;
    const base = `${req.protocol}://${req.get('host')}`;

    // Count probe: the engine reads @odata.count once per resource and pages separately.
    if (q.$count === 'true' && q.$top == null && q.$skip == null && q.$filter == null) {
      res.json({ '@odata.count': rows.length, value: [] });
      return;
    }

    const clause = parseTimestampClause(q.$filter, tsField);
    const gap = opts.faults?.dropWindow;
    const visible =
      clause && gap && gap.resource === resource
        ? rows.filter(r => {
            const t = timeOf(r, tsField);
            return t < new Date(gap.from).getTime() || t > new Date(gap.to).getTime();
          })
        : rows;

    const ordered = applyOrderby(applyTimestampClause(visible, clause, tsField), q.$orderby, tsField);
    const pageSize = toInt(q.$top) ?? parseMaxPageSize(req.get('prefer')) ?? DEFAULT_PAGE_SIZE;
    const requestedSkip = toInt(q.$skip) ?? 0;

    // A pager that repeats: the request for the page after `page` is answered with `page` again.
    const repeat = opts.faults?.repeatPage;
    const requestedPage = Math.floor(requestedSkip / pageSize) + 1;
    const skip = repeat && repeat.resource === resource && requestedPage === repeat.page + 1 ? (repeat.page - 1) * pageSize : requestedSkip;

    const expand = (q.$expand ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const page = ordered.slice(skip, skip + pageSize).map(r => expandRecord(r, expand, opts.expansions?.[resource], opts.resources));

    const body: Record<string, unknown> = {
      '@odata.context': `${base}/$metadata#${resource}`,
      value: page
    };
    // The continuation advances past the REQUESTED page, repeat or not, so the walk moves on.
    if (requestedSkip + pageSize < ordered.length) {
      const next = new URL(`${base}/${resource}`);
      for (const key of ['$filter', '$orderby', '$expand', '$top'] as const) {
        if (q[key] != null) next.searchParams.set(key, q[key] as string);
      }
      next.searchParams.set('$skip', String(requestedSkip + pageSize));
      body['@odata.nextLink'] = next.toString();
    }
    res.json(body);
  });

  return new Promise<SnapshotServer>(resolve => {
    const server: Server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>(done => server.close(() => done()))
      });
    });
  });
};
