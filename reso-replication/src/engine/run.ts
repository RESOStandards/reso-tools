/**
 * A replication run: walk each plan page by page, hold every record and the walk's position in one batch per page,
 * and, when a validator is given, validate every record against the metadata as it arrives.
 *
 * The run is an async generator of events, so a CLI, a desktop client or an agent can follow it and stop it; `runToEnd`
 * drains it for a caller that wants only the result. Without a validator the run is pure replication.
 *
 * Each page is one batch: its records, their events and the walk's new position. The position is never written
 * ahead of the records it covers, so a run stopped at any point resumes from the last page it holds.
 */

import { type JsonValue, contentHash, hasKey, recordKeyOf, viewFingerprint } from '../identity/record-identity.js';
import type { EngineModel } from '../model/types.js';
import { type Availability, createAvailabilityObserver } from '../observe/availability.js';
import type { HttpClient } from '../sources/http.js';
import { type Source, odataSource } from '../sources/source.js';
import type { Page, WalkPlan } from '../sources/walks.js';
import { observeOps } from '../state/protocol.js';
import type { StateStore, StoreOp, StoredRecord } from '../state/types.js';
import { type Findings, createFindings } from '../validate/findings.js';
import type { RecordValidator, Violation } from '../validate/schema.js';
import { type FlatRecord, flatten, originKey } from './flatten.js';

/** The position a finished walk records, so a resumed run does not walk it again. */
export const WALK_DONE = { done: true } as const;

const isDone = (position: JsonValue | undefined): boolean =>
  position !== null && typeof position === 'object' && !Array.isArray(position) && (position as { done?: unknown }).done === true;

/** Where a run reads: a Web API, by its client and service root, or any source. */
export type RunSource = { readonly http: HttpClient; readonly serviceRoot: string } | { readonly source: Source };

export type RunOptions = RunSource & RunSettings;

export interface RunSettings {
  readonly engine: EngineModel;
  readonly plans: ReadonlyArray<WalkPlan>;
  readonly store: StateStore;
  /** Validate every record. Without one, the run is pure replication. */
  readonly validator?: RecordValidator;
  /** Stop at the end of the first page that holds an error. */
  readonly strict?: boolean;
  /** Ask the server for each top-level model's count before walking. Default true. */
  readonly serverCounts?: boolean;
  /** A label for the credential the run reads with, never the credential: part of each model's view. */
  readonly credentialLabel?: string;
  /** The time a record is observed at (ISO 8601). */
  readonly now?: () => string;
  /**
   * The collector findings are added to, holding any the caller made before the run, such as findings about RCF
   * payloads as a whole. Default: a new one.
   */
  readonly findings?: Findings;
}

/** The source a run reads from. */
export const sourceOf = (options: RunSource): Source =>
  'source' in options ? options.source : odataSource(options.http, options.serviceRoot);

/** Why a walk ended. */
export type WalkEnd = 'done' | 'limit' | 'strict' | 'error' | 'skipped';

export interface WalkSummary {
  readonly walk: string;
  readonly model: string;
  readonly pages: number;
  /** Top-level records read. */
  readonly records: number;
  /** Records read inside them, through `$expand`. */
  readonly expandedRecords: number;
  readonly end: WalkEnd;
  /** The walk started from a position a previous run stored, so this run did not read its earlier pages. */
  readonly resumed?: boolean;
  readonly error?: string;
}

/** Request timing per model and origin, in the report format's `RequestSummary.json` shape. */
export interface RequestSummaryRow {
  readonly ModelKey: string;
  readonly ParentModelKey?: string;
  readonly ParentFieldKey?: string;
  readonly Requests: number;
  readonly PageSize?: number;
  readonly RecordsFetched: number;
  readonly MeanResponseMs?: number;
  readonly MedianResponseMs?: number;
  readonly StdDevResponseMs?: number;
  readonly MeanResponseBytes?: number;
  readonly MedianResponseBytes?: number;
}

