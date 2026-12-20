/**
 * One run directory before DD 2.2 → the same run in the new format.
 *
 * Pure over file contents: the caller reads the files and writes the result, so the same function serves the bulk
 * import and the API's ingest.
 */

import { createHash } from 'node:crypto';
import { RUN_FILES } from '../format/keys.js';
import {
  type ConversionCheck,
  ENDORSEMENTS,
  type EndorsementName,
  FILE_ACCESS,
  type FileAccess,
  type RunFile,
  type RunManifest
} from '../format/types.js';
import { VERSION } from '../version.js';
import { convertAvailability } from './availability.js';
import { type LegacyAvailabilityReport, type LegacyMetadataReport, type LegacyReport, parseLegacy } from './legacy-types.js';
import { convertMetadata } from './metadata.js';

/** Where a run sits in the results bucket: `{env}/{endorsement}-{version}/{providerUoi}-{providerUsi}/{recipientUoi}/{runId}`. */
export interface RunLocation {
  readonly environment: string;
  readonly endorsementPath: string;
  readonly providerFolder: string;
  readonly recipientUoi: string;
  readonly runId: string;
}

const ENDORSEMENT_PATHS: ReadonlyArray<{ readonly prefix: string; readonly name: EndorsementName }> = [
  { prefix: 'data-dictionary-', name: ENDORSEMENTS.dataDictionary },
  { prefix: 'data_dictionary-', name: ENDORSEMENTS.dataDictionary },
  { prefix: 'web-api-core-', name: ENDORSEMENTS.webApiCore },
  { prefix: 'web_api_core-', name: ENDORSEMENTS.webApiCore }
];

export const parseRunLocation = (relativePath: string): RunLocation => {
  const parts = relativePath.split('/').filter(Boolean);
  if (parts.length !== 5) throw new Error(`Not a run directory (expected 5 path segments): ${relativePath}`);
  const [environment, endorsementPath, providerFolder, recipientUoi, runId] = parts;
  return { environment, endorsementPath, providerFolder, recipientUoi, runId };
};

const endorsementOf = (endorsementPath: string): { readonly name: EndorsementName; readonly version: string } => {
  const match = ENDORSEMENT_PATHS.find(e => endorsementPath.startsWith(e.prefix));
  if (!match) throw new Error(`Unknown endorsement folder: ${endorsementPath}`);
  return { name: match.name, version: endorsementPath.slice(match.prefix.length) };
};

/** The legacy files a run may have, by the name the converter reads them under. */
export const LEGACY_FILES = {
  metadataXml: 'metadata.xml',
  metadataReport: 'metadata-report.json',
  availability: 'data-availability-report.json',
  report: 'report.json',
  reportDetailed: 'report-detailed.json',
  metadataValidation: 'metadata-validation-report.json',
  schemaWarnings: 'data-availability-schema-validation-warnings.json',
  schemaErrors: 'data-availability-schema-validation-errors.json'
} as const;

/** Files copied as they are, with the name they get and who may read them. */
const COPIED: ReadonlyArray<{ readonly from: string; readonly to: string; readonly access: FileAccess }> = [
  { from: LEGACY_FILES.metadataXml, to: RUN_FILES.metadataXml, access: FILE_ACCESS.parties },
  { from: LEGACY_FILES.report, to: RUN_FILES.report, access: FILE_ACCESS.public },
  { from: LEGACY_FILES.reportDetailed, to: RUN_FILES.reportDetailed, access: FILE_ACCESS.parties },
  { from: LEGACY_FILES.metadataValidation, to: RUN_FILES.metadataValidation, access: FILE_ACCESS.parties },
  { from: LEGACY_FILES.schemaWarnings, to: RUN_FILES.schemaWarnings, access: FILE_ACCESS.parties },
  { from: LEGACY_FILES.schemaErrors, to: RUN_FILES.schemaErrors, access: FILE_ACCESS.parties }
];

export interface ConvertedRun {
  readonly manifest: RunManifest;
  /** File name → content, the manifest included. */
  readonly files: ReadonlyMap<string, string>;
}

/** Data files are compact; the manifest is indented so a person can read it. */
const json = (value: unknown): string => `${JSON.stringify(value)}\n`;
const prettyJson = (value: unknown): string => `${JSON.stringify(value, null, 1)}\n`;

const describe = (name: string, content: string, access: FileAccess): RunFile => ({
  Name: name,
  Bytes: Buffer.byteLength(content),
  Sha256: createHash('sha256').update(content).digest('hex'),
  Access: access
});

/**
 * Convert one run.
 *
 * @param relativePath the run's path in the results bucket
 * @param read the run's legacy files by name; a file the run does not have is absent
 */
