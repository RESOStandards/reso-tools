/**
 * A durable state store: a snapshot plus a journal of the batches committed since it, in one directory.
 *
 * A commit is durable when it resolves. The batch is checked by a dry run, written to the journal as one framed line
 * and synced, and only then applied in memory, so no reader sees a state the journal does not hold. A crash at any
 * point leaves either the whole batch in the journal or none of it: on open, a torn last line is dropped, and a
 * damaged line anywhere else stops the open rather than guess.
 *
 * Layout:
 * - `snapshot.ndjson`: a header naming the last batch it holds, one line per entry, and a trailer with the line count
 *   and a hash, so a snapshot cut short is never taken for a whole one.
 * - `journal.ndjson`: one line per batch after the snapshot: `{"b":n,"ops":[...]}` and a tab and the SHA-256 of that
 *   JSON.
 * - `LOCK`: the process id of the one process using the directory.
 *
 * On macOS a sync reaches the drive but not past the drive's own cache; that needs F_FULLFSYNC, which Node does not
 * expose.
 */

import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type SnapshotEntry, createStateCore } from './state-core.js';
import type { StateStore, StoreOp } from './types.js';

/** The file operations the journal uses, so a test can fail any one of them. */
export interface JournalFs {
  /** The file's bytes as text, or undefined when there is no file. */
  readonly read: (path: string) => Promise<string | undefined>;
  readonly append: (path: string, data: string) => Promise<void>;
  /** Makes everything appended to the file durable. */
  readonly sync: (path: string) => Promise<void>;
  /** Writes a whole file from its chunks and makes it durable. */
  readonly writeDurably: (path: string, chunks: Iterable<string>) => Promise<void>;
  /** The file's lines, without their line ends, or undefined when there is no file. */
  readonly readLines: (path: string) => Promise<AsyncIterable<string> | undefined>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly truncate: (path: string, length: number) => Promise<void>;
  /** Makes a directory's entries (a rename) durable. */
  readonly syncDirectory: (path: string) => Promise<void>;
  readonly makeDirectory: (path: string) => Promise<void>;
  /** Creates a file only when there is none; throws an error with code EEXIST otherwise. */
  readonly createExclusive: (path: string, data: string) => Promise<void>;
  readonly remove: (path: string) => Promise<void>;
}

const codeOf = (error: unknown): string | undefined =>
  error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;

