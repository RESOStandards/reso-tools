import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JOURNAL_FILE, LOCK_FILE, SNAPSHOT_FILE, openJournalStore } from '../src/state/journal-store.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import { STORE_OP_ERROR } from '../src/state/state-core.js';
import type { NewEvent, StateStore, StoreOp } from '../src/state/types.js';
import { OBSERVED_AT, idOf, property } from './support/records.js';
import { createSimFs } from './support/sim-fs.js';

const upsert = (key: string | number, hash: string): NewEvent => ({
  model: 'Property',
  recordKey: String(key),
  id: idOf('Property', key),
  kind: 'upsert',
  hash,
  origin: 'replication',
  observedAt: OBSERVED_AT,
  fetched: true
});

const pulse = (key: string | number, sourceSequence: number): NewEvent => ({
  model: 'Property',
  recordKey: String(key),
  id: idOf('Property', key),
  kind: 'pulse',
  origin: 'entityEvent',
  observedAt: OBSERVED_AT,
  sourceSequence,
  fetched: false
});

const hold = (key: string | number, fields = {}): ReadonlyArray<StoreOp> => {
  const record = property(key, fields);
  return [
    { op: 'putRecord', record },
    { op: 'appendEvent', event: upsert(key, record.hash) }
  ];
};

describe('memory store: batches', () => {
  it('assigns increasing sequences and never reuses one after compaction', async () => {
    const store = createMemoryStore();
    await store.commit([...hold('A'), ...hold('B'), ...hold('A', { ListPrice: 1 })]);
    expect(store.eventsAfter(0).map(event => event.sequence)).toEqual([1, 2, 3]);
    await store.commit([{ op: 'compactAll' }]);
    expect(store.eventsAfter(0).map(event => event.sequence)).toEqual([2, 3]);
    await store.commit(hold('C'));
    expect(store.lastSequence()).toBe(4);
  });

  it('applies a batch whole or not at all', async () => {
    const store = createMemoryStore();
    await store.commit(hold('A'));
    const before = store.stats();
    const bad: ReadonlyArray<StoreOp> = [...hold('B'), { op: 'setCursor', consumer: 'reader', sequence: 99 }];
    await expect(store.commit(bad)).rejects.toMatchObject({ name: STORE_OP_ERROR });
    expect(store.stats()).toEqual(before);
    expect(store.getRecord(idOf('Property', 'B'))).toBeUndefined();
  });

  it('refuses events whose kind and fetched state disagree', async () => {
    const store = createMemoryStore();
    await expect(store.commit([{ op: 'appendEvent', event: { ...pulse('A', 1), fetched: true } }])).rejects.toThrow(/unfetched/);
    await expect(store.commit([{ op: 'appendEvent', event: { ...upsert('A', 'x'.repeat(64)) } }])).rejects.toThrow(/hash/);
    expect(store.lastSequence()).toBe(0);
  });
});

describe('memory store: readers', () => {
  it('never lets a reader past an unfetched pulse', async () => {
    const store = createMemoryStore();
    await store.commit([...hold('A'), { op: 'appendEvent', event: pulse('B', 10) }, ...hold('C')]);
    expect(store.readableThrough()).toBe(1);
    expect(store.eventsAfter(0).map(event => event.sequence)).toEqual([1]);
    await expect(store.commit([{ op: 'setCursor', consumer: 'reader', sequence: 3 }])).rejects.toThrow(/cannot pass 1/);
    const b = property('B');
    await store.commit([
      { op: 'putRecord', record: b },
      { op: 'markFetched', id: b.id, upTo: 2, outcome: { kind: 'upsert', hash: b.hash } }
    ]);
    expect(store.readableThrough()).toBe(3);
    expect(store.eventsAfter(0, 2).map(event => event.sequence)).toEqual([1, 2]);
  });

  it('keeps a cursor from moving back', async () => {
    const store = createMemoryStore();
    await store.commit([...hold('A'), ...hold('B'), { op: 'setCursor', consumer: 'reader', sequence: 2 }]);
    await expect(store.commit([{ op: 'setCursor', consumer: 'reader', sequence: 1 }])).rejects.toThrow(/cannot move back/);
    expect(store.cursor('reader')).toBe(2);
    expect(store.cursor('someone else')).toBe(0);
  });
});

