/**
 * The run files written before DD 2.2, as far as the converter reads them. Every property is optional: older
 * producers left some out, and the converter says what it did not find instead of assuming it.
 */

export interface LegacyAnnotation {
  readonly term: string;
  readonly value: string;
}

export interface LegacyMetadataReportField {
  readonly resourceName: string;
  readonly fieldName: string;
  readonly type?: string;
  readonly typeName?: string;
  readonly nullable?: boolean;
  readonly maxLength?: number;
  readonly precision?: number;
  readonly scale?: number;
  readonly isCollection?: boolean;
  /** The field's EnumType declares IsFlags="true": several members combine into one value. */
  readonly isFlags?: boolean;
  readonly isExpansion?: boolean;
  readonly isPrimaryKey?: boolean;
  readonly isEnumeration?: boolean;
  readonly annotations?: ReadonlyArray<LegacyAnnotation>;
}

export interface LegacyMetadataReportLookup {
  readonly lookupName: string;
  readonly lookupValue: string;
  readonly type?: string;
  readonly annotations?: ReadonlyArray<LegacyAnnotation>;
}

export interface LegacyMetadataReport {
  readonly description?: string;
  readonly version?: string;
  readonly generatedOn?: string;
  readonly resources?: ReadonlyArray<{ readonly resourceName: string }>;
  readonly fields?: ReadonlyArray<LegacyMetadataReportField>;
  readonly lookups?: ReadonlyArray<LegacyMetadataReportLookup>;
}

export interface LegacyResourceStats {
  readonly resourceName: string;
  readonly dateField?: string;
  readonly dateHigh?: string;
  readonly dateLow?: string;
  readonly numUniqueRecordsFetched?: number;
  readonly recordCount?: number;
  readonly postalCodes?: ReadonlyArray<string>;
  readonly averageResponseBytes?: number;
  readonly medianResponseBytes?: number;
  readonly averageResponseTimeMs?: number;
  readonly medianResponseTimeMs?: number;
  readonly stdDevResponseTimeMs?: number;
  readonly numRecordsFetched?: number;
  readonly numExpandedRecordsFetched?: number;
  readonly numSamples?: number;
  readonly pageSize?: number;
  readonly expansions?: ReadonlyArray<LegacyResourceStats>;
}

export interface LegacyFieldCount {
  readonly resourceName: string;
  readonly fieldName: string;
  readonly frequency?: number;
  readonly parentResourceName?: string;
}

export interface LegacyValueCount extends LegacyFieldCount {
  readonly lookupValue: unknown;
}

export interface LegacyAvailabilityReport {
  readonly description?: string;
  readonly version?: string;
  readonly generatedOn?: string;
  readonly resources?: ReadonlyArray<LegacyResourceStats>;
  readonly fields?: ReadonlyArray<LegacyFieldCount>;
  readonly lookupValues?: ReadonlyArray<LegacyValueCount>;
}

export interface LegacyReport {
  readonly description?: string;
  readonly version?: string;
  readonly softwareVersion?: string;
  readonly generatedOn?: string;
  readonly outcome?: string;
  readonly duration?: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const ARRAY_SECTIONS = ['resources', 'fields', 'lookups', 'lookupValues', 'expansions'] as const;

/**
 * Parse a legacy run file. The one place the converter trusts a file's shape: it checks that the text is a JSON object
 * and that every section it reads is an array when present, and reads every property as optional after that.
 */
export const parseLegacy = <T>(text: string, name: string): T => {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${name} is not a JSON object`);
  const wrong = ARRAY_SECTIONS.filter(section => parsed[section] !== undefined && !Array.isArray(parsed[section]));
  if (wrong.length > 0) throw new Error(`${name}: ${wrong.join(', ')} not an array`);
  return parsed as T;
};
