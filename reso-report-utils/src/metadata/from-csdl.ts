/**
 * A server's metadata as the three metadata files.
 *
 * Input: the parsed `$metadata` and, when the server has a Lookup Resource, its rows. Output: one Model record per
 * resource and shape, one Field record per property and navigation property, one Lookup record per value of every
 * enumeration the server declared, whether as an EnumType or through the Lookup Resource.
 */

import type {
  CsdlComplexType,
  CsdlEntityType,
  CsdlEnumType,
  CsdlNavigationProperty,
  CsdlProperty,
  CsdlSchema
} from '@reso-standards/reso-metadata-utils';
import { ANNOTATION_TERMS, annotationsToProperties } from '../format/annotation-properties.js';
import { RCF_CONTEXTS, fieldKey, lookupKey } from '../format/keys.js';
import { type FieldRecord, type LookupRecord, MODEL_TYPES, type MetadataFiles, type ModelRecord, type ModelType } from '../format/types.js';

/** A Lookup Resource row, or any value the server serves for a LookupName outside its EnumTypes. */
export interface LookupResourceRow {
  readonly LookupName: string;
  readonly LookupValue: string;
  readonly StandardLookupValue?: string;
  readonly LegacyODataValue?: string;
  readonly LookupKey?: string;
  readonly [property: string]: unknown;
}

/** What the writer found that a reader of the files should know. */
export interface MetadataWriterNotes {
  readonly duplicateLookupRows: number;
  /** Properties that two copies of one lookup value gave different values. */
  readonly conflictingLookupProperties: number;
  readonly unresolvedBaseTypes: ReadonlyArray<string>;
}

export interface MetadataWriterResult {
  readonly files: MetadataFiles;
  readonly notes: MetadataWriterNotes;
}

const COLLECTION_PATTERN = /^Collection\((.+)\)$/;

const unwrapCollection = (type: string): { readonly type: string; readonly isCollection: boolean } => {
  const match = COLLECTION_PATTERN.exec(type);
  return match ? { type: match[1], isCollection: true } : { type, isCollection: false };
};

const lastSegment = (qualified: string): string => qualified.split('.').pop() ?? qualified;

const qualify = (namespace: string | undefined, name: string): string => (namespace ? `${namespace}.${name}` : name);

/** A structured type (entity or complex) with its inherited members resolved. */
interface ResolvedType {
  readonly key: ReadonlyArray<string>;
  readonly properties: ReadonlyArray<CsdlProperty>;
  readonly navigationProperties: ReadonlyArray<CsdlNavigationProperty>;
}

const resolveInheritance = (
  type: CsdlEntityType | CsdlComplexType,
  byName: ReadonlyMap<string, CsdlEntityType | CsdlComplexType>,
  unresolved: Set<string>,
  seen: ReadonlySet<string> = new Set()
): ResolvedType => {
  const own: ResolvedType = {
    key: 'key' in type ? type.key : [],
    properties: type.properties,
    navigationProperties: type.navigationProperties
  };
  if (!type.baseType || seen.has(type.name)) return own;
  const base = byName.get(lastSegment(type.baseType));
  if (!base) {
    unresolved.add(type.baseType);
    return own;
  }
  const inherited = resolveInheritance(base, byName, unresolved, new Set([...seen, type.name]));
  return {
    key: own.key.length > 0 ? own.key : inherited.key,
    properties: [...inherited.properties, ...own.properties],
    navigationProperties: [...inherited.navigationProperties, ...own.navigationProperties]
  };
};

const BASE_FIELD_NAMES: ReadonlySet<string> = new Set([
  'FieldKey',
  'ModelKey',
  'ResourceName',
  'FieldName',
  'Type',
  'CollectionYN',
  'ExpandableYN',
  'PrimaryKeyYN',
  'NullableYN',
  'Length',
  'Precision',
  'Scale',
  'Partner'
]);

