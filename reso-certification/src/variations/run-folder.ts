/**
 * The run's own folder, packed to go with the submission that pushes its variations report.
 *
 * Josh, 2026-11-06: every run, passed or failed, from any surface, keeps "whatever is in the current directory".
 * 2026-11-17: everything we push backs up its results, compressed, to the organization's results directory. Cloud runs
 * always have; a review pushed from the CLI or the desktop carried only its report, so the metadata report it was
 * computed from could not be recovered afterwards.
 *
 * WHAT GOES. Every file a run writes, from the folder the run wrote it to, byte for byte. For a Data Dictionary run that
 * is the whole `current` folder. An RCF run writes into the folder it was started from, which usually holds the
 * provider's own data and may hold a config, so "everything in the folder" would keep data that is otherwise deleted,
 * and could take a credential with it. Anything the run did not write is left out, and named in the manifest.
 *
 * NO CREDENTIAL GOES, AND NOTHING IS ALTERED. A run is given its credentials in a config, `.env` or a token it holds in
 * memory, and writes none of them; but it does write addresses and messages, and an address can carry a credential: a
 * provider whose server takes its token in the query string has it in every request's address, and some servers hand
 * back next links carrying it. So:
 *   - The request log (`data-availability-responses.json`) is always left out. It records the server's address and
 *     every request's, as sent and as the server returned them, which is where a credential in an address lands.
 *   - Every other file is read before it is packed, and one that holds anything shaped like a credential (a credential
 *     query parameter, a user name and password in an address, an Authorization header, a bearer token, a JSON Web
 *     Token, or a credential-named JSON value) is left out whole and named, with the kind of credential and never its
 *     value. It is not masked: a masked copy is a file no run wrote, and the stored folder exists to be checked against
 *     what the run wrote. Every file that goes is byte for byte the run's, with its SHA-256 in the manifest.
 *   - Each file is read again as it is packed and checked again, so a file that changed in between fails the pack.
 *
 * NOT A RUN'S FOLDER, NOTHING GOES. A report copied somewhere else (Downloads, the desktop) would otherwise make that
 * folder the run's. The folder must hold the run's metadata report; without it the push is refused before any file is
 * read.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { SOFTWARE_VERSION } from '../sdk/reports.js';

const requireCjs = createRequire(import.meta.url);

// yazl ships no type declarations; a minimal surface for what we use.
interface ZipWriter {
  readonly outputStream: NodeJS.ReadableStream & { destroy(error?: Error): void };
  addReadStreamLazy(
    path: string,
    options: { readonly compressionLevel: number },
    getReadStream: (cb: (err: Error | null, stream?: NodeJS.ReadableStream) => void) => void
  ): void;
  addBuffer(buffer: Buffer, path: string, options: { readonly compressionLevel: number }): void;
  end(): void;
}
const yazl = requireCjs('yazl') as { readonly ZipFile: new () => ZipWriter };

/** The file that marks a folder as a run's: both a DD run and an RCF run write it. */
export const RUN_FOLDER_MARKER = 'metadata-report.json';

/** The request log. A run writes it, and it is never packed: see the file header. */
export const REQUEST_LOG_FILE = 'data-availability-responses.json';

/**
 * Every file a run writes to its folder. Only these are packed, the request log excepted. A DD run writes most of
 * them; an RCF run writes the metadata, availability and variations reports and the two summaries.
 */
export const RUN_FOLDER_FILES: ReadonlyArray<string> = [
  'report.json',
  'report-detailed.json',
  'metadata.xml',
  'metadata.json',
  RUN_FOLDER_MARKER,
  'metadata-report.raw.json',
  'metadata-report.processed.json',
  'metadata-validation-report.json',
  'lookup-resource-lookup-metadata.json',
  'data-availability-report.json',
  REQUEST_LOG_FILE,
  'data-availability-schema-validation-errors.json',
  'data-availability-schema-validation-warnings.json',
  'schema-validation-report.json',
  'variations-report.json',
  'data-dictionary-variations.json',
  'reso-variations.json'
];

