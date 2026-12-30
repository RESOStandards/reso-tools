/**
 * The engine's model of a server: what its metadata declares, and nothing inferred.
 *
 * Built only from CSDL. A field is an enumeration when the metadata says so, in one of two ways (see
 * `EnumerationRef`), and never because its type "looks like" one. A type the metadata does not declare is recorded
 * as undeclared rather than guessed at.
 */

/** The annotation that marks an `Edm.String` field as backed by the Lookup Resource. */
export const LOOKUP_NAME_TERM = 'RESO.OData.Metadata.LookupName';

/** How a field's values are enumerated. */
export type EnumerationRef =
  /** The element type is an EnumType the metadata declares. */
  | {
      readonly kind: 'enumType';
      /** The EnumType's fully qualified name. */
      readonly typeName: string;
      /** The EnumType allows a combination of members (`IsFlags="true"`). */
      readonly isFlags: boolean;
    }
  /** The field is `Edm.String` with the LookupName annotation: its values are records of the Lookup Resource. */
  | {
      readonly kind: 'lookupName';
      /** The annotation's value: the `LookupName` the Lookup Resource lists the values under. */
      readonly lookupName: string;
    };

/** What kind of type a field's element type is. */
export type FieldTypeKind =
  /** An `Edm.*` primitive (an `Edm.String` lookup field is primitive with an `enumeration`). */
  | 'primitive'
  /** A declared EnumType. */
  | 'enumType'
  /** A declared ComplexType or EntityType used as a structural property. */
  | 'structured'
  /** Neither `Edm.*` nor anything the metadata declares. */
  | 'undeclared';

/** A structural property of a model. */
export interface FieldDef {
  readonly name: string;
  /** The element type as declared, without any `Collection(...)` wrapper. */
  readonly type: string;
  readonly typeKind: FieldTypeKind;
  readonly isCollection: boolean;
  /** CSDL's default is true. */
  readonly nullable: boolean;
  readonly maxLength?: number;
  readonly precision?: number;
  readonly scale?: number;
  /** Present exactly when the metadata declares the field as enumerated. */
  readonly enumeration?: EnumerationRef;
  /** Part of the model's key, from the `<Key>` element. */
  readonly isKey: boolean;
  /** For a structured field, the model it refers to. */
  readonly structuredModel?: string;
  readonly annotations: Readonly<Record<string, string>>;
}

/** A navigation property: how one model reaches another. */
export interface NavigationDef {
  /** The navigation property's own name, e.g. `ListAgent`. Two navigations to one model stay distinct. */
  readonly name: string;
  /** The model it reaches, e.g. `Member`. */
  readonly targetModel: string;
  /** The target's fully qualified type name. */
  readonly targetType: string;
  readonly isCollection: boolean;
  readonly nullable: boolean;
}

/** An entity type or complex type. */
export interface ModelDef {
  /** The entity set name for an entity type that has one, otherwise the unqualified type name. */
  readonly name: string;
  /** The fully qualified type name. */
  readonly typeName: string;
  readonly kind: 'entity' | 'complex';
  /** The key properties in `<Key>` order. Empty for a complex type. */
  readonly keyFields: ReadonlyArray<string>;
  /** Fields by name. */
  readonly fields: ReadonlyMap<string, FieldDef>;
  /** Field names in declaration order. */
  readonly fieldOrder: ReadonlyArray<string>;
  /** Navigation properties by name. */
  readonly navigations: ReadonlyMap<string, NavigationDef>;
  /** Navigation names in declaration order. */
  readonly navigationOrder: ReadonlyArray<string>;
}

/** A member of a declared EnumType. */
export interface EnumMemberDef {
  readonly name: string;
  readonly value?: string;
  readonly annotations: Readonly<Record<string, string>>;
}

/** A declared EnumType. */
export interface EnumerationDef {
  /** The fully qualified name. */
  readonly typeName: string;
  readonly name: string;
  readonly namespace: string;
  readonly isFlags: boolean;
  readonly underlyingType?: string;
  readonly members: ReadonlyArray<EnumMemberDef>;
}

/** A field whose type is neither `Edm.*` nor declared. */
export interface UndeclaredType {
  readonly model: string;
  readonly field: string;
  readonly type: string;
}

/** The whole model. */
export interface EngineModel {
  /** Models by name. */
  readonly models: ReadonlyMap<string, ModelDef>;
  /** Model names in declaration order: entity sets first, in container order, then other types. */
  readonly modelOrder: ReadonlyArray<string>;
  /** The models the entity container exposes as entity sets, in container order: the ones a walk can start from. */
  readonly entitySets: ReadonlyArray<string>;
  /** Declared EnumTypes by fully qualified name. */
  readonly enumerations: ReadonlyMap<string, EnumerationDef>;
  /** Model name by fully qualified type name. */
  readonly modelByType: ReadonlyMap<string, string>;
  /** Fields whose type the metadata does not declare. */
  readonly undeclaredTypes: ReadonlyArray<UndeclaredType>;
}