const propertyToField = (
  modelKey: string,
  property: CsdlProperty,
  keyNames: ReadonlySet<string>,
  enumNames: ReadonlyMap<string, string>,
  flagsEnumNames: ReadonlySet<string>
): FieldRecord => {
  const { type, isCollection } = unwrapCollection(property.type);
  // A flags enumeration is multi-valued, like a collection (see CollectionYN).
  const isFlags = flagsEnumNames.has(type) || flagsEnumNames.has(lastSegment(type));
  const enumLookupName = enumNames.get(type) ?? enumNames.get(lastSegment(type));
  const annotationLookupName = property.annotations?.[ANNOTATION_TERMS.lookupName];
  const lookupName = enumLookupName ?? annotationLookupName;
  // An EnumType names its own lookup. A LookupName annotation on an EnumType field is kept under its full term.
  const taken = enumLookupName ? new Set([...BASE_FIELD_NAMES, 'LookupName']) : BASE_FIELD_NAMES;
  return {
    FieldKey: fieldKey(modelKey, property.name),
    ModelKey: modelKey,
    ResourceName: modelKey,
    FieldName: property.name,
    Type: type,
    CollectionYN: isCollection || isFlags,
    ExpandableYN: false,
    PrimaryKeyYN: keyNames.has(property.name),
    ...(property.nullable !== undefined ? { NullableYN: property.nullable } : {}),
    ...(property.maxLength !== undefined ? { Length: property.maxLength } : {}),
    ...(property.precision !== undefined ? { Precision: property.precision } : {}),
    ...(property.scale !== undefined ? { Scale: property.scale } : {}),
    ...annotationsToProperties('field', property.annotations, taken),
    ...(lookupName !== undefined ? { LookupName: lookupName } : {})
  };
};

const navigationToField = (modelKey: string, navigation: CsdlNavigationProperty): FieldRecord => {
  const { type } = unwrapCollection(navigation.type);
  return {
    FieldKey: fieldKey(modelKey, navigation.name),
    ModelKey: modelKey,
    ResourceName: modelKey,
    FieldName: navigation.name,
    Type: type,
    CollectionYN: navigation.isCollection,
    ExpandableYN: true,
    PrimaryKeyYN: false,
    ...(navigation.nullable !== undefined ? { NullableYN: navigation.nullable } : {}),
    ...(navigation.partner !== undefined ? { Partner: navigation.partner } : {})
  };
};

const enumMembersToLookups = (enumType: CsdlEnumType, lookupName: string): ReadonlyArray<LookupRecord> =>
  enumType.members.map(member => ({
    LookupKey: lookupKey(lookupName, member.name),
    LookupName: lookupName,
    LookupValue: member.name,
    ...annotationsToProperties('lookup', member.annotations, new Set(['LookupKey', 'LookupName', 'LookupValue']))
  }));

/** The coordinate is the LookupKey; a key the server served for the row is kept as ServerLookupKey. */
const lookupRowToRecord = ({ LookupKey: serverKey, ...row }: LookupResourceRow): LookupRecord => ({
  LookupKey: lookupKey(row.LookupName, row.LookupValue),
  ...row,
  ...(serverKey !== undefined ? { ServerLookupKey: serverKey } : {})
});

/**
 * One record per LookupKey. Repeats are merged property by property: a property one copy has and another lacks is
 * kept. When two copies give a property different values the first value is kept and the conflict is counted, so a
 * reader can see it rather than lose it silently.
 */
export const onePerLookupKey = (
  records: ReadonlyArray<LookupRecord>
): { readonly records: ReadonlyArray<LookupRecord>; readonly duplicates: number; readonly conflicts: number } => {
  const byKey = new Map<string, LookupRecord>();
  const { duplicates, conflicts } = records.reduce(
    (counts, record) => {
      const existing = byKey.get(record.LookupKey);
      if (existing === undefined) {
        byKey.set(record.LookupKey, record);
        return counts;
      }
      const conflicting = Object.entries(record).filter(
        ([name, value]) => existing[name] !== undefined && JSON.stringify(existing[name]) !== JSON.stringify(value)
      ).length;
      byKey.set(record.LookupKey, { ...record, ...existing });
      return { duplicates: counts.duplicates + 1, conflicts: counts.conflicts + conflicting };
    },
    { duplicates: 0, conflicts: 0 }
  );
  return { records: [...byKey.values()], duplicates, conflicts };
};