/** The manifest written into the zip beside the files. No run writes a file of this name. */
export const RUN_FOLDER_MANIFEST = 'run-folder-manifest.json';

/**
 * The most a packed folder may be: 1 GiB, the service's limit. A folder is a run's JSON reports and its metadata; the
 * largest metadata report seen is about 75 MB, held up to three times, and JSON zips several times smaller, so no real
 * run comes near it. Over it, nothing is uploaded and the push is refused with the size.
 */
export const RUN_FOLDER_MAX_BYTES = 1024 ** 3;

/** zlib's default: these are text files, and they compress well. */
const COMPRESSION_LEVEL = 6;

/** Why an entry in the folder was left out. Named, so a caller and a test read the same words. */
export const LEFT_OUT_NOT_WRITTEN_BY_A_RUN = 'not written by a run';
export const LEFT_OUT_REQUEST_LOG = "the request log: it records every request's address, which can carry a credential";
export const leftOutHolds = (kind: string): string => `holds what looks like ${kind}`;

// ── Credentials ──────────────────────────────────────────────────────
//
// Detection only: a file that matches is left out whole. Every pattern matches a bounded prefix, so a match that falls
// across two reads is still found in the overlap kept between them (CARRY_CHARACTERS).

/** Query parameters that carry a credential. The name must follow the delimiter directly, so OData's `$skiptoken`, a
 *  paging cursor, is never taken for `token`. `;` covers XML's `&amp;`; `&` a JSON-escaped ampersand. */
const CREDENTIAL_PARAMS =
  'access_token|accesstoken|token|auth|auth_token|authtoken|api_key|apikey|api-key|x-api-key|key|client_secret|clientsecret|' +
  'client_assertion|password|passwd|pwd|secret|refresh_token|id_token|code_verifier|signature|sig|x-amz-signature|' +
  'x-amz-credential|x-amz-security-token|sessiontoken|session_token';

/** JSON keys whose string value is a credential. The whole key must be the name: `MemberPassword`, a Data Dictionary
 *  field name, never matches. An empty value is not a credential. */
const CREDENTIAL_KEYS =
  'access_?token|auth_?token|bearer_?token|id_?token|refresh_?token|session_?token|token|client_?secret|client_?assertion|' +
  'password|passwd|pwd|api_?key|x-api-key|secret|private_?key|authorization|cookie|set-cookie';

