import { describe, expect, it } from 'vitest';
import { openJournalStore } from '../src/state/journal-store.js';
import { createMemoryStore } from '../src/state/memory-store.js';
import {
  type FetchRecord,
  type Pulse,
  convergenceProblems,
  observeOps,
  observePage,
  recordPulses,
  settleAll,
  settleRecord
} from '../src/state/protocol.js';
import type { StateStore, StoredRecord } from '../src/state/types.js';
import { OBSERVED_AT, idOf, property } from './support/records.js';
import { CRASH_MODES, type CrashMode, SIMULATED_CRASH, type SimFs, createSimFs } from './support/sim-fs.js';

const MODELS = ['Property'];
const EE_WALK = 'EntityEvent';

const pulseFor = (key: string, sourceSequence: number): Pulse => ({
  model: 'Property',
  recordKey: key,
  id: idOf('Property', key),
  sourceSequence
});

const serverFetch =
  (server: ReadonlyMap<string, StoredRecord>): FetchRecord =>
  async event => {
    const record = server.get(event.id);
    return record ? { found: true, record } : { found: false };
  };

describe('observing records', () => {
  it('writes an event only for a record that is new or changed', async () => {
    const store = createMemoryStore();
    expect(await observePage(store, [property('A'), property('B')])).toEqual({ added: 2, changed: 0, unchanged: 0 });
    expect(await observePage(store, [property('A'), property('B', { ListPrice: 2 })], { walk: 'Property', position: 'B' })).toEqual({
      added: 0,
      changed: 1,
      unchanged: 1
    });
    expect(store.lastSequence()).toBe(3);
    expect(store.checkpoint('Property')).toBe('B');
    expect(convergenceProblems(store, MODELS)).toEqual([
      `2 events for ${idOf('Property', 'B')}`,
      expect.stringMatching(/^event 2 .* has hash/)
    ]);
    await store.commit([{ op: 'compactAll' }]);
    expect(convergenceProblems(store, MODELS)).toEqual([]);
  });

  it('keeps the first parent an expanded record was seen under', async () => {
    const store = createMemoryStore();
    const parent = { model: 'Property', id: idOf('Property', 'P1'), navigation: 'ListAgent' };
    await observePage(store, [{ ...property('M1'), parent }]);
    const later = { ...property('M1', { MemberFirstName: 'Pat' }), parent: { ...parent, id: idOf('Property', 'P2') } };
    const { ops } = observeOps(store, [later]);
    await store.commit(ops);
    expect(store.getRecord(idOf('Property', 'M1'))?.parent).toEqual(parent);
  });
});

describe('settling a record', () => {
  it('turns pulses into an upsert when the record changed', async () => {
    const store = createMemoryStore();
    await recordPulses(store, [pulseFor('A', 1), pulseFor('A', 2)], { walk: EE_WALK, position: 2 }, OBSERVED_AT);
    const server = new Map([[idOf('Property', 'A'), property('A')]]);
    expect(await settleRecord(store, idOf('Property', 'A'), serverFetch(server), OBSERVED_AT)).toBe('changed');
    await store.commit([{ op: 'compactAll' }]);
    expect(convergenceProblems(store, MODELS)).toEqual([]);
    expect(store.eventsFor(idOf('Property', 'A')).map(event => event.kind)).toEqual(['upsert']);
  });

  it('discards pulses that show no change this client can see', async () => {
    const store = createMemoryStore();
    await observePage(store, [property('A')]);
    await recordPulses(store, [pulseFor('A', 1)], { walk: EE_WALK, position: 1 }, OBSERVED_AT);
    const server = new Map([[idOf('Property', 'A'), property('A')]]);
    expect(await settleRecord(store, idOf('Property', 'A'), serverFetch(server), OBSERVED_AT)).toBe('unchanged');
    expect(store.eventsFor(idOf('Property', 'A')).map(event => event.sequence)).toEqual([1]);
  });

  it('keeps the earlier event when compaction runs first and the fetch finds no change', async () => {
    const store = createMemoryStore();
    await observePage(store, [property('A')]);
    await recordPulses(store, [pulseFor('A', 1)], { walk: EE_WALK, position: 1 }, OBSERVED_AT);
    const server = new Map([[idOf('Property', 'A'), property('A')]]);
    await settleAll(store, serverFetch(server), { observedAt: OBSERVED_AT, order: 'compact-first' });
    expect(convergenceProblems(store, MODELS)).toEqual([]);
  });

  it('removes a record the server no longer shows, and writes a delete', async () => {
    const store = createMemoryStore();
    await observePage(store, [property('A')]);
    await recordPulses(store, [pulseFor('A', 1)], { walk: EE_WALK, position: 1 }, OBSERVED_AT);
    expect(await settleRecord(store, idOf('Property', 'A'), serverFetch(new Map()), OBSERVED_AT)).toBe('removed');
    await store.commit([{ op: 'compactAll' }]);
    expect(store.getRecord(idOf('Property', 'A'))).toBeUndefined();
    expect(store.eventsFor(idOf('Property', 'A')).map(event => event.kind)).toEqual(['delete']);
    expect(convergenceProblems(store, MODELS)).toEqual([]);
  });

  it('discards pulses for a record never held and not shown', async () => {
    const store = createMemoryStore();
    await recordPulses(store, [pulseFor('Z', 1)], { walk: EE_WALK, position: 1 }, OBSERVED_AT);
    expect(await settleRecord(store, idOf('Property', 'Z'), serverFetch(new Map()), OBSERVED_AT)).toBe('absent');
    expect(store.stats()).toMatchObject({ events: 0, records: 0 });
  });

  it('appends a fresh upsert when the latest event is an older fetched one', async () => {
    const store = createMemoryStore();
    await recordPulses(store, [pulseFor('A', 1)], { walk: EE_WALK, position: 1 }, OBSERVED_AT);
    // A walk sees the record before the pulse is fetched, and holds an older state of it.
    await observePage(store, [property('A', { ListPrice: 1 })]);
    const server = new Map([[idOf('Property', 'A'), property('A', { ListPrice: 2 })]]);
    await settleAll(store, serverFetch(server), { observedAt: OBSERVED_AT });
    expect(convergenceProblems(store, MODELS)).toEqual([]);
    expect(store.getRecord(idOf('Property', 'A'))?.hash).toBe(property('A', { ListPrice: 2 }).hash);
  });
});

