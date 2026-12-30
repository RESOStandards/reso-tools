/**
 * The engine model for a Data Dictionary version, built from the reference metadata reso-common ships, for input that
 * brings no metadata of its own: RESO Common Format files.
 *
 * The reference is written out as CSDL and read like any provider's CSDL, so every enumeration is still found in CSDL.
 * The CSDL states the reference as it is, because validation is held to it:
 * - A lookup field's type is its enumeration, declared with the reference's values as members, the form the reference
 *   itself takes. A lookup with no standard values is declared with none, so its field is still a lookup, not a type
 *   nobody declared.
 * - A decimal keeps its precision and scale, scale 0 included.
 *
 * The CSDL generator reso-common shares with the reference server does neither, by design: it serves records, so it
 * emits a whole-number decimal as `Edm.Int64` and leaves out a lookup with no values, and its own notes leave capacity
 * to validation. Read through it, a validator would accept a text value for a lookup with no standard values and a
 * whole number past the reference's precision, which the earlier RCF validator reported.
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { type ResoField, type ResoLookup, getKeyFieldForResource, isEnumType, isValidSimpleIdentifier } from '@reso-standards/reso-common';
import { buildModel } from './build-model.js';
import type { EngineModel } from './types.js';

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasStrings = (value: Readonly<Record<string, unknown>>, names: ReadonlyArray<string>): boolean =>
  names.every(name => typeof value[name] === 'string');

interface ReferenceFile {
  /** Resource names, or resources by name: the reference lists names, a metadata report lists resources. */
  readonly resources: ReadonlyArray<string | { readonly resourceName: string }>;
  readonly fields: ReadonlyArray<ResoField>;
  readonly lookups: ReadonlyArray<Pick<ResoLookup, 'lookupName' | 'lookupValue'>>;
}

/** The shape of a reference file: each element named by strings, and each field with its annotations. */
const isReferenceFile = (value: unknown): value is ReferenceFile =>
  isObject(value) &&
  Array.isArray(value.resources) &&
  value.resources.every(resource => typeof resource === 'string' || (isObject(resource) && hasStrings(resource, ['resourceName']))) &&
  Array.isArray(value.fields) &&
  value.fields.every(
    field => isObject(field) && hasStrings(field, ['resourceName', 'fieldName', 'type']) && Array.isArray(field.annotations)
  ) &&
  Array.isArray(value.lookups) &&
  value.lookups.every(lookup => isObject(lookup) && hasStrings(lookup, ['lookupName', 'lookupValue']));

const NAMESPACE = 'org.reso.metadata';
const ENUM_NAMESPACE = 'org.reso.metadata.enums';

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const elementType = (type: string): string => (type.startsWith('Collection(') ? type.slice('Collection('.length, -1) : type);

const propertyXml = (field: ResoField): string => {
  const base = elementType(field.type);
  const collection = field.isCollection === true || field.type.startsWith('Collection(');
  const attributes = [
    `Name="${xml(field.fieldName)}"`,
    `Type="${xml(collection ? `Collection(${base})` : base)}"`,
    ...(collection || field.nullable === false ? ['Nullable="false"'] : []),
    ...(base === 'Edm.String' && field.maxLength !== undefined ? [`MaxLength="${field.maxLength}"`] : []),
    ...(base === 'Edm.Decimal' && field.precision !== undefined ? [`Precision="${field.precision}"`] : []),
    ...(base === 'Edm.Decimal' && field.scale !== undefined ? [`Scale="${field.scale}"`] : [])
  ];
  return `        <Property ${attributes.join(' ')}/>`;
};

const navigationXml = (field: ResoField): string => {
  const type = field.type.startsWith('Collection(') ? field.type : field.isCollection ? `Collection(${field.type})` : field.type;
  return `        <NavigationProperty Name="${xml(field.fieldName)}" Type="${xml(type)}"/>`;
};