/**
 * Write the three metadata files from a parsed `$metadata` and the server's Lookup Resource rows.
 */
export const metadataFromCsdl = (schema: CsdlSchema, lookupResourceRows: ReadonlyArray<LookupResourceRow> = []): MetadataWriterResult => {
  const unresolvedBaseTypes = new Set<string>();
  const structured: ReadonlyMap<string, CsdlEntityType | CsdlComplexType> = new Map(
    [...schema.entityTypes, ...schema.complexTypes].map(t => [t.name, t])
  );

  // An enum type's LookupName is its qualified name, which is unique within the document.
  const enumNames: ReadonlyMap<string, string> = new Map(
    schema.enumTypes.flatMap(e => {
      const qualified = qualify(e.namespace ?? schema.namespace, e.name);
      return [
        [qualified, qualified],
        [e.name, qualified]
      ] as const;
    })
  );

  // The enum types that declare IsFlags="true", by qualified and by bare name, as enumNames is keyed.
  const flagsEnumNames: ReadonlySet<string> = new Set(
    schema.enumTypes.filter(e => e.isFlags).flatMap(e => [qualify(e.namespace ?? schema.namespace, e.name), e.name])
  );

  const entitySets = schema.entityContainer?.entitySets ?? [];
  const servedTypeNames = new Set(entitySets.map(es => lastSegment(es.entityType)));
  const entityTypeByName = new Map(schema.entityTypes.map(t => [t.name, t]));

  const modelSources: ReadonlyArray<{
    readonly modelKey: string;
    readonly modelType: ModelType;
    readonly type: CsdlEntityType | CsdlComplexType;
    readonly typeName: string;
  }> = [
    ...entitySets.flatMap(es => {
      const type = entityTypeByName.get(lastSegment(es.entityType));
      return type ? [{ modelKey: es.name, modelType: MODEL_TYPES.resource, type, typeName: es.entityType }] : [];
    }),
    ...schema.entityTypes
      .filter(t => !servedTypeNames.has(t.name))
      .map(t => ({
        modelKey: t.name,
        modelType: MODEL_TYPES.resource,
        type: t,
        typeName: qualify(t.namespace ?? schema.namespace, t.name)
      })),
    ...schema.complexTypes.map(t => ({
      modelKey: t.name,
      modelType: MODEL_TYPES.shape,
      type: t,
      typeName: qualify(t.namespace ?? schema.namespace, t.name)
    }))
  ];

  const models: ReadonlyArray<ModelRecord> = modelSources.map(({ modelKey, modelType, type, typeName }) => ({
    ModelKey: modelKey,
    ModelName: modelKey,
    ModelType: modelType,
    TypeName: typeName,
    ...('hasStream' in type && type.hasStream ? { HasStreamYN: true } : {})
  }));

  const fields: ReadonlyArray<FieldRecord> = modelSources.flatMap(({ modelKey, type }) => {
    const resolved = resolveInheritance(type, structured, unresolvedBaseTypes);
    const keyNames = new Set(resolved.key);
    return [
      ...resolved.properties.map(p => propertyToField(modelKey, p, keyNames, enumNames, flagsEnumNames)),
      ...resolved.navigationProperties.map(n => navigationToField(modelKey, n))
    ];
  });

  const enumLookups = schema.enumTypes.flatMap(e => enumMembersToLookups(e, qualify(e.namespace ?? schema.namespace, e.name)));
  const resourceLookups = lookupResourceRows.map(lookupRowToRecord);

  const { records: lookups, duplicates, conflicts } = onePerLookupKey([...enumLookups, ...resourceLookups]);

  return {
    files: {
      models: { '@reso.context': RCF_CONTEXTS.models, value: models },
      fields: { '@reso.context': RCF_CONTEXTS.fields, value: fields },
      lookups: { '@reso.context': RCF_CONTEXTS.lookups, value: lookups }
    },
    notes: { duplicateLookupRows: duplicates, conflictingLookupProperties: conflicts, unresolvedBaseTypes: [...unresolvedBaseTypes] }
  };
};
