/**
 * `cloud files`: what a cloud run stored for one recipient, passed or not, and saving it.
 *
 * A failed run publishes no report, but it keeps what it produced: the reports, the server's metadata as XML, the
 * RESO metadata report and any schema validation summary. This lists them and saves the ones asked for. The service
 * decides who may read them (the run's provider, its recipient and RESO staff), so nothing here checks it again.
 *
 * The listing and the saving are pure over an injected `RunFilesIo`, so they are tested without a network or a disk.
 */

import { join } from 'node:path';
import type { CloudRunFile, CloudRunFileLink, CloudRunFiles } from '../cloud/runs.js';
import { cell, renderTable } from './table.js';

/** What `cloud files` reads and writes through. */
export interface RunFilesIo {
  readonly list: () => Promise<CloudRunFiles>;
  readonly link: (fileName: string) => Promise<CloudRunFileLink>;
  /** Fetch the link and write its body to `path`, refusing when a file is already there. */
  readonly save: (link: CloudRunFileLink, path: string) => Promise<void>;
  readonly say: (line: string) => void;
}

export interface RunFilesRequest {
  readonly certificationRequestId: string;
  readonly recipientConfigId: string;
  /** Files to save, by name. */
  readonly get: ReadonlyArray<string>;
  /** Save every file the run stored. */
  readonly all: boolean;
  /** Where to save. Default: `./<request>/<recipient>`. */
  readonly outDir?: string;
}

const UNITS: ReadonlyArray<string> = ['B', 'KiB', 'MiB', 'GiB'];

/** A size as a person reads it: bytes below 1 KiB, else one decimal in the largest unit under 1,024. */
export const formatBytes = (bytes: number): string => {
  const exponent = bytes < 1024 ? 0 : Math.min(UNITS.length - 1, Math.floor(Math.log2(bytes) / 10));
  return exponent === 0 ? `${bytes} B` : `${(bytes / 1024 ** exponent).toFixed(1)} ${UNITS[exponent]}`;
};

const toSecond = (value: string | undefined): string | undefined => value?.slice(0, 19);

const FILES_HEADERS: ReadonlyArray<string> = ['file', 'size', 'stored', 'what it is'];

/** One line per file, in the order the service listed them. */
export const formatRunFilesTable = (listing: CloudRunFiles): string => {
  const heading = `${listing.certificationRequestId} for ${listing.recipientConfigId}${listing.status === undefined ? '' : ` (${listing.status})`}`;
  if (listing.files.length === 0) return `${heading}\nThis run stored no files.`;
  const rows = listing.files.map((file: CloudRunFile) => [
    cell(file.fileName),
    cell(formatBytes(file.bytes)),
    cell(toSecond(file.lastModified)),
    cell(file.label)
  ]);
  return `${heading}\n${renderTable(FILES_HEADERS, rows)}`;
};

/** The default place to save a run's files: one folder per request, one per recipient within it. */
export const defaultOutDir = (request: Pick<RunFilesRequest, 'certificationRequestId' | 'recipientConfigId'>): string =>
  join(request.certificationRequestId, request.recipientConfigId);

/** The files to save, and any name asked for that the run did not store. */
export const chooseFiles = (
  listing: CloudRunFiles,
  request: Pick<RunFilesRequest, 'get' | 'all'>
): { readonly chosen: ReadonlyArray<CloudRunFile>; readonly unknown: ReadonlyArray<string> } => {
  if (request.all) return { chosen: listing.files, unknown: [] };
  const byName = new Map(listing.files.map(file => [file.fileName, file]));
  const wanted = [...new Set(request.get)];
  return {
    chosen: wanted.flatMap(name => byName.get(name) ?? []),
    unknown: wanted.filter(name => !byName.has(name))
  };
};

/**
 * List the run's files, and save the ones asked for. Returns the exit code: 0 when everything asked for was listed or
 * saved, 1 when a name was not stored or a file could not be saved. Each file is saved on its own, in order, so one
 * failure does not stop the rest and the output reads top to bottom.
 */
export const runCloudFiles = async (request: RunFilesRequest, io: RunFilesIo): Promise<number> => {
  const listing = await io.list();
  io.say(formatRunFilesTable(listing));
  if (!request.all && request.get.length === 0) return 0;

  const { chosen, unknown } = chooseFiles(listing, request);
  if (unknown.length > 0) io.say(unknown.map(name => `Not stored by this run: ${name}`).join('\n'));
  const outDir = request.outDir ?? defaultOutDir(request);
  const saved = await chosen.reduce<Promise<ReadonlyArray<boolean>>>(async (previous, file) => {
    const done = await previous;
    const path = join(outDir, file.fileName);
    try {
      await io.save(await io.link(file.fileName), path);
      io.say(`Saved ${path}`);
      return [...done, true];
    } catch (error) {
      io.say(`Could not save ${file.fileName}: ${error instanceof Error ? error.message : String(error)}`);
      return [...done, false];
    }
  }, Promise.resolve([]));
  return unknown.length === 0 && saved.every(Boolean) ? 0 : 1;
};