/** CSDL for every resource of a reference file, stating its types, facets and lookups as the reference does. */
export const referenceEdmx = (reference: unknown): string => {
  if (!isReferenceFile(reference)) throw new Error('The reference metadata is not in the Data Dictionary reference shape.');
  const names = reference.resources.map(resource => (typeof resource === 'string' ? resource : resource.resourceName));
  const declared = new Set(names);
  const resources = names
    .map(name => ({ name, fields: reference.fields.filter(field => field.resourceName === name) }))
    .filter(resource => resource.fields.length > 0);
  const navigable = (field: ResoField): boolean =>
    field.isExpansion === true && field.typeName !== undefined && declared.has(field.typeName);

  const entityTypes = resources.map(({ name, fields }) => {
    const keys = fields.filter(field => field.isPrimaryKey === true).map(field => field.fieldName);
    const keyRefs = (keys.length > 0 ? keys : [getKeyFieldForResource(name)]).map(key => `          <PropertyRef Name="${xml(key)}"/>`);
    return [
      `      <EntityType Name="${xml(name)}">`,
      '        <Key>',
      ...keyRefs,
      '        </Key>',
      ...fields.filter(field => field.isExpansion !== true).map(propertyXml),
      ...fields.filter(navigable).map(navigationXml),
      '      </EntityType>'
    ].join('\n');
  });

  const entitySets = resources.map(({ name, fields }) => {
    const bindings = fields
      .filter(navigable)
      .map(field => `          <NavigationPropertyBinding Path="${xml(field.fieldName)}" Target="${xml(field.typeName ?? '')}"/>`);
    const entitySet = `        <EntitySet Name="${xml(name)}" EntityType="${NAMESPACE}.${xml(name)}"`;
    return bindings.length === 0 ? `${entitySet}/>` : [`${entitySet}>`, ...bindings, '        </EntitySet>'].join('\n');
  });

  // Every enumeration a field names, with the values the reference lists for it. A value that is not an OData simple
  // identifier cannot be a member, as the shared generator also finds.
  const enumNames = [
    ...new Set(
      resources.flatMap(({ fields }) =>
        fields.filter(field => field.isExpansion !== true && isEnumType(elementType(field.type))).map(field => elementType(field.type))
      )
    )
  ].sort();
  const enumTypes = enumNames.map(fullName => {
    const members = reference.lookups
      .filter(lookup => lookup.lookupName === fullName && isValidSimpleIdentifier(lookup.lookupValue))
      .map((lookup, index) => `        <Member Name="${xml(lookup.lookupValue)}" Value="${index}"/>`);
    const name = fullName.startsWith(`${ENUM_NAMESPACE}.`) ? fullName.slice(ENUM_NAMESPACE.length + 1) : fullName;
    return members.length === 0
      ? `      <EnumType Name="${xml(name)}"/>`
      : [`      <EnumType Name="${xml(name)}">`, ...members, '      </EnumType>'].join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">',
    '  <edmx:DataServices>',
    `    <Schema Namespace="${NAMESPACE}" xmlns="http://docs.oasis-open.org/odata/ns/edm">`,
    ...entityTypes,
    '      <EntityContainer Name="Default">',
    ...entitySets,
    '      </EntityContainer>',
    '    </Schema>',
    `    <Schema Namespace="${ENUM_NAMESPACE}" xmlns="http://docs.oasis-open.org/odata/ns/edm">`,
    ...enumTypes,
    '    </Schema>',
    '  </edmx:DataServices>',
    '</edmx:Edmx>'
  ].join('\n');
};

/** Where reso-common keeps the reference for a version, or undefined when it ships none. */
export const referencePath = (version: string): string | undefined => {
  if (!/^\d+\.\d+$/.test(version)) return undefined;
  try {
    return createRequire(import.meta.url).resolve(`@reso-standards/reso-common/reference-metadata/dd-${version}.json`);
  } catch {
    return undefined;
  }
};

/** The engine model for a Data Dictionary version. Throws when reso-common ships no reference for it. */
export const referenceModel = async (version: string): Promise<EngineModel> => {
  const path = referencePath(version);
  if (path === undefined) throw new Error(`There is no Data Dictionary ${version} reference.`);
  return buildModel(referenceEdmx(JSON.parse(await readFile(path, 'utf8')) as unknown));
};
