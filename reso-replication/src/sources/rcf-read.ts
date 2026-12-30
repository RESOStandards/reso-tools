/**
 * Reading RESO Common Format input: payload files in a `.json` file, a directory (recursed, in name order) or a `.zip`,
 * and zips inside a directory.
 *
 * Ported from the certification package's RCF reader, which reads the same input the same way. Each file is parsed as a
 * stream, so neither a file nor a `value` array is ever held whole, and a payload's records arrive one at a time. A
 * file whose context comes before its records is read once; one whose context comes after them is read twice, once for
 * the context and once for the records, so nothing is held to wait for it. The parse is as strict as `JSON.parse`.
 *
 * What changed in the port: the input is listed once into entries, each of which can be opened again by its name. A zip
 * stays open until the input is closed, so a run can read any one payload again, from any record, without reading the
 * entries before it. Names are unique within the input: a path relative to the directory, an entry's name in a zip,
 * and `<zip>!/<entry>` for a zip inside a directory.
 */

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, join, relative } from 'node:path';
import { JSONParser } from '@streamparser/json';

/** The bytes of one file of the input. */
export type OpenBytes = () => Promise<AsyncIterable<Uint8Array>>;

/** A file of the input that may hold a payload. */
export interface RcfEntry {
  /** Unique within the input. */
  readonly source: string;
  readonly open: OpenBytes;
}

/** What a payload's top-level members say it is. */
export interface RcfHeader {
  readonly source: string;
  /** The `@reso.context` value as the file gives it; undefined when the file has none. */
  readonly context: unknown;
  /** The resource the context names, as written, read leniently so that a malformed context still names a model. */
  readonly resource?: string;
  /** The Data Dictionary version an `@reso.context` names. */
  readonly version?: string;
}