/** Two phases of a source: the EntityEvent log grows and the records change between them. */
const PHASES: ReadonlyArray<{
  readonly log: ReadonlyArray<readonly [number, string]>;
  readonly server: ReadonlyMap<string, StoredRecord>;
}> = [
  {
    log: [
      [1, 'A'],
      [2, 'B'],
      [3, 'C'],
      [4, 'A'],
      [5, 'D']
    ],
    server: new Map(['A', 'B', 'C', 'D'].map(key => [idOf('Property', key), property(key, { ListPrice: 1 })]))
  },
  {
    log: [
      [6, 'B'],
      [7, 'A'],
      [8, 'C'],
      [9, 'E'],
      [10, 'F'],
      [11, 'A']
    ],
    server: new Map([
      [idOf('Property', 'A'), property('A', { ListPrice: 2 })],
      [idOf('Property', 'C'), property('C', { ListPrice: 1 })],
      [idOf('Property', 'D'), property('D', { ListPrice: 1 })],
      [idOf('Property', 'E'), property('E', { ListPrice: 1 })]
    ])
  }
];

type Driver = (store: StateStore, phase: number, order: 'fetch-first' | 'compact-first') => Promise<void>;

const PAGE_SIZE = 2;

/** The protocol as specified: each page of pulses and its position in one batch, then settle. */
const correctDriver: Driver = async (store, phase, order) => {
  const log = PHASES.slice(0, phase + 1).flatMap(entry => entry.log);
  const fetch = serverFetch(PHASES[phase].server);
  await settleAll(store, fetch, { observedAt: OBSERVED_AT, order });
  for (;;) {
    const position = Number(store.checkpoint(EE_WALK) ?? 0);
    const page = log.filter(([sequence]) => sequence > position).slice(0, PAGE_SIZE);
    if (page.length === 0) return;
    await recordPulses(
      store,
      page.map(([sequence, key]) => pulseFor(key, sequence)),
      { walk: EE_WALK, position: page[page.length - 1][0] },
      OBSERVED_AT
    );
    await settleAll(store, fetch, { observedAt: OBSERVED_AT, order });
  }
};

/** A control that must fail: it writes the position before the pulses, in its own batch. */
const positionFirstDriver: Driver = async (store, phase, order) => {
  const log = PHASES.slice(0, phase + 1).flatMap(entry => entry.log);
  const fetch = serverFetch(PHASES[phase].server);
  await settleAll(store, fetch, { observedAt: OBSERVED_AT, order });
  for (;;) {
    const position = Number(store.checkpoint(EE_WALK) ?? 0);
    const page = log.filter(([sequence]) => sequence > position).slice(0, PAGE_SIZE);
    if (page.length === 0) return;
    await store.commit([{ op: 'setCheckpoint', walk: EE_WALK, position: page[page.length - 1][0] }]);
    await store.commit(
      page.map(([sequence, key]) => ({
        op: 'appendEvent' as const,
        event: {
          ...pulseFor(key, sequence),
          kind: 'pulse' as const,
          origin: 'entityEvent' as const,
          observedAt: OBSERVED_AT,
          fetched: false
        }
      }))
    );
    await settleAll(store, fetch, { observedAt: OBSERVED_AT, order });
  }
};

