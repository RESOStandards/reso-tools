import { extractTypeName } from './parser.js';
import type { CsdlEntityType, CsdlSchema } from './types.js';

/** One property of a resource's key, with its type as `$metadata` declares it. */
export interface CsdlKeyProperty {
  readonly name: string;
  /**
   * The property's type: an Edm primitive type such as `Edm.Int64`, or the qualified name of an enumeration the schema
   * declares. Undefined when the property is not declared, or its type is neither of those (a type definition, which
   * this parser does not read), so a caller never has to guess how the key is written.
   */
  readonly type: string | undefined;
}

/** A resource's key as `$metadata` declares it. */
export interface CsdlResourceKey {
  /** The name of the entity type the key is declared on: the resource's own type or one of its base types. */
  readonly entityType: string;
  /** The key properties in the order `$metadata` lists them: one for a single key, more for a compound key. */
  readonly properties: ReadonlyArray<CsdlKeyProperty>;
}

const qualifiedName = (schema: CsdlSchema, type: { readonly name: string; readonly namespace?: string }): string =>
  `${type.namespace ?? schema.namespace}.${type.name}`;

/** The entity type an entity set names, by qualified name first and by its unqualified name after that. */
const entityTypeOfSet = (schema: CsdlSchema, setType: string): CsdlEntityType | undefined =>
  schema.entityTypes.find(et => qualifiedName(schema, et) === setType) ??
  schema.entityTypes.find(et => et.name === extractTypeName(setType));

/** An entity type and its base types, nearest first. A base type already seen ends the chain, so a cycle cannot loop. */
const inheritanceChain = (
  schema: CsdlSchema,
  entityType: CsdlEntityType,
  nearer: ReadonlyArray<CsdlEntityType> = []
): ReadonlyArray<CsdlEntityType> => {
  const chain = [...nearer, entityType];
  const base = entityType.baseType === undefined ? undefined : entityTypeOfSet(schema, entityType.baseType);
  return base === undefined || chain.includes(base) ? chain : inheritanceChain(schema, base, chain);
};

/** A key property's type if it is one a literal can be written for: an Edm primitive or a declared enumeration. */
const keyPropertyType = (schema: CsdlSchema, type: string | undefined): string | undefined => {
  if (type === undefined) return undefined;
  if (type.startsWith('Edm.')) return type;
  return schema.enumTypes.some(en => qualifiedName(schema, en) === type) ? type : undefined;
};

/**
 * A resource's key as `$metadata` declares it: each key property and its type, so a client can write the key the way
 * the server reads it (a numeric key bare, a string key quoted).
 *
 * `resource` is an entity set name. When no entity set has that name, an entity type with that name is used, for
 * metadata that names resources by type. The key comes from the nearest type in the inheritance chain that declares
 * one, and each key property's type from the nearest type that declares the property. Undefined when the resource is
 * not in the metadata or no type in its chain declares a key.
 */
export const resourceKey = (schema: CsdlSchema, resource: string): CsdlResourceKey | undefined => {
  const set = schema.entityContainer?.entitySets.find(es => es.name === resource);
  const entityType = set !== undefined ? entityTypeOfSet(schema, set.entityType) : schema.entityTypes.find(et => et.name === resource);
  if (entityType === undefined) return undefined;
  const chain = inheritanceChain(schema, entityType);
  const keyed = chain.find(et => et.key.length > 0);
  if (keyed === undefined) return undefined;
  const declaredType = (name: string): string | undefined =>
    chain.reduce<string | undefined>((found, et) => found ?? et.properties.find(p => p.name === name)?.type, undefined);
  return {
    entityType: keyed.name,
    properties: keyed.key.map(name => ({ name, type: keyPropertyType(schema, declaredType(name)) }))
  };
};
