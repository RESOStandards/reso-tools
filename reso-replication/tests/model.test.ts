import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ResoMetadata, generateEdmx } from '@reso-standards/reso-common';
import { describe, expect, it } from 'vitest';
import { buildModel, elementTypeOf, requireModel } from '../src/model/build-model.js';

const here = dirname(fileURLToPath(import.meta.url));

/** A file at the root of the reference server package, found from its resolved entry point (dist/index.js). */
const referenceServerFile = (name: string): string => {
  const entry = createRequire(import.meta.url).resolve('@reso-standards/reso-reference-server');
  return join(dirname(dirname(entry)), name);
};
const smallXml = readFileSync(join(here, 'fixtures/small-metadata.xml'), 'utf8');

describe('elementTypeOf', () => {
  it('unwraps a collection and reports it', () => {
    expect(elementTypeOf('Collection(Edm.String)')).toEqual({ elementType: 'Edm.String', isCollection: true });
    expect(elementTypeOf('Edm.Int32')).toEqual({ elementType: 'Edm.Int32', isCollection: false });
  });
});

describe('buildModel on a small CSDL document', () => {
  const model = buildModel(smallXml);
  const property = requireModel(model, 'Property');
  const field = (name: string) => property.fields.get(name);

  it('names entity types by their entity set and keeps container order', () => {
    expect(model.modelOrder.slice(0, 4)).toEqual(['Property', 'Member', 'Media', 'EntityEvent']);
    expect(model.models.get('GeoPoint')?.kind).toBe('complex');
    expect(property.typeName).toBe('org.reso.metadata.Property');
  });

  it('reads the key in <Key> order and marks key fields', () => {
    expect(property.keyFields).toEqual(['ListingKey']);
    expect(field('ListingKey')?.isKey).toBe(true);
    expect(field('ListPrice')?.isKey).toBe(false);
    expect(requireModel(model, 'EntityEvent').keyFields).toEqual(['EntityEventSequence']);
  });

  it('detects an enumeration from a declared EnumType, single and collection', () => {
    expect(field('StandardStatus')?.enumeration).toEqual({
      kind: 'enumType',
      typeName: 'org.reso.metadata.enums.StandardStatus',
      isFlags: false
    });
    expect(field('Appliances')?.isCollection).toBe(true);
    expect(field('Appliances')?.enumeration?.kind).toBe('enumType');
    expect(field('Features')?.enumeration).toEqual({ kind: 'enumType', typeName: 'org.reso.metadata.enums.Features', isFlags: true });
  });

  it('detects an enumeration from the LookupName annotation on Edm.String, single and collection', () => {
    expect(field('City')?.enumeration).toEqual({ kind: 'lookupName', lookupName: 'City' });
    expect(field('Cooling')?.enumeration).toEqual({ kind: 'lookupName', lookupName: 'Cooling' });
    expect(field('Cooling')?.isCollection).toBe(true);
  });

  it('never treats a plain string, a number or a structured type as an enumeration', () => {
    expect(field('PublicRemarks')?.enumeration).toBeUndefined();
    expect(field('BedroomsTotal')?.enumeration).toBeUndefined();
    expect(field('Location')?.enumeration).toBeUndefined();
    expect(field('Location')?.typeKind).toBe('structured');
    expect(field('Location')?.structuredModel).toBe('GeoPoint');
  });

  it('records an undeclared type instead of guessing', () => {
    expect(field('Mystery')?.typeKind).toBe('undeclared');
    expect(field('Mystery')?.enumeration).toBeUndefined();
    expect(model.undeclaredTypes).toEqual([{ model: 'Property', field: 'Mystery', type: 'vendor.types.Mystery' }]);
  });

  it('keeps each navigation property by its own name, even when two reach one model', () => {
    expect(property.navigationOrder).toEqual(['ListAgent', 'BuyerAgent', 'Media']);
    expect(property.navigations.get('ListAgent')).toMatchObject({ targetModel: 'Member', isCollection: false });
    expect(property.navigations.get('BuyerAgent')).toMatchObject({ targetModel: 'Member', isCollection: false });
    expect(property.navigations.get('Media')).toMatchObject({ targetModel: 'Media', isCollection: true });
  });

  it('keeps facets and nullability', () => {
    expect(field('ListPrice')).toMatchObject({ precision: 14, scale: 2, nullable: true });
    expect(field('ListingKey')).toMatchObject({ maxLength: 255, nullable: false });
  });

  it('indexes declared EnumTypes with their members', () => {
    const features = model.enumerations.get('org.reso.metadata.enums.Features');
    expect(features?.isFlags).toBe(true);
    expect(features?.members.map(member => member.name)).toEqual(['Pool', 'Spa']);
  });

  it('names a missing model and what is declared', () => {
    expect(() => requireModel(model, 'Office')).toThrow(/does not declare 'Office'/);
  });
});

