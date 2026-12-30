/**
 * Builds the engine model from CSDL. Every classification here is read from the metadata: an enumeration is a
 * declared EnumType or a LookupName-annotated `Edm.String`, a structured field is a declared ComplexType or
 * EntityType, and anything else outside `Edm.*` is undeclared.
 */

import { parseCsdlXml } from '@reso-standards/reso-metadata-utils';
import type {
  CsdlComplexType,
  CsdlEntityType,
  CsdlEnumType,
  CsdlNavigationProperty,
  CsdlProperty,
  CsdlSchema
} from '@reso-standards/reso-metadata-utils';
import {
  type EngineModel,
  type EnumerationDef,
  type EnumerationRef,
  type FieldDef,
  type FieldTypeKind,
  LOOKUP_NAME_TERM,
  type ModelDef,
  type NavigationDef,
  type UndeclaredType
} from './types.js';

const COLLECTION = /^Collection\((.+)\)$/;
const EDM_PREFIX = 'Edm.';
const EDM_STRING = 'Edm.String';

/** A type string's element type and whether it was wrapped in `Collection(...)`. */
export const elementTypeOf = (type: string): { readonly elementType: string; readonly isCollection: boolean } => {
  const match = COLLECTION.exec(type.trim());
  return match ? { elementType: match[1].trim(), isCollection: true } : { elementType: type.trim(), isCollection: false };
};

/** The fully qualified name of a declared type: its own namespace, or the schema's when the parser gave none. */
const qualifiedName = (schemaNamespace: string, type: { readonly name: string; readonly namespace?: string }): string =>
  `${type.namespace ?? schemaNamespace}.${type.name}`;

const unqualifiedName = (typeName: string): string => typeName.slice(typeName.lastIndexOf('.') + 1);

interface TypeIndex {
  readonly enumerations: ReadonlyMap<string, EnumerationDef>;
  readonly structuredTypes: ReadonlySet<string>;
  readonly modelByType: ReadonlyMap<string, string>;
}

const toEnumerationDef = (schemaNamespace: string, enumType: CsdlEnumType): EnumerationDef => ({
  typeName: qualifiedName(schemaNamespace, enumType),
  name: enumType.name,
  namespace: enumType.namespace ?? schemaNamespace,
  isFlags: enumType.isFlags === true,
  ...(enumType.underlyingType ? { underlyingType: enumType.underlyingType } : {}),
  members: enumType.members.map(member => ({
    name: member.name,
    ...(member.value !== undefined ? { value: member.value } : {}),
    annotations: member.annotations ?? {}
  }))
});

/**
 * Model names: an entity type exposed by an entity set takes the set's name (the resource name a client requests);
 * every other entity or complex type takes its unqualified name. When two entity sets expose one type, the first in
 * container order names the model.
 */
const indexModelNames = (schema: CsdlSchema): ReadonlyMap<string, string> => {
  const fromEntitySets = (schema.entityContainer?.entitySets ?? []).reduce(
    (names, entitySet) => (names.has(entitySet.entityType) ? names : new Map(names).set(entitySet.entityType, entitySet.name)),
    new Map<string, string>()
  );
  const structured: ReadonlyArray<{ readonly name: string; readonly namespace?: string }> = [...schema.entityTypes, ...schema.complexTypes];
  return structured.reduce((names, type) => {
    const typeName = qualifiedName(schema.namespace, type);
    return names.has(typeName) ? names : new Map(names).set(typeName, type.name);
  }, fromEntitySets);
};

const indexTypes = (schema: CsdlSchema): TypeIndex => ({
  enumerations: new Map(
    schema.enumTypes.map(enumType => [qualifiedName(schema.namespace, enumType), toEnumerationDef(schema.namespace, enumType)])
  ),
  structuredTypes: new Set([...schema.entityTypes, ...schema.complexTypes].map(type => qualifiedName(schema.namespace, type))),
  modelByType: indexModelNames(schema)
});

/** What the metadata says a property's element type is, and whether that makes it enumerated. */
const classify = (
  property: CsdlProperty,
  elementType: string,
  types: TypeIndex
): { readonly typeKind: FieldTypeKind; readonly enumeration?: EnumerationRef; readonly structuredModel?: string } => {
  if (elementType.startsWith(EDM_PREFIX)) {
    const lookupName = property.annotations?.[LOOKUP_NAME_TERM];
    return elementType === EDM_STRING && lookupName
      ? { typeKind: 'primitive', enumeration: { kind: 'lookupName', lookupName } }
      : { typeKind: 'primitive' };
  }
  const enumeration = types.enumerations.get(elementType);
  if (enumeration) return { typeKind: 'enumType', enumeration: { kind: 'enumType', typeName: elementType, isFlags: enumeration.isFlags } };
  if (types.structuredTypes.has(elementType)) {
    const structuredModel = types.modelByType.get(elementType);
    return structuredModel ? { typeKind: 'structured', structuredModel } : { typeKind: 'structured' };
  }
  return { typeKind: 'undeclared' };
};