export type RunEvent =
  | { readonly type: 'counts'; readonly serverCounts: ReadonlyMap<string, number> }
  | { readonly type: 'walk-start'; readonly walk: string; readonly model: string; readonly resumedFrom?: JsonValue }
  | {
      readonly type: 'page';
      readonly walk: string;
      readonly url: string;
      readonly status: number;
      readonly ms: number;
      readonly bytes: number;
      readonly records: number;
      readonly expandedRecords: number;
      readonly added: number;
      readonly changed: number;
      readonly unchanged: number;
      readonly errors: number;
      readonly warnings: number;
    }
  | { readonly type: 'walk-end'; readonly summary: WalkSummary };

export type RunStatus = 'complete' | 'stopped-strict' | 'failed';

export interface RunResult {
  readonly status: RunStatus;
  readonly walks: ReadonlyArray<WalkSummary>;
  readonly availability: Availability;
  readonly findings: Findings;
  readonly requests: ReadonlyArray<RequestSummaryRow>;
  readonly serverCounts: ReadonlyMap<string, number>;
  /** Records without their key: reported as findings, counted by content hash, not held. */
  readonly recordsWithoutKey: number;
  /**
   * Some walk was resumed or skipped as already done. Availability, request timing and findings then describe only
   * what this run read, not the records an earlier run read before it stopped.
   */
  readonly resumed: boolean;
}

/** Timing for one model and origin. Mutable, and local to a run. */
interface Timing {
  readonly model: string;
  readonly parentModel?: string;
  readonly parentField?: string;
  readonly ms: number[];
  readonly bytes: number[];
  records: number;
  pageSize?: number;
}

const mean = (values: ReadonlyArray<number>): number => values.reduce((sum, value) => sum + value, 0) / values.length;

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const stdDev = (values: ReadonlyArray<number>): number => {
  const average = mean(values);
  return Math.sqrt(mean(values.map(value => (value - average) ** 2)));
};

const round = (value: number): number => Math.round(value * 100) / 100;

const summaryRow = (timing: Timing): RequestSummaryRow => ({
  ModelKey: timing.model,
  ...(timing.parentModel === undefined
    ? {}
    : { ParentModelKey: timing.parentModel, ParentFieldKey: `${timing.parentModel}.${timing.parentField ?? ''}` }),
  Requests: timing.ms.length,
  ...(timing.pageSize === undefined ? {} : { PageSize: timing.pageSize }),
  RecordsFetched: timing.records,
  ...(timing.ms.length === 0
    ? {}
    : {
        MeanResponseMs: round(mean(timing.ms)),
        MedianResponseMs: round(median(timing.ms)),
        StdDevResponseMs: round(stdDev(timing.ms)),
        MeanResponseBytes: round(mean(timing.bytes)),
        MedianResponseBytes: round(median(timing.bytes))
      })
});

const pageSizeOf = (plan: WalkPlan): number =>
  plan.strategy.kind === 'nextLink'
    ? plan.strategy.maxPageSize
    : plan.strategy.kind === 'keyset'
      ? plan.strategy.top
      : plan.strategy.pageSize;

const dateFieldOf = (plan: WalkPlan): string | undefined =>
  plan.strategy.kind === 'keyset'
    ? plan.strategy.field
    : plan.model.fields.has('ModificationTimestamp')
      ? 'ModificationTimestamp'
      : undefined;

const keyFinding = (missing: ReadonlyArray<string>): Violation => ({
  field: missing.length === 1 ? missing[0] : '',
  severity: 'error',
  rule: 'key',
  message: missing.length === 0 ? 'MUST declare a key to be replicated' : `MUST carry its key (${missing.join(', ')})`
});

/**
 * The `setView` a batch needs before it holds records of a model: none when the store already holds this view.
 * Throws when the store holds the model from another view (another source, credential or field list), because hashes
 * from two views cannot be compared.
 */
export const viewOpsFor = (
  store: StateStore,
  engine: EngineModel,
  view: { readonly source: string; readonly credentialLabel?: string },
  name: string
): ReadonlyArray<StoreOp> => {
  const fingerprint = viewFingerprint({
    source: view.source,
    credentialLabel: view.credentialLabel,
    model: name,
    fields: engine.models.get(name)?.fieldOrder ?? []
  });
  const held = store.view(name);
  if (held !== undefined && held !== fingerprint) {
    throw new Error(
      `The store holds ${name} records from another view (another source, credential or field list); hashes from two views cannot be compared.`
    );
  }
  return held === undefined ? [{ op: 'setView', model: name, fingerprint }] : [];
};

