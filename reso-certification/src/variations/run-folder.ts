/**
 * The run's own folder, packed to go with the submission that pushes its variations report.
 *
 * Josh, 2026-11-06: every run, passed or failed, from any surface, keeps "whatever is in the current directory".
 * 2026-11-17: everything we push backs up its results, compressed, to the organization's results directory. Cloud runs
 * always have; a review pushed from the CLI or the desktop carried only its report, so the metadata report it was
 * computed from could not be recovered afterwards.
 *
 * WHAT GOES. Every file a run writes, from the folder the run wrote it to, and nothing else. For a Data Dictionary run
 * that is the whole `current` folder. An RCF run writes into the folder it was started from, which usually holds the
 * provider's own data and may hold a config, so "everything in the folder" would keep data that is otherwise deleted,
 * and could take a credential with it. Anything the run did not write is left out, and named in the manifest.
 *
 * NOT A RUN'S FOLDER, NOTHING GOES. A report copied somewhere else (Downloads, the desktop) would otherwise make that
 * folder the run's. The folder must hold the run's metadata report; without it the push is refused before any file is
 * read.
 *
 * CREDENTIALS ARE MASKED IN THE COPY. The request trace keeps each request's address, and a provider that authenticates
 * with a token in the query string has it there. Each file is copied with credential query parameters, bearer tokens
 * and credential-named JSON values replaced. The files on disk are never changed, and the manifest counts each
 * replacement, so what was masked is on record.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { SOFTWARE_VERSION } from '../sdk/reports.js';

const requireCjs = createRequire(import.meta.url);

// yazl ships no type declarations; a minimal surface for what we use.
interface ZipWriter {
  readonly outputStream: NodeJS.ReadableStream;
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

/**
 * Every file a run writes to its folder. Only these are packed. A DD run writes most of them; an RCF run writes the
 * metadata, availability and variations reports and the two summaries.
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
  'data-availability-responses.json',
  'data-availability-schema-validation-errors.json',
  'data-availability-schema-validation-warnings.json',
  'schema-validation-report.json',
  'variations-report.json',
  'data-dictionary-variations.json',
  'reso-variations.json'
];

/** The manifest written into the zip beside the files. No run writes a file of this name. */
export const RUN_FOLDER_MANIFEST = 'run-folder-manifest.json';

/** One upload, compressed: S3's single-upload limit, as for an RCF upload. */
export const RUN_FOLDER_MAX_BYTES = 5 * 1024 ** 3;

/** zlib's default: these are text files, and they compress well. */
const COMPRESSION_LEVEL = 6;

/** What a masked value becomes. */
export const MASKED = 'REDACTED';

// Query parameters that carry a credential. The name must follow the delimiter directly, so OData's `$skiptoken`, a
// paging cursor, is never taken for `token`. `;` covers XML's `&amp;`, `&` a JSON-escaped ampersand.
const CREDENTIAL_PARAMS =
  'access_token|accesstoken|token|auth|auth_token|authtoken|api_key|apikey|api-key|client_secret|clientsecret|' +
  'password|passwd|pwd|secret|refresh_token|code_verifier|signature|sig|x-amz-signature|x-amz-credential|' +
  'x-amz-security-token';
const CREDENTIAL_PARAM = new RegExp(`((?:[?&;]|\\\\u0026)(?:${CREDENTIAL_PARAMS})=)([^&\\s"'<>\\\\#]+)`, 'gi');
// A bearer token: at least 16 token characters, so a lookup value such as "Bearer Walls" is never taken for one.
const BEARER = /(\bBearer\s+)([A-Za-z0-9\-._~+/]{16,}=*)/gi;
// A JSON string value under a credential-named key. A key that only contains a word (`MemberPassword`, a Data
// Dictionary field name) never matches: the name must be the whole key.
const CREDENTIAL_KEYS =
  'access_?token|auth_?token|bearer_?token|refresh_?token|token|client_?secret|password|passwd|api_?key|secret|authorization';
const CREDENTIAL_JSON_VALUE = new RegExp(`("(?:${CREDENTIAL_KEYS})"\\s*:\\s*")((?:[^"\\\\]|\\\\.)+)(")`, 'gi');

/** One text, credentials masked, and how many were. Pure, so a test can state every case. */
export const maskCredentials = (text: string): { readonly text: string; readonly masked: number } => {
  let masked = 0;
  const keepPrefix = (_match: string, prefix: string): string => {
    masked += 1;
    return `${prefix}${MASKED}`;
  };
  const keepQuotes = (_match: string, opening: string, _value: string, closing: string): string => {
    masked += 1;
    return `${opening}${MASKED}${closing}`;
  };
  const out = text.replace(CREDENTIAL_PARAM, keepPrefix).replace(BEARER, keepPrefix).replace(CREDENTIAL_JSON_VALUE, keepQuotes);
  return { text: out, masked };
};