describe('memory store: compaction', () => {
  it('keeps the latest fetched event beside a pending pulse, and drops earlier pulses', async () => {
    const store = createMemoryStore();
    const id = idOf('Property', 'A');
    await store.commit([...hold('A'), { op: 'appendEvent', event: pulse('A', 1) }, { op: 'appendEvent', event: pulse('A', 2) }]);
    await store.commit([{ op: 'compactKey', id }]);
    expect(store.eventsFor(id).map(event => [event.sequence, event.kind])).toEqual([
      [1, 'upsert'],
      [3, 'pulse']
    ]);
    await store.commit([{ op: 'discardPulses', id, upTo: 3 }]);
    expect(store.eventsFor(id).map(event => event.sequence)).toEqual([1]);
  });

  it('marks only the pulses up to the sequence the fetch started from', async () => {
    const store = createMemoryStore();
    const id = idOf('Property', 'A');
    await store.commit([{ op: 'appendEvent', event: pulse('A', 1) }]);
    const upTo = store.lastSequence();
    await store.commit([{ op: 'appendEvent', event: pulse('A', 2) }]);
    const a = property('A');
    await store.commit([
      { op: 'putRecord', record: a },
      { op: 'markFetched', id, upTo, outcome: { kind: 'upsert', hash: a.hash } }
    ]);
    expect(store.eventsFor(id).map(event => [event.kind, event.fetched])).toEqual([
      ['upsert', true],
      ['pulse', false]
    ]);
  });

  it('keeps a delete until every consumer has read past it, and drops it at once with no consumers', async () => {
    const store = createMemoryStore();
    const id = idOf('Property', 'A');
    await store.commit([...hold('A'), { op: 'setCursor', consumer: 'reader', sequence: 1 }]);
    await store.commit([
      { op: 'removeRecord', id },
      { op: 'appendEvent', event: { ...upsert('A', ''), kind: 'delete', hash: undefined } },
      { op: 'compactKey', id },
      { op: 'dropSeenTombstones' }
    ]);
    expect(store.eventsFor(id).map(event => event.kind)).toEqual(['delete']);
    await store.commit([{ op: 'setCursor', consumer: 'reader', sequence: 2 }, { op: 'dropSeenTombstones' }]);
    expect(store.eventsFor(id)).toEqual([]);

    const alone = createMemoryStore();
    await alone.commit([
      ...hold('A'),
      { op: 'removeRecord', id },
      { op: 'appendEvent', event: { ...upsert('A', ''), kind: 'delete', hash: undefined } },
      { op: 'dropSeenTombstones' }
    ]);
    expect(alone.eventsFor(id)).toEqual([]);
  });
});

describe('memory store: key index', () => {
  it('counts and lists records by a half-open range on the first key value', async () => {
    const store = createMemoryStore();
    await store.commit([20, 3, 100, 7, 55].flatMap(key => hold(key)));
    expect(store.countKeys('Property')).toBe(5);
    expect(store.countKeys('Property', { from: 7, to: 55 })).toBe(2);
    expect(store.countKeys('Property', { from: 55 })).toBe(2);
    expect(store.recordsIn('Property', { to: 20 }).map(record => record.keyValues[0])).toEqual([3, 7]);
    await store.commit([{ op: 'removeRecord', id: idOf('Property', 7) }]);
    expect(store.countKeys('Property', { from: 7, to: 55 })).toBe(1);
  });

  it('orders string keys by code unit, so a numeric-looking string never sorts as a number', async () => {
    const store = createMemoryStore();
    await store.commit(['10', '9', 'a', 'B'].flatMap(key => hold(key)));
    expect(store.recordsIn('Property').map(record => record.keyValues[0])).toEqual(['10', '9', 'B', 'a']);
  });
});