/** What one page of records adds up to, before it is held. */
interface PageWork {
  readonly flat: ReadonlyArray<FlatRecord>;
  readonly observed: ReadonlyArray<StoredRecord>;
  readonly errors: number;
  readonly warnings: number;
  readonly withoutKey: number;
}

/** Runs the plans, yielding what happens, and returns the result. */
export async function* replicate(options: RunOptions): AsyncGenerator<RunEvent, RunResult> {
  const { engine, plans, store, validator } = options;
  const source = sourceOf(options);
  const now = options.now ?? (() => new Date().toISOString());
  const availability = createAvailabilityObserver(engine);
  const findings = options.findings ?? createFindings();
  // Local to the run: timing by origin key, and the views this run has recorded.
  const timings = new Map<string, Timing>();
  const views = new Set<string>();
  const totals = { withoutKey: 0 };

  const topLevelModels = [...new Set(plans.map(plan => plan.model.name))];
  const counted =
    options.serverCounts === false || source.count === undefined
      ? []
      : await Promise.all(
          topLevelModels.map(async name => {
            const model = engine.models.get(name);
            return [name, model && source.count ? await source.count(model) : undefined] as const;
          })
        );
  const serverCounts = new Map(counted.filter((entry): entry is readonly [string, number] => entry[1] !== undefined));
  yield { type: 'counts', serverCounts };

  const viewOps = (flat: ReadonlyArray<FlatRecord>): ReadonlyArray<StoreOp> => {
    const models = [...new Set(flat.map(record => record.model.name))].filter(name => !views.has(name));
    return models.flatMap((name): ReadonlyArray<StoreOp> => {
      views.add(name);
      return viewOpsFor(store, engine, { source: source.label, credentialLabel: options.credentialLabel }, name);
    });
  };

  const timeOrigin = (flat: FlatRecord, page: Page, pageSize: number, counted: Set<string>): void => {
    const key = originKey(flat.model.name, flat.origin);
    const timing: Timing = timings.get(key) ?? {
      model: flat.model.name,
      parentModel: flat.origin.parentModel,
      parentField: flat.origin.parentField,
      ms: [],
      bytes: [],
      records: 0
    };
    timings.set(key, timing);
    timing.records += 1;
    if (counted.has(key)) return;
    counted.add(key);
    timing.ms.push(page.ms);
    timing.bytes.push(page.bytes);
    timing.pageSize = pageSize;
  };

  const workOn = (plan: WalkPlan, page: Page): PageWork => {
    const observedAt = now();
    const flat = page.records.flatMap(record => flatten(engine, plan.model, record));
    const counted = new Set<string>();
    // Only HTTP responses are timed. The top-level origin is timed even for a page with no records.
    if (source.overHttp) {
      const topKey = originKey(plan.model.name, {});
      const top: Timing = timings.get(topKey) ?? { model: plan.model.name, ms: [], bytes: [], records: 0 };
      timings.set(topKey, top);
      top.ms.push(page.ms);
      top.bytes.push(page.bytes);
      top.pageSize = pageSizeOf(plan);
      counted.add(topKey);
    }
    const keys = flat.map(record => recordKeyOf(record.model, record.data));
    const work = flat.map((record, index) => {
      if (source.overHttp) timeOrigin(record, page, pageSizeOf(plan), counted);
      const key = keys[index];
      const hash = contentHash(record.data);
      const identity = hasKey(key) ? key.id : `#${hash}`;
      availability.observe(record, identity);
      const violations: ReadonlyArray<Violation> = [
        ...(hasKey(key) ? [] : [keyFinding(key.missing)]),
        ...(validator ? validator.validate(record.model.name, record.data) : [])
      ];
      findings.add(record.model.name, record.origin, identity, hasKey(key) ? key.recordKey : undefined, violations);
      const parentKey = record.parentIndex === undefined ? undefined : keys[record.parentIndex];
      const stored: StoredRecord | undefined = hasKey(key)
        ? {
            id: key.id,
            model: record.model.name,
            keyValues: key.values,
            recordKey: key.recordKey,
            hash,
            data: record.data,
            observedAt,
            ...(parentKey && hasKey(parentKey) && record.origin.parentField !== undefined
              ? { parent: { model: parentKey.model, id: parentKey.id, navigation: record.origin.parentField } }
              : {})
          }
        : undefined;
      return {
        stored,
        errors: violations.filter(violation => violation.severity === 'error').length,
        warnings: violations.filter(violation => violation.severity === 'warning').length
      };
    });
    return {
      flat,
      observed: work.flatMap(item => (item.stored ? [item.stored] : [])),
      errors: work.reduce((sum, item) => sum + item.errors, 0),
      warnings: work.reduce((sum, item) => sum + item.warnings, 0),
      withoutKey: work.filter(item => item.stored === undefined).length
    };
  };

  const summaries: WalkSummary[] = [];
  const state = { stoppedByStrict: false, failed: false };
  for (const plan of plans) {
    if (state.stoppedByStrict) break;
    const from = store.checkpoint(plan.name);
    if (isDone(from)) {
      const skipped: WalkSummary = {
        walk: plan.name,
        model: plan.model.name,
        pages: 0,
        records: 0,
        expandedRecords: 0,
        end: 'skipped',
        resumed: true
      };
      summaries.push(skipped);
      yield { type: 'walk-end', summary: skipped };
      continue;
    }
    const dateField = dateFieldOf(plan);
    if (dateField !== undefined) availability.dateFieldFor(plan.model.name, dateField);
    yield { type: 'walk-start', walk: plan.name, model: plan.model.name, ...(from === undefined ? {} : { resumedFrom: from }) };
    // Local to this walk: what it has read so far.
    const progress = { pages: 0, records: 0, expanded: 0, end: 'done' as WalkEnd, error: undefined as string | undefined };
    try {
      for await (const page of source.pages(plan, from)) {
        const work = workOn(plan, page);
        const { ops, result } = observeOps(store, work.observed);
        const position: JsonValue = page.next === undefined ? WALK_DONE : page.next;
        await store.commit([...viewOps(work.flat), ...ops, { op: 'setCheckpoint', walk: plan.name, position }]);
        progress.pages += 1;
        progress.records += page.records.length;
        progress.expanded += work.flat.length - page.records.length;
        totals.withoutKey += work.withoutKey;
        yield {
          type: 'page',
          walk: plan.name,
          url: page.url,
          status: page.status,
          ms: page.ms,
          bytes: page.bytes,
          records: page.records.length,
          expandedRecords: work.flat.length - page.records.length,
          ...result,
          errors: work.errors,
          warnings: work.warnings
        };
        if (options.strict && work.errors > 0) {
          progress.end = 'strict';
          state.stoppedByStrict = true;
          break;
        }
        if (page.next === undefined && progress.records >= plan.limit) progress.end = 'limit';
      }
    } catch (error) {
      progress.end = 'error';
      progress.error = error instanceof Error ? error.message : String(error);
      state.failed = true;
    }
    const summary: WalkSummary = {
      walk: plan.name,
      model: plan.model.name,
      pages: progress.pages,
      records: progress.records,
      expandedRecords: progress.expanded,
      end: progress.end,
      ...(from === undefined ? {} : { resumed: true }),
      ...(progress.error === undefined ? {} : { error: progress.error })
    };
    summaries.push(summary);
    yield { type: 'walk-end', summary };
  }

  return {
    status: state.failed ? 'failed' : state.stoppedByStrict ? 'stopped-strict' : 'complete',
    walks: summaries,
    availability: availability.availability(serverCounts),
    findings,
    requests: [...timings.values()].map(summaryRow),
    serverCounts,
    recordsWithoutKey: totals.withoutKey,
    resumed: summaries.some(summary => summary.resumed === true)
  };
}

/** Runs to the end, passing each event to `onEvent`, and returns the result. */
export const runToEnd = async (options: RunOptions, onEvent?: (event: RunEvent) => void): Promise<RunResult> => {
  const run = replicate(options);
  const drain = async (): Promise<RunResult> => {
    const step = await run.next();
    if (step.done === true) return step.value;
    onEvent?.(step.value);
    return drain();
  };
  return drain();
};