const toFieldDef = (property: CsdlProperty, keyFields: ReadonlySet<string>, types: TypeIndex): FieldDef => {
  const { elementType, isCollection } = elementTypeOf(property.type);
  return {
    name: property.name,
    type: elementType,
    isCollection,
    nullable: property.nullable !== false,
    ...(property.maxLength !== undefined ? { maxLength: property.maxLength } : {}),
    ...(property.precision !== undefined ? { precision: property.precision } : {}),
    ...(property.scale !== undefined ? { scale: property.scale } : {}),
    isKey: keyFields.has(property.name),
    annotations: property.annotations ?? {},
    ...classify(property, elementType, types)
  };
};

const toNavigationDef = (navigation: CsdlNavigationProperty, types: TypeIndex): NavigationDef => {
  const { elementType, isCollection } = elementTypeOf(navigation.type);
  return {
    name: navigation.name,
    targetModel: types.modelByType.get(elementType) ?? unqualifiedName(elementType),
    targetType: elementType,
    isCollection,
    nullable: navigation.nullable !== false
  };
};

const toModelDef = (
  schemaNamespace: string,
  type: CsdlEntityType | CsdlComplexType,
  kind: 'entity' | 'complex',
  types: TypeIndex
): ModelDef => {
  const typeName = qualifiedName(schemaNamespace, type);
  const keyFields = kind === 'entity' && 'key' in type ? type.key : [];
  const keySet = new Set(keyFields);
  const fields = type.properties.map(property => toFieldDef(property, keySet, types));
  const navigations = type.navigationProperties.map(navigation => toNavigationDef(navigation, types));
  return {
    name: types.modelByType.get(typeName) ?? type.name,
    typeName,
    kind,
    keyFields,
    fields: new Map(fields.map(field => [field.name, field])),
    fieldOrder: fields.map(field => field.name),
    navigations: new Map(navigations.map(navigation => [navigation.name, navigation])),
    navigationOrder: navigations.map(navigation => navigation.name)
  };
};

/** The model order: entity sets in container order, then any other entity or complex type in declaration order. */
const orderModels = (schema: CsdlSchema, models: ReadonlyArray<ModelDef>): ReadonlyArray<string> => {
  const fromContainer = (schema.entityContainer?.entitySets ?? []).map(entitySet => entitySet.name);
  const seen = new Set(fromContainer);
  return [
    ...fromContainer.filter(name => models.some(model => model.name === name)),
    ...models.map(m => m.name).filter(name => !seen.has(name))
  ];
};

/** Builds the engine model from a parsed CSDL schema. */
export const buildModelFromSchema = (schema: CsdlSchema): EngineModel => {
  const types = indexTypes(schema);
  const models = [
    ...schema.entityTypes.map(type => toModelDef(schema.namespace, type, 'entity', types)),
    ...schema.complexTypes.map(type => toModelDef(schema.namespace, type, 'complex', types))
  ];
  const undeclaredTypes: ReadonlyArray<UndeclaredType> = models.flatMap(model =>
    model.fieldOrder
      .map(name => model.fields.get(name))
      .filter((field): field is FieldDef => field?.typeKind === 'undeclared')
      .map(field => ({ model: model.name, field: field.name, type: field.type }))
  );
  return {
    models: new Map(models.map(model => [model.name, model])),
    modelOrder: orderModels(schema, models),
    entitySets: (schema.entityContainer?.entitySets ?? [])
      .map(entitySet => entitySet.name)
      .filter(name => models.some(model => model.name === name)),
    enumerations: types.enumerations,
    modelByType: types.modelByType,
    undeclaredTypes
  };
};

/** Builds the engine model from CSDL XML (a `$metadata` document). */
export const buildModel = (csdlXml: string): EngineModel => buildModelFromSchema(parseCsdlXml(csdlXml));

/** A model by name, or an error naming what the metadata does declare. */
export const requireModel = (model: EngineModel, name: string): ModelDef => {
  const found = model.models.get(name);
  if (!found) throw new Error(`The metadata does not declare '${name}'. Declared: ${model.modelOrder.join(', ')}`);
  return found;
};
