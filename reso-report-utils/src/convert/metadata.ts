/**
 * A run's metadata before DD 2.2 → the three metadata files.
 *
 * The run kept `metadata.xml` as served and `metadata-report.json`, the final report (merged with the Lookup
 * Resource when the server had one). The XML is the higher-fidelity source: it carries each field's declared type,
 * which the earlier report replaced with the lookup name for string enumerations. So Models and Fields come from the
 * XML, and the report contributes only the Lookup Resource rows, which the XML does not hold.
 *
 * When the XML is missing or does not parse, everything comes from the report, and the run's notes say so.
 */

import { parseCsdlXml } from '@reso-standards/reso-metadata-utils';
import { ANNOTATION_TERMS, annotationsToProperties } from '../format/annotation-properties.js';
import { RCF_CONTEXTS, fieldKey, lookupKey } from '../format/keys.js';
import { type ConversionCheck, type FieldRecord, MODEL_TYPES, type MetadataFiles, type ModelRecord } from '../format/types.js';
import { type LookupResourceRow, metadataFromCsdl, onePerLookupKey } from '../metadata/from-csdl.js';
import type { LegacyAnnotation, LegacyMetadataReport, LegacyMetadataReportLookup } from './legacy-types.js';

export interface MetadataConversion {
  readonly files: MetadataFiles;
  readonly source: 'metadata.xml' | 'metadata-report.json';
  readonly checks: ReadonlyArray<ConversionCheck>;
  readonly notes: ReadonlyArray<string>;
}

const toRecord = (annotations: ReadonlyArray<LegacyAnnotation> | undefined): Readonly<Record<string, string>> =>
  Object.fromEntries((annotations ?? []).map(a => [a.term, a.value]));

const legacyLookupToRow = (lookup: LegacyMetadataReportLookup): LookupResourceRow => ({
  LookupName: lookup.lookupName,
  LookupValue: String(lookup.lookupValue),
  ...annotationsToProperties('lookup', toRecord(lookup.annotations), new Set(['LookupKey', 'LookupName', 'LookupValue']))
});

/** Models and Fields from the legacy report alone, for a run whose XML cannot be read. */
const fromLegacyReport = (report: LegacyMetadataReport): MetadataFiles => {
  const models: ReadonlyArray<ModelRecord> = (report.resources ?? []).map(r => ({
    ModelKey: r.resourceName,
    ModelName: r.resourceName,
    ModelType: MODEL_TYPES.resource,
    TypeName: r.resourceName
  }));
  const fields: ReadonlyArray<FieldRecord> = (report.fields ?? []).map(f => {
    const annotations = toRecord(f.annotations);
    const lookupName = annotations[ANNOTATION_TERMS.lookupName] ?? (f.isEnumeration ? (f.typeName ?? f.type) : undefined);
    return {
      FieldKey: fieldKey(f.resourceName, f.fieldName),
      ModelKey: f.resourceName,
      ResourceName: f.resourceName,
      FieldName: f.fieldName,
      Type: f.type ?? 'Edm.String',
      // A flags enumeration is multi-valued, like a collection (see CollectionYN).
      CollectionYN: (f.isCollection ?? false) || (f.isFlags ?? false),
      ExpandableYN: f.isExpansion ?? false,
      PrimaryKeyYN: f.isPrimaryKey ?? false,
      ...(f.nullable !== undefined ? { NullableYN: f.nullable } : {}),
      ...(f.maxLength !== undefined ? { Length: f.maxLength } : {}),
      ...(f.precision !== undefined ? { Precision: f.precision } : {}),
      ...(f.scale !== undefined ? { Scale: f.scale } : {}),
      ...annotationsToProperties('field', annotations, new Set(['FieldKey', 'ModelKey', 'ResourceName', 'FieldName', 'Type'])),
      ...(lookupName !== undefined ? { LookupName: lookupName } : {})
    };
  });
  const { records: lookups } = onePerLookupKey(
    (report.lookups ?? []).map(l => {
      const row = legacyLookupToRow(l);
      return { ...row, LookupKey: lookupKey(row.LookupName, row.LookupValue) };
    })
  );
  return {
    models: { '@reso.context': RCF_CONTEXTS.models, value: models },
    fields: { '@reso.context': RCF_CONTEXTS.fields, value: fields },
    lookups: { '@reso.context': RCF_CONTEXTS.lookups, value: lookups }
  };
};

/**
 * Convert a run's metadata.
 *
 * @param metadataXml the served `$metadata`, when the run kept it
 * @param report the run's final `metadata-report.json`, when it has one
 */
