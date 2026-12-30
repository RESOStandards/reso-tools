/**
 * A file system in memory that can crash.
 *
 * Each file has what a reader sees and what would survive a crash. An append or a truncate changes what a reader
 * sees; a sync makes it durable. A rename is durable once its directory is synced. A crash keeps the durable state,
 * or everything, or a torn half of what was not synced. Any write point can be made to fail, an append can fail
 * after writing half its data.
 */

import type { JournalFs } from '../../src/state/journal-store.js';

export type CrashMode = 'lose-unsynced' | 'keep-unsynced' | 'tear-unsynced';
export const CRASH_MODES: ReadonlyArray<CrashMode> = ['lose-unsynced', 'keep-unsynced', 'tear-unsynced'];

export interface SimFs extends JournalFs {
  /** Fail the write point with this number (counted from 1), tearing an append in half when `tear` is set. */
  readonly failAt: (point: number | undefined, tear?: boolean) => void;
  readonly writePoints: () => number;
  readonly crash: (mode: CrashMode) => void;
  readonly visible: (path: string) => string | undefined;
  /** Overwrites a file outright, durably: for damaging a file on purpose. */
  readonly put: (path: string, text: string) => void;
}

export const SIMULATED_CRASH = 'SimulatedCrash';

interface FileState {
  visible: string;
  durable: string | undefined;
}

export const createSimFs = (): SimFs => {
  const files = new Map<string, FileState>();
  const unsyncedRenames: Array<{
    readonly from: string;
    readonly to: string;
    readonly movedFile: FileState;
    readonly replaced: FileState | undefined;
  }> = [];
  const faults = { point: undefined as number | undefined, tear: false, count: 0 };

  const writePoint = (beforeFailing?: () => void): void => {
    faults.count += 1;
    if (faults.point !== undefined && faults.count === faults.point) {
      beforeFailing?.();
      throw Object.assign(new Error(`simulated crash at write point ${faults.count}`), { name: SIMULATED_CRASH });
    }
  };

  const file = (path: string): FileState => {
    const existing = files.get(path);
    if (existing) return existing;
    const created: FileState = { visible: '', durable: undefined };
    files.set(path, created);
    return created;
  };

  const linesOf = (text: string): ReadonlyArray<string> => {
    if (text.length === 0) return [];
    const parts = text.split('\n');
    return text.endsWith('\n') ? parts.slice(0, -1) : parts;
  };

  return {
    read: async path => files.get(path)?.visible,
    readLines: async path => {
      const found = files.get(path);
      if (!found) return undefined;
      const lines = linesOf(found.visible);
      return {
        [Symbol.asyncIterator]: async function* () {
          yield* lines;
        }
      };
    },
    append: async (path, data) => {
      const target = file(path);
      writePoint(() => {
        if (faults.tear) target.visible += data.slice(0, Math.floor(data.length / 2));
      });
      target.visible += data;
    },
    sync: async path => {
      writePoint();
      const target = file(path);
      target.durable = target.visible;
    },
    writeDurably: async (path, chunks) => {
      writePoint();
      const text = [...chunks].join('');
      files.set(path, { visible: text, durable: text });
    },
    rename: async (from, to) => {
      writePoint();
      const moved = files.get(from);
      if (!moved) throw Object.assign(new Error(`no file ${from}`), { code: 'ENOENT' });
      unsyncedRenames.push({ from, to, movedFile: moved, replaced: files.get(to) });
      files.delete(from);
      files.set(to, moved);
    },
    truncate: async (path, length) => {
      writePoint();
      const target = file(path);
      target.visible = target.visible.slice(0, length);
    },
    syncDirectory: async () => {
      writePoint();
      unsyncedRenames.splice(0);
    },
    makeDirectory: async () => undefined,
    createExclusive: async (path, data) => {
      if (files.has(path)) throw Object.assign(new Error(`${path} exists`), { code: 'EEXIST' });
      files.set(path, { visible: data, durable: data });
    },
    remove: async path => {
      files.delete(path);
    },
    failAt: (point, tear = false) => {
      faults.point = point;
      faults.tear = tear;
      faults.count = 0;
    },
    writePoints: () => faults.count,
    crash: mode => {
      if (mode === 'lose-unsynced') {
        for (const rename of [...unsyncedRenames].reverse()) {
          files.delete(rename.to);
          files.set(rename.from, rename.movedFile);
          if (rename.replaced) files.set(rename.to, rename.replaced);
        }
      }
      unsyncedRenames.splice(0);
      for (const [path, state] of [...files.entries()]) {
        const durable = state.durable ?? '';
        const kept =
          mode === 'lose-unsynced'
            ? durable
            : mode === 'keep-unsynced' || !state.visible.startsWith(durable)
              ? state.visible
              : durable + state.visible.slice(durable.length, durable.length + Math.floor((state.visible.length - durable.length) / 2));
        if (state.durable === undefined && kept.length === 0 && mode === 'lose-unsynced') files.delete(path);
        else files.set(path, { visible: kept, durable: kept });
      }
      faults.point = undefined;
      faults.count = 0;
    },
    visible: path => files.get(path)?.visible,
    put: (path, text) => {
      files.set(path, { visible: text, durable: text });
    }
  };
};
