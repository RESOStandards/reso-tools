/**
 * Keys are coordinates taken from the server's metadata. Hashing them, where a server needs a fixed-length key, is
 * the server's job.
 */

export const modelKey = (modelName: string): string => modelName;

export const fieldKey = (modelName: string, fieldName: string): string => `${modelName}.${fieldName}`;

export const lookupKey = (lookupName: string, lookupValue: string): string => `${lookupName}:${lookupValue}`;

/** The RCF context for each metadata file. The Model, Field and Lookup resources are Data Dictionary 2.2 elements. */
export const RCF_CONTEXTS = {
  models: 'urn:reso:metadata:2.2:resource:model',
  fields: 'urn:reso:metadata:2.2:resource:field',
  lookups: 'urn:reso:metadata:2.2:resource:lookup'
} as const;

/** File names of a run in the new format. */
export const RUN_FILES = {
  manifest: 'Run.json',
  metadataXml: 'metadata.xml',
  models: 'Models.json',
  fields: 'Fields.json',
  lookups: 'Lookups.json',
  availability: 'Availability.json',
  postalCodes: 'PostalCodes.json',
  requestSummary: 'RequestSummary.json',
  requests: 'Requests.json',
  report: 'report.json',
  reportDetailed: 'report-detailed.json',
  variations: 'variations-report.json',
  metadataValidation: 'metadata-validation-report.json',
  schemaWarnings: 'schema-validation-warnings.json',
  schemaErrors: 'schema-validation-errors.json'
} as const;