/** One file as stored: its bytes and digest after masking, and how many values were masked. */
export interface RunFolderFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly masked: number;
}

export interface PackedRunFolder {
  /** The zip, ready to upload. */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly files: ReadonlyArray<RunFolderFile>;
  /** Entries in the folder that no run writes, left out by name. */
  readonly leftOut: ReadonlyArray<string>;
  /** Values masked across every file. */
  readonly masked: number;
}

export type PackRunFolderResult = { readonly packed: PackedRunFolder } | { readonly refused: string };

/**
 * A stream that masks credentials line by line, and keeps the stored bytes' size and digest. A credential never spans
 * a line, so no file is held whole in memory, whatever its size.
 */
const maskingStream = (): { readonly stream: Transform; readonly stats: () => Omit<RunFolderFile, 'path'> } => {
  const decoder = new StringDecoder('utf8');
  const hash = createHash('sha256');
  let rest = '';
  let bytes = 0;
  let masked = 0;
  const emit = (stream: Transform, text: string): void => {
    const result = maskCredentials(text);
    masked += result.masked;
    const out = Buffer.from(result.text, 'utf8');
    bytes += out.length;
    hash.update(out);
    stream.push(out);
  };
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const text = rest + decoder.write(chunk);
      const end = text.lastIndexOf('\n');
      if (end === -1) {
        rest = text;
      } else {
        rest = text.slice(end + 1);
        emit(this, text.slice(0, end + 1));
      }
      done();
    },
    flush(done) {
      const text = rest + decoder.end();
      if (text) emit(this, text);
      done();
    }
  });
  let digest: string | undefined;
  return {
    stream,
    stats: () => {
      digest ??= hash.digest('hex');
      return { bytes, sha256: digest, masked };
    }
  };
};

const sha256OfFile = async (path: string): Promise<string> => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
};

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * Pack the run folder at `folder` into the zip at `zipPath`. Refused, with nothing read, when the folder is not a run's.
 * Over `maxBytes` the zip is removed and the result says why.
 */
export const packRunFolder = async (
  folder: string,
  zipPath: string,
  options: { readonly maxBytes?: number; readonly packedAt?: string } = {}
): Promise<PackRunFolderResult> => {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  });
  if (entries === undefined) return { refused: `the run folder ${folder} does not exist.` };

  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
  if (!files.includes(RUN_FOLDER_MARKER)) {
    return {
      refused: `${folder} is not a run's folder: it has no ${RUN_FOLDER_MARKER}. Every submission carries the folder its run wrote, so submit the report from that folder, or name the folder with --run-folder.`
    };
  }

  const included = files.filter(name => RUN_FOLDER_FILES.includes(name)).sort();
  const leftOut = entries
    .map(entry => entry.name)
    .filter(name => !included.includes(name))
    .sort();

  const zip = new yazl.ZipFile();
  const written = pipeline(zip.outputStream, createWriteStream(zipPath));
  // Handled here so a read that fails below never leaves this to reject unobserved; it is still awaited on success.
  written.catch(() => undefined);
  const stored: RunFolderFile[] = [];
  try {
    for (const name of included) {
      const masking = maskingStream();
      // One file at a time: the next is opened only once this one has been read into the zip.
      await new Promise<void>((resolve, reject) => {
        zip.addReadStreamLazy(name, { compressionLevel: COMPRESSION_LEVEL }, cb => {
          const source = createReadStream(join(folder, name));
          source.once('error', error => masking.stream.destroy(error));
          masking.stream.once('end', () => resolve());
          masking.stream.once('error', reject);
          cb(null, source.pipe(masking.stream));
        });
      });
      stored.push({ path: name, ...masking.stats() });
    }
  } catch (error) {
    await rm(zipPath, { force: true });
    throw error;
  }

  const masked = stored.reduce((sum, file) => sum + file.masked, 0);
  const manifest = {
    packedAt: options.packedAt ?? new Date().toISOString(),
    packedBy: `reso-certification ${SOFTWARE_VERSION}`,
    folder: basename(folder),
    files: stored,
    leftOut,
    masked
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
  return { packed: { path: zipPath, bytes: size, sha256: await sha256OfFile(zipPath), files: stored, leftOut, masked } };
};