export const convertMetadata = (metadataXml: string | undefined, report: LegacyMetadataReport | undefined): MetadataConversion => {
  const parsed = (() => {
    if (metadataXml === undefined) return { error: 'the run has no metadata.xml' } as const;
    try {
      return { schema: parseCsdlXml(metadataXml) } as const;
    } catch (error) {
      return { error: `metadata.xml did not parse: ${error instanceof Error ? error.message : String(error)}` } as const;
    }
  })();

  if ('error' in parsed) {
    if (!report) throw new Error(`${parsed.error}, and there is no metadata-report.json`);
    return {
      files: fromLegacyReport(report),
      source: 'metadata-report.json',
      checks: [],
      notes: [
        `${parsed.error}. Models, Fields and Lookups come from metadata-report.json, whose Type for a string enumeration is its lookup name, not the declared type.`
      ]
    };
  }

  const { schema } = parsed;
  const qualifiedEnumName = (name: string): string | undefined => {
    const match = schema.enumTypes.find(e => e.name === name || `${e.namespace ?? schema.namespace}.${e.name}` === name);
    return match ? `${match.namespace ?? schema.namespace}.${match.name}` : undefined;
  };
  const xmlEnumValues = new Set(
    schema.enumTypes.flatMap(e => e.members.map(member => `${e.namespace ?? schema.namespace}.${e.name}:${member.name}`))
  );
  const legacyLookups = report?.lookups ?? [];
  const enumKeyOf = (l: LegacyMetadataReportLookup): string | undefined => {
    const qualified = qualifiedEnumName(l.lookupName);
    return qualified ? `${qualified}:${String(l.lookupValue)}` : undefined;
  };
  // A row that is an EnumType member comes from the XML. Every other row, including values a Lookup Resource lists
  // under an EnumType's name that the EnumType does not declare, is a Lookup Resource value and is kept.
  const isXmlMember = (l: LegacyMetadataReportLookup): boolean => {
    const key = enumKeyOf(l);
    return key !== undefined && xmlEnumValues.has(key);
  };
  const resourceRows = legacyLookups.filter(l => !isXmlMember(l)).map(legacyLookupToRow);
  const extraUnderEnumNames = new Set(
    legacyLookups.filter(l => !isXmlMember(l) && enumKeyOf(l) !== undefined).map(l => enumKeyOf(l) ?? '')
  );
  const { files, notes } = metadataFromCsdl(schema, resourceRows);

  const resourceModelKeys = new Set(files.models.value.filter(m => m.ModelType === MODEL_TYPES.resource).map(m => m.ModelKey));
  const xmlFieldCount = files.fields.value.filter(f => resourceModelKeys.has(f.ModelKey)).length;

  // The earlier report repeated an enumeration's values for every field that used it, so compare distinct values.
  const reportEnumValues = new Set(legacyLookups.filter(isXmlMember).map(l => enumKeyOf(l) ?? ''));
  const onlyInXml = [...xmlEnumValues].filter(v => !reportEnumValues.has(v));

  const checks: ReadonlyArray<ConversionCheck> = report
    ? [
        {
          Name: 'Fields: metadata.xml against metadata-report.json',
          Passed: xmlFieldCount >= (report.fields?.length ?? 0),
          Detail: `${xmlFieldCount} fields on resources from the XML, ${report.fields?.length ?? 0} in the report`
        },
        {
          Name: 'Every EnumType value in metadata.xml is in metadata-report.json',
          Passed: onlyInXml.length === 0,
          Detail: `${xmlEnumValues.size} distinct EnumType values in the XML; ${onlyInXml.length} missing from the report${
            onlyInXml.length > 0 ? `, e.g. ${onlyInXml.slice(0, 3).join(', ')}` : ''
          }`
        },
        {
          Name: 'Repeated lookup values agree',
          Passed: notes.conflictingLookupProperties === 0,
          Detail: `${notes.duplicateLookupRows} repeated rows merged; ${notes.conflictingLookupProperties} properties disagreed between copies`
        }
      ]
    : [];

  return {
    files,
    source: 'metadata.xml',
    checks,
    notes: [
      ...(report ? [`${resourceRows.length} Lookup Resource rows taken from metadata-report.json.`] : []),
      ...(extraUnderEnumNames.size > 0
        ? [
            `${extraUnderEnumNames.size} values the Lookup Resource lists under an EnumType's name are not members of that EnumType; they are kept as Lookup records.`
          ]
        : []),
      ...(notes.duplicateLookupRows > 0 ? [`${notes.duplicateLookupRows} repeated lookup rows merged into one record each.`] : []),
      ...(notes.unresolvedBaseTypes.length > 0 ? [`Base types not found: ${notes.unresolvedBaseTypes.join(', ')}.`] : [])
    ]
  };
};