/**
 * The reference server's metadata, served both ways the Data Dictionary allows: as OData EnumTypes and as
 * Edm.String fields with the LookupName annotation. Whichever way it is served, the same fields are enumerations.
 */
describe('buildModel on the reference server metadata, in both enumeration modes', () => {
  const serverMetadataPath = referenceServerFile('server-metadata.json');
  const metadata = JSON.parse(readFileSync(serverMetadataPath, 'utf8')) as ResoMetadata;
  const resources = ['Property', 'Member', 'Office', 'Media'];
  const enumerated = (xml: string): ReadonlySet<string> => {
    const built = buildModel(xml);
    return new Set(
      resources.flatMap(name =>
        [...requireModel(built, name).fields.values()].filter(f => f.enumeration !== undefined).map(f => `${name}.${f.name}`)
      )
    );
  };

  const asEnumTypes = generateEdmx(metadata, resources, 'enum-type');
  const asLookupStrings = generateEdmx(metadata, resources, 'string');

  it('finds every lookup field as an enumeration when served as Edm.String with LookupName', () => {
    expect(enumerated(asLookupStrings).size).toBeGreaterThan(200);
    expect(buildModel(asLookupStrings).undeclaredTypes).toEqual([]);
  });

  /**
   * Served as EnumTypes, the reference server uses some EnumTypes it does not declare (#506): a lookup with no values
   * gets no EnumType element. The engine does not guess those to be enumerations; it reports them as undeclared. Every
   * field is accounted for: enumerated where the type is declared, undeclared where it is not, and the two together are
   * exactly the lookup fields. When #506 declares them, `undeclaredTypes` here becomes empty and this test is updated.
   */
  it('reports the EnumTypes the reference server does not declare instead of guessing (#506)', () => {
    const built = buildModel(asEnumTypes);
    const undeclared = new Set(built.undeclaredTypes.filter(u => resources.includes(u.model)).map(u => `${u.model}.${u.field}`));
    const declared = enumerated(asEnumTypes);
    expect([...declared].filter(name => undeclared.has(name))).toEqual([]);
    expect([...new Set([...declared, ...undeclared])].sort()).toEqual([...enumerated(asLookupStrings)].sort());
    expect(built.undeclaredTypes.every(u => u.type.startsWith('org.reso.metadata.enums.'))).toBe(true);
  });

  it('marks a known enumerated field and a known free-text field correctly', () => {
    const property = requireModel(buildModel(asEnumTypes), 'Property');
    expect(property.fields.get('StandardStatus')?.enumeration?.kind).toBe('enumType');
    expect(property.fields.get('PublicRemarks')?.enumeration).toBeUndefined();
    const fromStrings = requireModel(buildModel(asLookupStrings), 'Property');
    expect(fromStrings.fields.get('StandardStatus')?.enumeration).toEqual({ kind: 'lookupName', lookupName: 'StandardStatus' });
  });
});