/** The journal's file operations on the real file system. */
export const nodeJournalFs: JournalFs = {
  read: async path => {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return undefined;
      throw error;
    }
  },
  append: async (path, data) => {
    const handle = await open(path, 'a');
    try {
      await handle.write(data);
    } finally {
      await handle.close();
    }
  },
  sync: async path => {
    const handle = await open(path, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  writeDurably: async (path, chunks) => {
    const handle = await open(path, 'w');
    try {
      for (const chunk of chunks) await handle.write(chunk);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  readLines: async path => {
    try {
      const handle = await open(path, 'r');
      return handle.readLines();
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return undefined;
      throw error;
    }
  },
  rename: (from, to) => rename(from, to),
  truncate: (path, length) => truncate(path, length),
  syncDirectory: async path => {
    try {
      const handle = await open(path, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      // Windows cannot open or sync a directory; its renames are durable without it.
      if (!['EISDIR', 'EPERM', 'EACCES'].includes(codeOf(error) ?? '')) throw error;
    }
  },
  makeDirectory: async path => {
    await mkdir(path, { recursive: true });
  },
  createExclusive: (path, data) => writeFile(path, data, { flag: 'wx' }),
  remove: async path => {
    try {
      await unlink(path);
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
  }
};

export const SNAPSHOT_FILE = 'snapshot.ndjson';
export const JOURNAL_FILE = 'journal.ndjson';
export const LOCK_FILE = 'LOCK';
const SNAPSHOT_FORMAT = 'reso-replication-snapshot';
const SNAPSHOT_VERSION = 1;

export interface JournalStoreOptions {
  readonly directory: string;
  readonly fs?: JournalFs;
  /** Write a snapshot when the journal passes this many bytes. Default 64 MiB. */
  readonly snapshotAfterBytes?: number;
  /** Whether a process id is running; for a lock left by a process that died. */
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly pid?: number;
}

/** What opening found, for logs. */
export interface JournalOpenReport {
  readonly snapshotBatch: number;
  readonly replayedBatches: number;
  /** Bytes of a torn last line that were dropped. */
  readonly droppedTailBytes: number;
  readonly staleLockTaken: boolean;
}

export interface JournalStore extends StateStore {
  readonly openReport: JournalOpenReport;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const defaultIsProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === 'EPERM';
  }
};

const frame = (batch: number, ops: ReadonlyArray<StoreOp>): string => {
  const body = JSON.stringify({ b: batch, ops });
  return `${body}\t${sha256(body)}\n`;
};

interface ParsedLine {
  readonly batch: number;
  readonly ops: ReadonlyArray<StoreOp>;
}

const parseFrame = (line: string): ParsedLine | undefined => {
  const tab = line.lastIndexOf('\t');
  if (tab < 0) return undefined;
  const body = line.slice(0, tab);
  if (sha256(body) !== line.slice(tab + 1)) return undefined;
  const parsed: unknown = JSON.parse(body);
  if (parsed === null || typeof parsed !== 'object' || !('b' in parsed) || !('ops' in parsed)) return undefined;
  const { b, ops } = parsed;
  if (typeof b !== 'number' || !Array.isArray(ops)) return undefined;
  return { batch: b, ops };
};

/** The journal's whole lines, and how many bytes of a torn last line follow them. */
const splitJournal = (text: string): { readonly lines: ReadonlyArray<string>; readonly goodBytes: number; readonly tornBytes: number } => {
  const end = text.lastIndexOf('\n') + 1;
  const whole = text.slice(0, end);
  const lines = whole.length === 0 ? [] : whole.slice(0, -1).split('\n');
  return {
    lines,
    goodBytes: Buffer.byteLength(whole, 'utf8'),
    tornBytes: Buffer.byteLength(text, 'utf8') - Buffer.byteLength(whole, 'utf8')
  };
};

const CHUNK_CHARACTERS = 4 * 1024 * 1024;

/** The snapshot's lines in chunks of about 4 MiB, with the trailer last. */
const snapshotChunks = (batch: number, entries: ReadonlyArray<SnapshotEntry>): ReadonlyArray<string> => {
  const hash = createHash('sha256');
  const chunks: string[] = [];
  const pending: string[] = [];
  const size = { characters: 0 };
  const add = (line: string): void => {
    pending.push(line);
    size.characters += line.length;
    if (size.characters >= CHUNK_CHARACTERS) {
      chunks.push(pending.splice(0).join(''));
      size.characters = 0;
    }
  };
  const header = `${JSON.stringify({ format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, batch })}\n`;
  hash.update(header);
  add(header);
  for (const entry of entries) {
    const line = `${JSON.stringify(entry)}\n`;
    hash.update(line);
    add(line);
  }
  add(`${JSON.stringify({ end: true, lines: entries.length, sha256: hash.digest('hex') })}\n`);
  if (pending.length > 0) chunks.push(pending.join(''));
  return chunks;
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reads a snapshot into the core, checking it against its trailer; returns the last batch it holds. */
const loadSnapshot = async (lines: AsyncIterable<string>, load: (entry: SnapshotEntry) => void): Promise<number> => {
  const hash = createHash('sha256');
  const seen = { count: 0, batch: 0, previous: undefined as string | undefined };
  for await (const line of lines) {
    if (seen.previous !== undefined) {
      hash.update(`${seen.previous}\n`);
      if (seen.count === 0) {
        const header: unknown = JSON.parse(seen.previous);
        if (!isObject(header) || header.format !== SNAPSHOT_FORMAT) throw new Error('The snapshot is not a replication snapshot.');
        if (header.version !== SNAPSHOT_VERSION) throw new Error('The snapshot has a version this engine does not read.');
        seen.batch = typeof header.batch === 'number' ? header.batch : 0;
      } else {
        load(JSON.parse(seen.previous) as SnapshotEntry);
      }
      seen.count += 1;
    }
    seen.previous = line;
  }
  const trailer: unknown = seen.previous === undefined ? undefined : JSON.parse(seen.previous);
  if (!isObject(trailer) || trailer.end !== true || trailer.lines !== seen.count - 1 || trailer.sha256 !== hash.digest('hex')) {
    throw new Error('The snapshot does not match its trailer: it is incomplete or damaged.');
  }
  return seen.batch;
};

/** Takes the directory's lock, or explains who holds it. */
const takeLock = async (fs: JournalFs, path: string, pid: number, isProcessAlive: (pid: number) => boolean): Promise<boolean> => {
  try {
    await fs.createExclusive(path, String(pid));
    return false;
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
  }
  const holder = Number.parseInt((await fs.read(path)) ?? '', 10);
  if (Number.isSafeInteger(holder) && holder !== pid && isProcessAlive(holder)) {
    throw new Error(`The state directory is in use by process ${holder}. If no replication is running, remove ${path}.`);
  }
  await fs.remove(path);
  await fs.createExclusive(path, String(pid));
  return true;
};

/** Opens (or creates) a durable store in a directory. */
export const openJournalStore = async (options: JournalStoreOptions): Promise<JournalStore> => {
  const fs = options.fs ?? nodeJournalFs;
  const { directory } = options;
  const snapshotPath = join(directory, SNAPSHOT_FILE);
  const journalPath = join(directory, JOURNAL_FILE);
  const lockPath = join(directory, LOCK_FILE);
  const snapshotAfterBytes = options.snapshotAfterBytes ?? 64 * 1024 * 1024;

  await fs.makeDirectory(directory);
  const staleLockTaken = await takeLock(fs, lockPath, options.pid ?? process.pid, options.isProcessAlive ?? defaultIsProcessAlive);

  const core = createStateCore();
  const snapshotLines = await fs.readLines(snapshotPath);
  const snapshot = { batch: snapshotLines === undefined ? 0 : await loadSnapshot(snapshotLines, core.load) };

  const journalText = (await fs.read(journalPath)) ?? '';
  const { lines, goodBytes, tornBytes } = splitJournal(journalText);
  const parsed = lines.map((line, index) => ({ line: index + 1, frame: parseFrame(line) }));
  const damaged = parsed.filter(entry => entry.frame === undefined);
  const lastIsDamaged = damaged.length === 1 && damaged[0].line === lines.length;
  if (damaged.length > 0 && !lastIsDamaged) {
    throw new Error(`The journal is damaged at line ${damaged[0].line}, before its end. Nothing was replayed.`);
  }
  const frames = parsed.flatMap(entry => (entry.frame ? [entry.frame] : []));
  const dropBytes = tornBytes + (lastIsDamaged ? Buffer.byteLength(`${lines[lines.length - 1]}\n`, 'utf8') : 0);
  const keptBytes = goodBytes - (lastIsDamaged ? Buffer.byteLength(`${lines[lines.length - 1]}\n`, 'utf8') : 0);

  const replay = frames.filter(entry => entry.batch > snapshot.batch);
  for (const [index, entry] of replay.entries()) {
    const expected = (index === 0 ? snapshot.batch : replay[index - 1].batch) + 1;
    if (entry.batch !== expected)
      throw new Error(`The journal skips from batch ${expected - 1} to ${entry.batch}. Nothing more was replayed.`);
    core.apply(entry.ops);
  }
  core.tidy();
  if (dropBytes > 0) {
    await fs.truncate(journalPath, keptBytes);
    await fs.sync(journalPath);
  }

  const lastFrameBatch = frames.length > 0 ? frames[frames.length - 1].batch : 0;
  const state: { batch: number; journalBytes: number; failed: Error | undefined; closed: boolean; tail: Promise<unknown> } = {
    batch: Math.max(snapshot.batch, lastFrameBatch),
    journalBytes: keptBytes,
    failed: undefined,
    closed: false,
    tail: Promise.resolve()
  };

  const usable = (): void => {
    if (state.closed) throw new Error('The state store is closed.');
    if (state.failed) throw new Error(`The state store stopped after a failed write and must be reopened: ${state.failed.message}`);
  };

  const stop = (error: unknown): Error => {
    state.failed = error instanceof Error ? error : new Error(String(error));
    return state.failed;
  };

  const writeSnapshot = async (): Promise<void> => {
    const temporary = `${snapshotPath}.tmp`;
    await fs.writeDurably(temporary, snapshotChunks(state.batch, core.entries()));
    await fs.rename(temporary, snapshotPath);
    await fs.syncDirectory(directory);
    await fs.truncate(journalPath, 0);
    await fs.sync(journalPath);
    state.journalBytes = 0;
  };

  /** Runs one piece of work at a time, in the order asked. */
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = state.tail.then(work);
    state.tail = run.catch(() => undefined);
    return run;
  };

  const commit = (ops: ReadonlyArray<StoreOp>): Promise<void> =>
    enqueue(async () => {
      usable();
      // The dry run: a batch that is not valid is the caller's error and throws here, with the store still usable.
      core.apply(ops)();
      const line = frame(state.batch + 1, ops);
      try {
        await fs.append(journalPath, line);
        await fs.sync(journalPath);
      } catch (error) {
        // The line may be on disk in part or in whole; reopening finds out. Nothing more is written until then.
        throw stop(error);
      }
      state.batch += 1;
      state.journalBytes += Buffer.byteLength(line, 'utf8');
      core.apply(ops);
      core.tidy();
      if (state.journalBytes > snapshotAfterBytes) {
        // The batch is durable whatever happens here; a snapshot that fails stops the store but not this commit.
        await writeSnapshot().catch(stop);
      }
    });

  const snapshotNow = (): Promise<void> =>
    enqueue(async () => {
      usable();
      await writeSnapshot().catch(error => {
        throw stop(error);
      });
    });

  const close = (): Promise<void> =>
    enqueue(async () => {
      if (state.closed) return;
      state.closed = true;
      await fs.remove(lockPath);
    });

  return {
    ...core.reads,
    commit,
    snapshot: snapshotNow,
    close,
    openReport: { snapshotBatch: snapshot.batch, replayedBatches: replay.length, droppedTailBytes: dropBytes, staleLockTaken }
  };
};