/** Each kind of credential a run's file could hold, and how it shows. */
export const CREDENTIAL_SHAPES: ReadonlyArray<{ readonly kind: string; readonly pattern: RegExp }> = [
  {
    kind: 'a credential in a query string',
    pattern: new RegExp(`(?:[?&;]|\\\\u0026)(?:${CREDENTIAL_PARAMS})=[^&\\s"'<>\\\\#]`, 'i')
  },
  {
    kind: 'a user name and password in an address',
    pattern: /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/?#@"'<>:]{1,256}:[^\s/?#@"'<>]{1,256}@/i
  },
  {
    kind: 'an Authorization header',
    pattern:
      /\bauthorization["']?\s{0,16}[:=]\s{0,16}["']?\s{0,16}(?:basic|bearer|digest|negotiate|token|apikey)\s{1,16}[A-Za-z0-9\-._~+/=]{4}/i
  },
  // At least 16 token characters, so a lookup value such as "Load Bearer Walls" is never taken for one.
  { kind: 'a bearer token', pattern: /\bBearer\s{1,16}[A-Za-z0-9\-._~+/]{16}/i },
  { kind: 'a JSON Web Token', pattern: /\beyJ[A-Za-z0-9_-]{8,256}\.eyJ[A-Za-z0-9_-]{8}/ },
  {
    kind: 'a credential-named value',
    pattern: new RegExp(`"(?:${CREDENTIAL_KEYS})"\\s{0,16}:\\s{0,16}"(?:[^"\\\\]|\\\\.)`, 'i')
  }
];

/** Text kept from one read to the next, longer than any pattern's longest match. */
const CARRY_CHARACTERS = 2048;

/** The kind of credential `text` holds, or `undefined` when it holds none. Pure, so a test can state every case. */
export const credentialIn = (text: string): string | undefined => CREDENTIAL_SHAPES.find(shape => shape.pattern.test(text))?.kind;

/** One file as stored: its bytes and digest, exactly as the run wrote it. */
export interface RunFolderFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** An entry in the folder that was not packed, and why. */
export interface LeftOut {
  readonly name: string;
  readonly reason: string;
}

export interface PackedRunFolder {
  /** The zip, ready to upload. */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly files: ReadonlyArray<RunFolderFile>;
  readonly leftOut: ReadonlyArray<LeftOut>;
}

export type PackRunFolderResult = { readonly packed: PackedRunFolder } | { readonly refused: string };

/**
 * A pass-through that hashes and counts the bytes and looks for a credential, across read boundaries. The bytes go on
 * unchanged.
 */
const inspectingStream = (): {
  readonly stream: Transform;
  readonly stats: () => Omit<RunFolderFile, 'path'> & { readonly credential: string | undefined };
} => {
  const decoder = new StringDecoder('utf8');
  const hash = createHash('sha256');
  // Scoped to this stream, which is one file's: the carried text, the running size and the first credential seen.
  const state: { carry: string; bytes: number; credential: string | undefined } = { carry: '', bytes: 0, credential: undefined };
  const look = (text: string): void => {
    if (state.credential !== undefined) return;
    const window = state.carry + text;
    state.credential = credentialIn(window);
    state.carry = window.slice(-CARRY_CHARACTERS);
  };
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      state.bytes += chunk.length;
      hash.update(chunk);
      look(decoder.write(chunk));
      done(null, chunk);
    },
    flush(done) {
      look(decoder.end());
      done();
    }
  });
  const digest: { value?: string } = {};
  return {
    stream,
    stats: () => {
      digest.value ??= hash.digest('hex');
      return { bytes: state.bytes, sha256: digest.value, credential: state.credential };
    }
  };
};

/** The kind of credential the file at `path` holds, or `undefined`. Reads it once, a chunk at a time. */
const scanFile = async (path: string): Promise<string | undefined> => {
  const inspecting = inspectingStream();
  // The bytes are only looked at as they pass, so they go nowhere afterwards.
  const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(createReadStream(path), inspecting.stream, discard);
  return inspecting.stats().credential;
};

const sha256OfFile = async (path: string): Promise<string> => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
};

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** Which of the folder's entries are packed, and which are left out without being read. */
const partition = (
  entries: ReadonlyArray<{ readonly name: string; readonly isFile: boolean }>
): { readonly candidates: ReadonlyArray<string>; readonly leftOut: ReadonlyArray<LeftOut> } => {
  const candidates = entries
    .filter(entry => entry.isFile && RUN_FOLDER_FILES.includes(entry.name) && entry.name !== REQUEST_LOG_FILE)
    .map(entry => entry.name)
    .sort();
  const leftOut = entries
    .filter(entry => !candidates.includes(entry.name))
    .map(entry => ({
      name: entry.name,
      reason: entry.isFile && entry.name === REQUEST_LOG_FILE ? LEFT_OUT_REQUEST_LOG : LEFT_OUT_NOT_WRITTEN_BY_A_RUN
    }));
  return { candidates, leftOut };
};

const byName = (a: LeftOut, b: LeftOut): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Pack the run folder at `folder` into the zip at `zipPath`. Refused, with nothing read, when the folder is not a run's.
 * Over `maxBytes` the zip is removed and the result says why.
 */