/** The records and each record's event, without sequences, which differ between runs. */
const endState = (store: StateStore): unknown => ({
  records: store.recordsIn('Property').map(record => [record.id, record.hash]),
  events: store
    .eventsAfter(0)
    .map(event => [event.id, event.kind, event.hash ?? null])
    .sort(),
  checkpoint: store.checkpoint(EE_WALK)
});

/**
 * After any crash: every record with an EntityEvent at or before the durable position is accounted for, by a pending
 * pulse or by the record held as the server showed it in the phase of its latest such event. A position ahead of its
 * pulses breaks this.
 */
const unaccounted = (store: StateStore, phase: number): ReadonlyArray<string> => {
  const position = Number(store.checkpoint(EE_WALK) ?? 0);
  const latestBehind = new Map<string, { readonly sequence: number; readonly phase: number }>(
    PHASES.slice(0, phase + 1).flatMap((entry, index) =>
      entry.log.filter(([sequence]) => sequence <= position).map(([sequence, key]) => [key, { sequence, phase: index }] as const)
    )
  );
  return [...latestBehind.entries()].flatMap(([key, latest]) => {
    const id = idOf('Property', key);
    const pending = store.eventsFor(id).some(event => !event.fetched);
    const asShown = store.getRecord(id)?.hash === PHASES[latest.phase].server.get(id)?.hash;
    return pending || asShown ? [] : [`EntityEvent ${latest.sequence} for ${key} is behind the position and not held`];
  });
};

const open = (fs: SimFs): ReturnType<typeof openJournalStore> =>
  openJournalStore({ directory: '/state', fs, pid: 1, isProcessAlive: () => false });

interface CrashCase {
  readonly phase: number;
  readonly point: number;
  readonly mode: CrashMode;
  readonly order: 'fetch-first' | 'compact-first';
}

/** Runs every phase, crashing once at the given point, recovering, and finishing; returns what went wrong. */
const runWithCrash = async (
  driver: Driver,
  crash: CrashCase | undefined
): Promise<{ readonly problems: ReadonlyArray<string>; readonly end: unknown; readonly crashed: boolean }> => {
  const fs = createSimFs();
  const problems: string[] = [];
  const state = { store: await open(fs), crashed: false };
  for (const phase of PHASES.keys()) {
    const order = crash?.order ?? 'fetch-first';
    if (crash?.phase === phase) {
      fs.failAt(crash.point, crash.mode === 'tear-unsynced');
      try {
        await driver(state.store, phase, order);
        fs.failAt(undefined);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== SIMULATED_CRASH) throw error;
        state.crashed = true;
        fs.crash(crash.mode);
        state.store = await open(fs);
        problems.push(...unaccounted(state.store, phase));
        await driver(state.store, phase, order);
      }
    } else {
      await driver(state.store, phase, order);
    }
  }
  problems.push(...convergenceProblems(state.store, MODELS));
  return { problems, end: endState(state.store), crashed: state.crashed };
};

const writePointsPerPhase = async (driver: Driver): Promise<ReadonlyArray<number>> => {
  const fs = createSimFs();
  const store = await open(fs);
  const counts: number[] = [];
  for (const phase of PHASES.keys()) {
    fs.failAt(undefined);
    await driver(store, phase, 'fetch-first');
    counts.push(fs.writePoints());
  }
  return counts;
};

const crashCases = (counts: ReadonlyArray<number>): ReadonlyArray<CrashCase> =>
  counts.flatMap((count, phase) =>
    Array.from({ length: count }, (_, index) => index + 1).flatMap(point =>
      CRASH_MODES.flatMap(mode => (['fetch-first', 'compact-first'] as const).map(order => ({ phase, point, mode, order })))
    )
  );

describe('crash at every write point', () => {
  it('converges to the same end state as a run without a crash', async () => {
    const clean = await runWithCrash(correctDriver, undefined);
    expect(clean.problems).toEqual([]);
    const cases = crashCases(await writePointsPerPhase(correctDriver));
    expect(cases.length).toBeGreaterThan(100);
    const failures: string[] = [];
    for (const crash of cases) {
      const run = await runWithCrash(correctDriver, crash);
      const label = `phase ${crash.phase} point ${crash.point} ${crash.mode} ${crash.order}`;
      if (!run.crashed) failures.push(`${label}: did not crash`);
      failures.push(...run.problems.map(problem => `${label}: ${problem}`));
      if (JSON.stringify(run.end) !== JSON.stringify(clean.end)) failures.push(`${label}: end state differs`);
    }
    expect(failures).toEqual([]);
  });

  it('catches a driver that writes the position before the pulses (the control)', async () => {
    const cases = crashCases(await writePointsPerPhase(positionFirstDriver));
    const failing = [];
    for (const crash of cases) {
      const run = await runWithCrash(positionFirstDriver, crash);
      if (run.problems.length > 0) failing.push(crash);
    }
    expect(failing.length).toBeGreaterThan(0);
  });
});