/** A payload's records, to be read once, in order, before the next payload is asked for. */
export interface RcfPayload extends RcfHeader {
  readonly records: AsyncIterable<unknown> | Iterable<unknown>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The resource and version an RCF or OData context names, read leniently; undefined when it names none. */
const resolveContext = (context: unknown): { readonly resource: string; readonly version?: string } | undefined => {
  const text = typeof context === 'string' ? context : '';
  const urn = /urn:reso:metadata:([\d.]+):resource:(\w+)/i.exec(text);
  if (urn) return { version: urn[1], resource: urn[2] };
  const odata = /\$metadata#(\w+)/.exec(text);
  return odata ? { resource: odata[1] } : undefined;
};

/**
 * What a payload's members say it is, or undefined when it carries no context of either form and so is no RCF payload.
 * A present `@reso.context` that names nothing is still a payload: its context is wrong, which is a finding, not a
 * reason to drop the file. An `@odata.context` is read only when there is no `@reso.context`.
 */
const headerOf = (root: Readonly<Record<string, unknown>>, source: string): RcfHeader | undefined => {
  const context = root['@reso.context'];
  const resolved = resolveContext(context ?? root['@odata.context']);
  if (resolved === undefined && context === undefined) return undefined;
  return {
    source,
    context,
    ...(resolved === undefined ? {} : { resource: resolved.resource }),
    ...(resolved?.version === undefined ? {} : { version: resolved.version })
  };
};

/** A payload from a file read whole, or undefined when it is none: no context, or no records. */
const toPayload = (parsed: unknown, source: string): RcfPayload | undefined => {
  if (!isPlainObject(parsed)) return undefined;
  const records = Array.isArray(parsed.value) ? parsed.value : [parsed];
  if (records.length === 0) return undefined;
  const header = headerOf(parsed, source);
  return header === undefined ? undefined : { ...header, records };
};

/** What a streamed file is made of: each property of its top-level object, and each element of its `value` array. */
type JsonEvent =
  | { readonly kind: 'member'; readonly key: string; readonly value: unknown }
  | { readonly kind: 'record'; readonly value: unknown };

const BYTE_ORDER_MARK_FIRST_BYTE = 0xef;

/**
 * The most one record, or one other top-level member, may take in a file. Each is held whole while it is read, so this
 * bounds what one item can cost in memory, however the file was made. The number of records is not bounded.
 */
export const MAX_ITEM_BYTES = 64 * 1024 * 1024;

/**
 * Parse a file as a stream, yielding each element of the top-level `value` array as it completes and each other
 * top-level property whole. An element is let go of once it is yielded, so a `value` array of any length is never
 * held. Trailing content, a truncated file and a byte order mark are refused, as `JSON.parse` refuses them.
 */
export async function* jsonEvents(
  bytes: AsyncIterable<Uint8Array>,
  source: string,
  maxItemBytes: number = MAX_ITEM_BYTES
): AsyncGenerator<JsonEvent> {
  const parser = new JSONParser({ paths: ['$.*', '$.value.*'], keepStack: false });
  // Local to this parse: what the parser has completed and the loop below has not yet yielded.
  const ready: JsonEvent[] = [];
  parser.onValue = ({ value, key, parent, stack }) => {
    if (stack.length === 1) {
      // A property of the top-level object. A top-level array's items (numeric keys) are no payload.
      if (typeof key === 'string') ready.push({ kind: 'member', key, value });
      return;
    }
    // An element of `value`, dropped from the parser's copy once taken. A `value` that is an object, not an array, is
    // not records: it arrives whole as the `value` member.
    if (Array.isArray(parent)) {
      ready.push({ kind: 'record', value });
      parent.length = 0;
    }
  };
  const fail = (error: unknown): Error =>
    new Error(`${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  const progress = { started: false, unfinished: 0 };
  for await (const chunk of bytes) {
    if (chunk.length === 0) continue;
    if (!progress.started && chunk[0] === BYTE_ORDER_MARK_FIRST_BYTE) throw fail(new Error('it begins with a byte order mark'));
    progress.started = true;
    try {
      parser.write(chunk);
    } catch (error) {
      throw fail(error);
    }
    // The bytes read since an item last completed: what the item being read has taken so far, to within one chunk.
    progress.unfinished = ready.length > 0 ? 0 : progress.unfinished + chunk.length;
    if (progress.unfinished > maxItemBytes) {
      throw new Error(
        `${source} holds a record or top-level member larger than ${maxItemBytes.toLocaleString('en-US')} bytes. Each is held whole while it is read, so one that large is refused.`
      );
    }
    yield* ready.splice(0);
  }
  try {
    if (!parser.isEnded) parser.end();
  } catch (error) {
    throw fail(error);
  }
  yield* ready.splice(0);
}

/** The top-level keys that decide what a payload is. A file that repeats one is refused rather than read either way. */
const PAYLOAD_KEYS: ReadonlySet<string> = new Set(['value', '@reso.context', '@odata.context']);

/** Records once, in order, and only while their payload is current; reading them again or later is an error. */
const readOnce = (records: AsyncIterator<unknown>, source: string, isCurrent: () => boolean): AsyncIterable<unknown> => {
  const state = { taken: false };
  return {
    [Symbol.asyncIterator]: () => {
      if (state.taken || !isCurrent()) throw new Error(`The records of ${source} can be read once, before the next payload is asked for.`);
      state.taken = true;
      return records;
    }
  };
};

/** Yield a payload whose records are still being read, and stop reading them once the consumer moves on. */
async function* withRecords(header: RcfHeader, records: AsyncGenerator<unknown>): AsyncGenerator<RcfPayload> {
  const state = { current: true };
  try {
    yield { ...header, records: readOnce(records, header.source, () => state.current) };
  } finally {
    state.current = false;
    await records.return(undefined);
  }
}

/** The first record, then the rest as the same read reaches them, checking each later top-level key on the way. */
async function* recordsFrom(
  first: unknown,
  events: AsyncGenerator<JsonEvent>,
  take: (event: JsonEvent & { readonly kind: 'member' }) => void
): AsyncGenerator<unknown> {
  yield first;
  for await (const event of events) {
    if (event.kind === 'record') yield event.value;
    else take(event);
  }
}

/** The records of a file read again from its start. */
async function* recordsAgain(open: OpenBytes, source: string): AsyncGenerator<unknown> {
  for await (const event of jsonEvents(await open(), source)) if (event.kind === 'record') yield event.value;
}

/** The payload in one file, if it is one: at most one. */
export async function* readPayload(entry: RcfEntry): AsyncGenerator<RcfPayload> {
  const { open, source } = entry;
  // Local to this read: the top-level members seen so far.
  const members: Array<readonly [string, unknown]> = [];
  const seen = new Set<string>();
  const take = (event: JsonEvent & { readonly kind: 'member' }): void => {
    if (PAYLOAD_KEYS.has(event.key) && seen.has(event.key)) throw new Error(`${source} gives "${event.key}" more than once.`);
    seen.add(event.key);
    members.push([event.key, event.value]);
  };

  const events = jsonEvents(await open(), source);
  try {
    // Everything up to the first record, or the whole file when it has none.
    const firstRecord = await (async (): Promise<{ readonly value: unknown } | undefined> => {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        if (next.value.kind === 'record') return { value: next.value.value };
        take(next.value);
      }
      return undefined;
    })();

    // No `value` records: a single-record file, an empty `value` or no payload at all.
    if (firstRecord === undefined) {
      const payload = toPayload(Object.fromEntries(members), source);
      if (payload !== undefined) yield payload;
      return;
    }

    if (seen.has('@reso.context')) {
      const header = headerOf(Object.fromEntries(members), source);
      if (header !== undefined) yield* withRecords(header, recordsFrom(firstRecord.value, events, take));
      return;
    }

    // The context, if any, is after the records: read on to it, then read the records again.
    for await (const event of events) if (event.kind === 'member') take(event);
    const header = headerOf(Object.fromEntries(members), source);
    if (header !== undefined) yield* withRecords(header, recordsAgain(open, source));
  } finally {
    await events.return(undefined);
  }
}

// yauzl ships no type declarations: the surface used here.
interface ZipEntry {
  readonly fileName: string;
}
interface ZipFile {
  readEntry(): void;
  openReadStream(entry: ZipEntry, callback: (error: Error | null, stream: AsyncIterable<Uint8Array>) => void): void;
  close(): void;
  on(event: 'entry', callback: (entry: ZipEntry) => void): void;
  on(event: 'end', callback: () => void): void;
  on(event: 'error', callback: (error: Error) => void): void;
}
interface Yauzl {
  open(
    path: string,
    options: { readonly lazyEntries: boolean; readonly autoClose: boolean },
    callback: (error: Error | null, zip: ZipFile) => void
  ): void;
}
const yauzl = createRequire(import.meta.url)('yauzl') as Yauzl;

/** A zip, open until it is closed, so any entry can be read at any time. */
const openZip = (path: string): Promise<ZipFile> =>
  new Promise((resolve, reject) =>
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, zip) => (error ? reject(error) : resolve(zip)))
  );

/** Every entry of a zip, in the order the zip lists them. */
const zipEntries = (zip: ZipFile): Promise<ReadonlyArray<ZipEntry>> =>
  new Promise((resolve, reject) => {
    // Local to this listing.
    const entries: ZipEntry[] = [];
    zip.on('entry', entry => {
      entries.push(entry);
      zip.readEntry();
    });
    zip.on('end', () => resolve(entries));
    zip.on('error', reject);
    zip.readEntry();
  });

const openEntry = (zip: ZipFile, entry: ZipEntry): Promise<AsyncIterable<Uint8Array>> =>
  new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => (error ? reject(error) : resolve(stream))));

/** The entries of a zip that are read: `.json` files, leaving out directories and macOS's `__MACOSX` copies. */
const isReadEntry = (name: string): boolean => !name.includes('__MACOSX') && !name.endsWith('/') && extname(name) === '.json';

/** An RCF input, listed. Close it when done, even after stopping early. */
export interface RcfInput {
  readonly path: string;
  readonly entries: ReadonlyArray<RcfEntry>;
  readonly entry: (source: string) => RcfEntry | undefined;
  readonly close: () => Promise<void>;
}

const fileEntry = (path: string, source: string): RcfEntry => ({ source, open: async () => createReadStream(path) });

/** List an RCF input: a `.json` file, a `.zip` or a directory of either. */
export const openRcfInput = async (path: string): Promise<RcfInput> => {
  // Local to this listing: the zips opened, closed with the input.
  const zips: ZipFile[] = [];
  const zipFile = async (file: string, prefix: string): Promise<ReadonlyArray<RcfEntry>> => {
    const zip = await openZip(file);
    zips.push(zip);
    return (await zipEntries(zip))
      .filter(entry => isReadEntry(entry.fileName))
      .map(entry => ({ source: `${prefix}${entry.fileName}`, open: () => openEntry(zip, entry) }));
  };
  const directory = async (dir: string): Promise<ReadonlyArray<RcfEntry>> => {
    const names = (await readdir(dir)).filter(name => !name.startsWith('.')).sort();
    const nested = await Promise.all(
      names.map(async (name): Promise<ReadonlyArray<RcfEntry>> => {
        const full = join(dir, name);
        if ((await stat(full)).isDirectory()) return directory(full);
        if (extname(name) === '.json') return [fileEntry(full, relative(path, full))];
        if (extname(name) === '.zip') return zipFile(full, `${relative(path, full)}!/`);
        return [];
      })
    );
    return nested.flat();
  };
  try {
    const kind = await stat(path);
    const entries = kind.isDirectory()
      ? await directory(path)
      : extname(path) === '.zip'
        ? await zipFile(path, '')
        : extname(path) === '.json'
          ? [fileEntry(path, basename(path))]
          : undefined;
    if (entries === undefined) throw new Error(`Unsupported RCF input (expected a .json file, a .zip or a directory): ${path}`);
    const bySource = new Map(entries.map(entry => [entry.source, entry]));
    if (bySource.size !== entries.length) throw new Error(`Two files of ${path} have the same name.`);
    return {
      path,
      entries,
      entry: source => bySource.get(source),
      close: async () => {
        for (const zip of zips.splice(0)) zip.close();
      }
    };
  } catch (error) {
    for (const zip of zips.splice(0)) zip.close();
    throw error;
  }
};

/** The header of each payload in the input, in input order, reading no further into a file than its context needs. */
export const scanRcfInput = async (input: RcfInput): Promise<ReadonlyArray<RcfHeader>> => {
  // Local to the scan.
  const headers: RcfHeader[] = [];
  for (const entry of input.entries) {
    for await (const payload of readPayload(entry)) {
      const { records: _records, ...header } = payload;
      headers.push(header);
    }
  }
  return headers;
};