export const packRunFolder = async (
  folder: string,
  zipPath: string,
  options: {
    readonly maxBytes?: number;
    readonly packedAt?: string;
    /** Runs once every file has been checked and before any is packed. Here so a test can change a file in between. */
    readonly betweenReads?: () => Promise<void>;
  } = {}
): Promise<PackRunFolderResult> => {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  });
  if (entries === undefined) return { refused: `the run folder ${folder} does not exist.` };

  // `isFile` is the entry's own type: a link is never a file here, so a link named like a report is left out unread.
  const listed = entries.map(entry => ({ name: entry.name, isFile: entry.isFile() }));
  if (!listed.some(entry => entry.isFile && entry.name === RUN_FOLDER_MARKER)) {
    return {
      refused: `${folder} is not a run's folder: it has no ${RUN_FOLDER_MARKER}. Every submission carries the folder its run wrote, so submit the report from that folder, or name the folder with --run-folder.`
    };
  }

  const { candidates, leftOut: unread } = partition(listed);

  // Read each candidate once, whole, before anything is packed: a file holding a credential is left out, not altered.
  const scanned = await Promise.all(candidates.map(async name => ({ name, credential: await scanFile(join(folder, name)) })));
  const included = scanned.filter(file => file.credential === undefined).map(file => file.name);
  const leftOut = [
    ...unread,
    ...scanned.flatMap(file => (file.credential === undefined ? [] : [{ name: file.name, reason: leftOutHolds(file.credential) }]))
  ].sort(byName);
  await options.betweenReads?.();

  const zip = new yazl.ZipFile();
  const written = pipeline(zip.outputStream, createWriteStream(zipPath));
  // Handled here so a read that fails below never leaves this to reject unobserved; it is still awaited on success.
  written.catch(() => undefined);
  const stored = await included
    .reduce<Promise<ReadonlyArray<RunFolderFile>>>(async (previous, name) => {
      const done = await previous;
      const inspecting = inspectingStream();
      // One file at a time: the next is opened only once this one has been read into the zip.
      await new Promise<void>((resolve, reject) => {
        zip.addReadStreamLazy(name, { compressionLevel: COMPRESSION_LEVEL }, cb => {
          const source = createReadStream(join(folder, name));
          source.once('error', error => inspecting.stream.destroy(error));
          inspecting.stream.once('end', () => resolve());
          inspecting.stream.once('error', reject);
          cb(null, source.pipe(inspecting.stream));
        });
      });
      const { credential, ...file } = inspecting.stats();
      if (credential !== undefined) {
        // It was clean when it was read a moment ago. A file that changes while it is packed is not packed at all.
        throw new Error(`${name} changed while it was packed and now ${leftOutHolds(credential)}. Nothing was sent.`);
      }
      return [...done, { path: name, ...file }];
    }, Promise.resolve([]))
    .catch(async (error: unknown) => {
      // Close the half-written zip before it is removed, so no handle is left open on it.
      zip.outputStream.destroy();
      await written.catch(() => undefined);
      await rm(zipPath, { force: true });
      throw error;
    });

  const manifest = {
    packedAt: options.packedAt ?? new Date().toISOString(),
    packedBy: `reso-certification ${SOFTWARE_VERSION}`,
    folder: basename(folder),
    files: stored,
    leftOut
  };
  zip.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), RUN_FOLDER_MANIFEST, {
    compressionLevel: COMPRESSION_LEVEL
  });
  zip.end();
  await written;

  const { size } = await stat(zipPath);
  const maxBytes = options.maxBytes ?? RUN_FOLDER_MAX_BYTES;
  if (size > maxBytes) {
    await rm(zipPath, { force: true });
    return { refused: `the run folder packs to ${gib(size)}, over the ${gib(maxBytes)} one upload takes.` };
  }
  return { packed: { path: zipPath, bytes: size, sha256: await sha256OfFile(zipPath), files: stored, leftOut } };
};
