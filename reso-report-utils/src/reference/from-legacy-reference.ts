/**
 * A Data Dictionary reference (`dd-{version}.json`, the format reso-common ships today) in the new format.
 *
 * Until the DD sheet is emitted in the new format directly, this is the stand-in: the same records, with the
 * reference's own attributes (definitions, payloads, statuses, synonyms, documentation links) as properties. The
 * reference is the one place those attributes belong; a run's files never copy them.
 */

import type { LegacyAnnotation } from '../convert/legacy-types.js';
import { annotationsToProperties } from '../format/annotation-properties.js';
import { RCF_CONTEXTS, fieldKey, lookupKey } from '../format/keys.js';
import { type FieldRecord, type LookupRecord, MODEL_TYPES, type MetadataFiles, type ModelRecord } from '../format/types.js';

export interface LegacyReferenceField {
  readonly resourceName: string;
  readonly fieldName: string;
  readonly type: string;
  readonly nullable?: boolean;
  readonly isEnumeration?: boolean;
  readonly isCollection?: boolean;
  readonly isExpansion?: boolean;
  readonly maxLength?: number;
  readonly precision?: number;
  readonly scale?: number;
  readonly elementStatus?: string;
  readonly lookupStatus?: string;
  readonly payloads?: string;
  readonly synonyms?: string;
  readonly annotations?: ReadonlyArray<LegacyAnnotation>;
}

export interface LegacyReferenceLookup {
  readonly lookupName: string;
  readonly lookupValue: string;
  readonly annotations?: ReadonlyArray<LegacyAnnotation>;
}

export interface LegacyReference {
  readonly version: string;
  /** Resource names. reso-common's files list them as strings; an object with `resourceName` is accepted too. */
  readonly resources?: ReadonlyArray<string | { readonly resourceName: string }>;
  readonly fields?: ReadonlyArray<LegacyReferenceField>;
  readonly lookups?: ReadonlyArray<LegacyReferenceLookup>;
}

export interface Reference extends MetadataFiles {
  readonly version: string;
}

const toRecord = (annotations: ReadonlyArray<LegacyAnnotation> | undefined): Readonly<Record<string, string>> =>
  Object.fromEntries((annotations ?? []).map(a => [a.term, a.value]));

const splitList = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

const unwrap = (type: string): string => /^Collection\((.+)\)$/.exec(type)?.[1] ?? type;

const resourceNameOf = (resource: string | { readonly resourceName: string }): string =>
  typeof resource === 'string' ? resource : resource.resourceName;

export const referenceFromLegacy = (legacy: LegacyReference): Reference => {
  const models: ReadonlyArray<ModelRecord> = [...new Set((legacy.resources ?? []).map(resourceNameOf))].map(name => ({
    ModelKey: name,
    ModelName: name,
    ModelType: MODEL_TYPES.resource,
    TypeName: `org.reso.metadata.${name}`
  }));
  const fields: ReadonlyArray<FieldRecord> = (legacy.fields ?? []).map(f => {
    const payloads = splitList(f.payloads);
    const synonyms = splitList(f.synonyms);
    return {
      FieldKey: fieldKey(f.resourceName, f.fieldName),
      ModelKey: f.resourceName,
      ResourceName: f.resourceName,
      FieldName: f.fieldName,
      Type: unwrap(f.type),
      CollectionYN: f.isCollection ?? false,
      ExpandableYN: f.isExpansion ?? false,
      PrimaryKeyYN: false,
      ...(f.nullable !== undefined ? { NullableYN: f.nullable } : {}),
      ...(f.maxLength !== undefined ? { Length: f.maxLength } : {}),
      ...(f.precision !== undefined ? { Precision: f.precision } : {}),
      ...(f.scale !== undefined ? { Scale: f.scale } : {}),
      ...annotationsToProperties('field', toRecord(f.annotations), new Set(['FieldKey', 'FieldName', 'Type'])),
      ...(f.isEnumeration ? { LookupName: unwrap(f.type) } : {}),
      ...(f.elementStatus !== undefined ? { FieldStatus: f.elementStatus } : {}),
      ...(f.lookupStatus !== undefined ? { LookupStatus: f.lookupStatus } : {}),
      ...(payloads.length > 0 ? { Payloads: payloads } : {}),
      ...(synonyms.length > 0 ? { Synonyms: synonyms } : {})
    };
  });
  const lookups: ReadonlyArray<LookupRecord> = (legacy.lookups ?? []).map(l => ({
    LookupKey: lookupKey(l.lookupName, l.lookupValue),
    LookupName: l.lookupName,
    LookupValue: l.lookupValue,
    ...annotationsToProperties('lookup', toRecord(l.annotations), new Set(['LookupKey', 'LookupName', 'LookupValue']))
  }));
  return {
    version: legacy.version,
    models: { '@reso.context': RCF_CONTEXTS.models, value: models },
    fields: { '@reso.context': RCF_CONTEXTS.fields, value: fields },
    lookups: { '@reso.context': RCF_CONTEXTS.lookups, value: lookups }
  };
};