export const convertRun = (relativePath: string, read: ReadonlyMap<string, string>): ConvertedRun => {
  const location = parseRunLocation(relativePath);
  const endorsement = endorsementOf(location.endorsementPath);
  const [providerUoi, providerUsi] = location.providerFolder.split('-');

  const report = read.has(LEGACY_FILES.report)
    ? parseLegacy<LegacyReport>(read.get(LEGACY_FILES.report) ?? '', LEGACY_FILES.report)
    : undefined;
  const failed = report?.outcome !== undefined && report.outcome !== 'passed';
  // A failed run's material is private, whatever the file.
  const accessFor = (access: FileAccess): FileAccess => (failed ? FILE_ACCESS.parties : access);

  const metadataReport = read.has(LEGACY_FILES.metadataReport)
    ? parseLegacy<LegacyMetadataReport>(read.get(LEGACY_FILES.metadataReport) ?? '', LEGACY_FILES.metadataReport)
    : undefined;
  const hasMetadata = read.has(LEGACY_FILES.metadataXml) || metadataReport !== undefined;
  const metadata = hasMetadata ? convertMetadata(read.get(LEGACY_FILES.metadataXml), metadataReport) : undefined;

  const legacyAvailability = read.has(LEGACY_FILES.availability)
    ? parseLegacy<LegacyAvailabilityReport>(read.get(LEGACY_FILES.availability) ?? '', LEGACY_FILES.availability)
    : undefined;
  const availability =
    legacyAvailability && metadata
      ? convertAvailability(legacyAvailability, metadata.files.models.value, metadata.files.fields.value)
      : undefined;

  const written: ReadonlyArray<{ readonly name: string; readonly content: string; readonly access: FileAccess }> = [
    ...(metadata
      ? [
          { name: RUN_FILES.models, content: json(metadata.files.models), access: accessFor(FILE_ACCESS.public) },
          { name: RUN_FILES.fields, content: json(metadata.files.fields), access: accessFor(FILE_ACCESS.public) },
          { name: RUN_FILES.lookups, content: json(metadata.files.lookups), access: accessFor(FILE_ACCESS.public) }
        ]
      : []),
    ...(availability
      ? [
          { name: RUN_FILES.availability, content: json(availability.availability), access: accessFor(FILE_ACCESS.public) },
          { name: RUN_FILES.postalCodes, content: json(availability.postalCodes), access: FILE_ACCESS.parties },
          { name: RUN_FILES.requestSummary, content: json(availability.requestSummary), access: FILE_ACCESS.parties }
        ]
      : []),
    ...COPIED.filter(c => read.has(c.from)).map(c => ({ name: c.to, content: read.get(c.from) ?? '', access: accessFor(c.access) }))
  ];

  const checks: ReadonlyArray<ConversionCheck> = [...(metadata?.checks ?? []), ...(availability?.checks ?? [])];
  const notes: ReadonlyArray<string> = [
    ...(metadata ? [`Models and Fields from ${metadata.source}.`, ...metadata.notes] : ['The run has no metadata.']),
    ...(availability?.notes ?? []),
    ...(legacyAvailability && !metadata ? ['Availability not converted: the run has no metadata to key it by.'] : []),
    ...(failed ? ['The run did not pass, so every file is private to the parties.'] : []),
    'Per-request telemetry (data-availability-responses.json) is not carried over yet; RequestSummary.json holds the run’s own per-model timings.'
  ];

  const manifest: RunManifest = {
    RunKey: [location.environment, location.endorsementPath, location.providerFolder, location.recipientUoi, location.runId].join('/'),
    Environment: location.environment,
    Endorsement: endorsement.name,
    Version: endorsement.version,
    ProviderUoi: providerUoi ?? '',
    ProviderUsi: providerUsi ?? '',
    RecipientUoi: location.recipientUoi,
    RunId: location.runId,
    ...(report?.generatedOn !== undefined ? { GeneratedOn: report.generatedOn } : {}),
    ...(report?.outcome !== undefined ? { Outcome: report.outcome } : {}),
    ...(report?.softwareVersion !== undefined ? { SoftwareVersion: report.softwareVersion } : {}),
    ...(report?.duration !== undefined ? { DurationMs: report.duration } : {}),
    Files: written.map(w => describe(w.name, w.content, w.access)),
    Conversion: {
      ConverterVersion: VERSION,
      SourceFiles: [...read.keys()].sort(),
      Checks: checks,
      Notes: notes
    }
  };

  return {
    manifest,
    files: new Map([...written.map(w => [w.name, w.content] as const), [RUN_FILES.manifest, prettyJson(manifest)]])
  };
};