describe('journal store on disk', () => {
  const directories: string[] = [];
  const directory = async (): Promise<string> => {
    const made = await mkdtemp(join(tmpdir(), 'reso-replication-'));
    directories.push(made);
    return made;
  };
  afterEach(async () => {
    await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
  });

  const sameState = (a: StateStore, b: StateStore): void => {
    expect(b.stats()).toEqual(a.stats());
    expect(b.eventsAfter(0)).toEqual(a.eventsAfter(0));
    expect(b.recordsIn('Property')).toEqual(a.recordsIn('Property'));
  };

  it('reopens to the same state from the journal, and from a snapshot', async () => {
    const path = await directory();
    const first = await openJournalStore({ directory: path });
    await first.commit([...hold('A'), ...hold('B'), { op: 'setCheckpoint', walk: 'Property', position: { after: 'B' } }]);
    await first.commit([{ op: 'appendEvent', event: pulse('C', 7) }]);
    await first.close();
    const second = await openJournalStore({ directory: path });
    expect(second.openReport).toMatchObject({ snapshotBatch: 0, replayedBatches: 2, droppedTailBytes: 0 });
    sameState(first, second);
    expect(second.checkpoint('Property')).toEqual({ after: 'B' });
    await second.snapshot();
    await second.commit(hold('D'));
    await second.close();
    expect(await readFile(join(path, SNAPSHOT_FILE), 'utf8')).toContain('"format":"reso-replication-snapshot"');
    const third = await openJournalStore({ directory: path });
    expect(third.openReport).toMatchObject({ snapshotBatch: 2, replayedBatches: 1 });
    sameState(second, third);
    await third.close();
  });

  it('drops a torn last line and keeps everything before it', async () => {
    const path = await directory();
    const store = await openJournalStore({ directory: path });
    await store.commit(hold('A'));
    await store.close();
    const journal = join(path, JOURNAL_FILE);
    await writeFile(journal, `${await readFile(journal, 'utf8')}{"b":2,"ops":[{"op":"putRec`);
    const reopened = await openJournalStore({ directory: path });
    expect(reopened.openReport.droppedTailBytes).toBeGreaterThan(0);
    expect(reopened.stats().records).toBe(1);
    await reopened.commit(hold('B'));
    await reopened.close();
    const again = await openJournalStore({ directory: path });
    expect(again.stats().records).toBe(2);
    await again.close();
  });

  it('refuses to open a journal damaged before its end', async () => {
    const path = await directory();
    const store = await openJournalStore({ directory: path });
    await store.commit(hold('A'));
    await store.commit(hold('B'));
    await store.close();
    const journal = join(path, JOURNAL_FILE);
    const text = await readFile(journal, 'utf8');
    await writeFile(journal, text.replace('"A"', '"Z"'));
    await expect(openJournalStore({ directory: path })).rejects.toThrow(/damaged at line 1/);
  });

  it('refuses a directory another live process holds, and takes over from a dead one', async () => {
    const path = await directory();
    await writeFile(join(path, LOCK_FILE), '4242');
    await expect(openJournalStore({ directory: path, isProcessAlive: () => true })).rejects.toThrow(/in use by process 4242/);
    const store = await openJournalStore({ directory: path, isProcessAlive: () => false });
    expect(store.openReport.staleLockTaken).toBe(true);
    await store.close();
  });

  it('writes a snapshot on its own when the journal grows past the limit', async () => {
    const path = await directory();
    const store = await openJournalStore({ directory: path, snapshotAfterBytes: 2000 });
    for (const key of ['A', 'B', 'C', 'D', 'E', 'F']) await store.commit(hold(key, { PublicRemarks: 'x'.repeat(200) }));
    await store.close();
    const reopened = await openJournalStore({ directory: path });
    expect(reopened.openReport.snapshotBatch).toBeGreaterThan(0);
    expect(reopened.stats().records).toBe(6);
    await reopened.close();
  });

  it('stays usable after a batch that is not valid, and stops after a failed write', async () => {
    const fs = createSimFs();
    const store = await openJournalStore({ directory: '/state', fs });
    await expect(store.commit([{ op: 'setCursor', consumer: 'reader', sequence: 5 }])).rejects.toThrow(/cannot pass/);
    await store.commit(hold('A'));
    fs.failAt(1);
    await expect(store.commit(hold('B'))).rejects.toThrow(/simulated crash/);
    await expect(store.commit(hold('C'))).rejects.toThrow(/must be reopened/);
    expect(store.getRecord(idOf('Property', 'B'))).toBeUndefined();
  });
});
