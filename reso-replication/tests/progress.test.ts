/**
 * The progress hooks: the desktop client's replication progress shape, with slow responses counted by the earlier
 * replicator's rule, snapshots throttled by time without timers, and events as JSON lines.
 */

import { describe, expect, it } from 'vitest';
import type { RunEvent } from '../src/engine/run.js';
import { createProgressTracker, jsonLine, progressHook } from '../src/hooks/progress.js';

const page = (walk: string, ms: number, records = 10, bytes = 1000): RunEvent => ({
  type: 'page',
  walk,
  url: 'http://server.test/Property',
  status: 200,
  ms,
  bytes,
  records,
  expandedRecords: 0,
  added: records,
  changed: 0,
  unchanged: 0,
  errors: 0,
  warnings: 0
});

const clock = (start = 0) => {
  const time = { now: start };
  return {
    now: () => time.now,
    set: (value: number): void => {
      time.now = value;
    }
  };
};

describe('the progress tracker', () => {
  it('adds up records and bytes per resource, in the desktop shape', () => {
    const time = clock();
    const tracker = createProgressTracker({ now: time.now });
    tracker.observe({ type: 'walk-start', walk: 'next-link:Property', model: 'Property' });
    tracker.observe(page('next-link:Property', 100, 10, 1000));
    tracker.observe({ type: 'walk-start', walk: 'next-link:Member', model: 'Member' });
    tracker.observe(page('next-link:Member', 300, 5, 500));
    time.set(2000);

    expect(tracker.snapshot()).toEqual({
      _type: 'replication-progress',
      currentStrategy: 'next-link',
      resources: [
        { name: 'Property', records: 10, bytes: 1000, meanMs: 100 },
        { name: 'Member', records: 5, bytes: 500, meanMs: 300 }
      ],
      totalRecords: 15,
      totalBytes: 1500,
      throughput: 8,
      meanResponseMs: 200,
      anomalyCount: 0,
      anomaliesByResource: []
    });
  });

  it('counts a response more than two standard deviations above its resource mean, once it has three', () => {
    const tracker = createProgressTracker({ now: () => 0 });
    tracker.observe({ type: 'walk-start', walk: 'next-link:Property', model: 'Property' });
    // Five at 100 ms, then 2,000 ms: the mean is 416.67 and the deviation 708.1, so 2,000 is 1,583 above, past 1,416.
    for (const ms of [100, 100, 100, 100, 100, 2000]) tracker.observe(page('next-link:Property', ms));
    // A slow second response is not counted: a resource needs three before any is.
    tracker.observe({ type: 'walk-start', walk: 'next-link:Member', model: 'Member' });
    for (const ms of [100, 5000]) tracker.observe(page('next-link:Member', ms));

    const progress = tracker.snapshot();
    expect(progress.anomalyCount).toBe(1);
    expect(progress.anomaliesByResource).toEqual([{ resourceName: 'Property', meanMs: 417, count: 1, maxMs: 2000, maxDeltaMs: 1583 }]);
    expect(progress.throughput).toBeNull();
  });
});

describe('the progress hook', () => {
  it('emits on the first page, then at most once per interval, and at the end of every walk', () => {
    const time = clock();
    const emitted: number[] = [];
    const hook = progressHook(progress => emitted.push(progress.totalRecords), { now: time.now, intervalMs: 1000 });
    hook({ type: 'walk-start', walk: 'next-link:Property', model: 'Property' });
    for (const at of [0, 400, 900, 1000, 1500]) {
      time.set(at);
      hook(page('next-link:Property', 50));
    }
    hook({
      type: 'walk-end',
      summary: { walk: 'next-link:Property', model: 'Property', pages: 5, records: 50, expandedRecords: 0, end: 'done' }
    });

    expect(emitted).toEqual([10, 40, 50]);
  });
});

describe('JSON lines', () => {
  it('writes an event on one line, with its maps as objects', () => {
    const line = jsonLine({ type: 'counts', serverCounts: new Map([['Property', 50]]) });
    expect(line).toBe('{"type":"counts","serverCounts":{"Property":50}}');
    expect(line.includes('\n')).toBe(false);
  });
});
