/**
 * Progress hooks: what a run's events add up to, for a person or a program following it.
 *
 * - `createProgressTracker` folds run events into the replication progress shape the desktop client renders
 *   (`_type: 'replication-progress'`): records and bytes per resource, the mean response time, records per second
 *   since the start, and the slow responses. A response is slow when it is more than two standard deviations above its
 *   resource's running mean, once the resource has three timed responses: the earlier replicator's rule.
 * - `progressHook` passes a snapshot on at most once per interval and at the end of every walk. It compares times and
 *   sets no timer.
 * - `jsonLine` writes an event as one line of JSON, for an agent or a log.
 */

import type { AuditEvent } from '../audit/merge-audit.js';
import type { RunEvent } from '../engine/run.js';

export const REPLICATION_PROGRESS = 'replication-progress';

/** How long `progressHook` waits between snapshots, by default. */
export const DEFAULT_PROGRESS_INTERVAL_MS = 1000;

export interface ResourceProgress {
  readonly name: string;
  /** Top-level records read. */
  readonly records: number;
  readonly bytes: number;
  /** The mean response time, or null before a timed response. */
  readonly meanMs: number | null;
}

export interface AnomalyByResource {
  readonly resourceName: string;
  readonly meanMs: number;
  readonly count: number;
  readonly maxMs: number;
  readonly maxDeltaMs: number;
}

/** The desktop client's replication progress shape. */
export interface ReplicationProgress {
  readonly _type: typeof REPLICATION_PROGRESS;
  readonly currentStrategy?: string;
  readonly resources: ReadonlyArray<ResourceProgress>;
  readonly totalRecords: number;
  readonly totalBytes: number;
  /** Records per second since the tracker started, or null before any time has passed. */
  readonly throughput: number | null;
  readonly meanResponseMs: number | null;
  readonly anomalyCount: number;
  readonly anomaliesByResource: ReadonlyArray<AnomalyByResource>;
}

export interface ProgressTracker {
  readonly observe: (event: RunEvent) => void;
  readonly snapshot: () => ReplicationProgress;
}

export interface ProgressOptions {
  readonly now?: () => number;
}

/** A running mean and spread (Welford), with the slow responses seen so far. Mutable, and local to a tracker. */
interface Timing {
  count: number;
  mean: number;
  m2: number;
  anomalies: number;
  maxMs: number;
  maxDeltaMs: number;
}

interface ResourceState {
  records: number;
  bytes: number;
  readonly timing: Timing;
}

const newTiming = (): Timing => ({ count: 0, mean: 0, m2: 0, anomalies: 0, maxMs: 0, maxDeltaMs: 0 });

/** Adds a response time, and counts it when it is slow for this timing. */
const addTime = (timing: Timing, ms: number): void => {
  timing.count += 1;
  const delta = ms - timing.mean;
  timing.mean += delta / timing.count;
  timing.m2 += delta * (ms - timing.mean);
  if (timing.count < 3 || ms - timing.mean <= 2 * Math.sqrt(timing.m2 / timing.count)) return;
  timing.anomalies += 1;
  if (ms > timing.maxMs) {
    timing.maxMs = ms;
    timing.maxDeltaMs = ms - timing.mean;
  }
};

/** The strategy part of a walk name (`next-link:Property` is `next-link`). */
const strategyOf = (walk: string): string => walk.split(':')[0] ?? walk;

export const createProgressTracker = (options: ProgressOptions = {}): ProgressTracker => {
  const now = options.now ?? Date.now;
  const started = now();
  // Local to the tracker: the model of each walk, and what each resource has added up to.
  const models = new Map<string, string>();
  const resources = new Map<string, ResourceState>();
  const overall = { timing: newTiming(), strategy: undefined as string | undefined };

  const observe = (event: RunEvent): void => {
    if (event.type === 'walk-start') {
      models.set(event.walk, event.model);
      overall.strategy = strategyOf(event.walk);
      return;
    }
    if (event.type !== 'page') return;
    const name = models.get(event.walk) ?? 'unknown';
    const resource = resources.get(name) ?? { records: 0, bytes: 0, timing: newTiming() };
    resources.set(name, resource);
    resource.records += event.records;
    resource.bytes += event.bytes;
    if (event.ms > 0) {
      addTime(overall.timing, event.ms);
      addTime(resource.timing, event.ms);
    }
  };

  const snapshot = (): ReplicationProgress => {
    const rows = [...resources.entries()];
    const totalRecords = rows.reduce((sum, [, resource]) => sum + resource.records, 0);
    const elapsedSeconds = (now() - started) / 1000;
    const anomaliesByResource = rows
      .filter(([, resource]) => resource.timing.anomalies > 0)
      .map(
        ([name, resource]): AnomalyByResource => ({
          resourceName: name,
          meanMs: Math.round(resource.timing.mean),
          count: resource.timing.anomalies,
          maxMs: Math.round(resource.timing.maxMs),
          maxDeltaMs: Math.round(resource.timing.maxDeltaMs)
        })
      );
    return {
      _type: REPLICATION_PROGRESS,
      ...(overall.strategy === undefined ? {} : { currentStrategy: overall.strategy }),
      resources: rows.map(([name, resource]) => ({
        name,
        records: resource.records,
        bytes: resource.bytes,
        meanMs: resource.timing.count > 0 ? Math.round(resource.timing.mean) : null
      })),
      totalRecords,
      totalBytes: rows.reduce((sum, [, resource]) => sum + resource.bytes, 0),
      throughput: elapsedSeconds > 0 ? Math.round(totalRecords / elapsedSeconds) : null,
      meanResponseMs: overall.timing.count > 0 ? Math.round(overall.timing.mean) : null,
      anomalyCount: anomaliesByResource.reduce((sum, row) => sum + row.count, 0),
      anomaliesByResource
    };
  };

  return { observe, snapshot };
};

export interface ProgressHookOptions extends ProgressOptions {
  readonly intervalMs?: number;
}

/**
 * A run event handler that passes a progress snapshot to `emit` on the first page, then at most once per interval,
 * and at the end of every walk.
 */
export const progressHook = (
  emit: (progress: ReplicationProgress) => void,
  options: ProgressHookOptions = {}
): ((event: RunEvent) => void) => {
  const now = options.now ?? Date.now;
  const interval = options.intervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const tracker = createProgressTracker(options);
  // Local to the hook: when it last emitted.
  const last = { at: Number.NEGATIVE_INFINITY };
  return event => {
    tracker.observe(event);
    const due = event.type === 'walk-end' || (event.type === 'page' && now() - last.at >= interval);
    if (!due) return;
    last.at = now();
    emit(tracker.snapshot());
  };
};

/** An event as one line of JSON. Maps are written as objects. */
export const jsonLine = (event: RunEvent | AuditEvent | Readonly<Record<string, unknown>>): string =>
  JSON.stringify(event, (_key, value: unknown) => (value instanceof Map ? Object.fromEntries(value) : value));
