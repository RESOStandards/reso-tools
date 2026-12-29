import { describe, expect, it } from 'vitest';
import { parseCsdlXml, resourceKey } from '../src/index.js';

const NS = 'org.reso.metadata';
const ENUMS = 'org.reso.metadata.enums';

/** A metadata document with an entity container, as a server serves it. */
const edmx = (types: string, sets: string, enums = ''): string => `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices>
<Schema Namespace="${NS}" Alias="WEBAPI" xmlns="http://docs.oasis-open.org/odata/ns/edm">
  ${types}
  <EntityContainer Name="Default">${sets}</EntityContainer>
</Schema>
<Schema Namespace="${ENUMS}" xmlns="http://docs.oasis-open.org/odata/ns/edm">${enums}</Schema>
</edmx:DataServices></edmx:Edmx>`;

const RESO = parseCsdlXml(
  edmx(
    `<EntityType Name="Property"><Key><PropertyRef Name="ListingKey"/></Key><Property Name="ListingKey" Type="Edm.String"/></EntityType>
     <EntityType Name="EntityEvent"><Key><PropertyRef Name="EntityEventSequence"/></Key>
       <Property Name="EntityEventSequence" Type="Edm.Int64" Nullable="false"/><Property Name="ResourceName" Type="Edm.String"/></EntityType>`,
    `<EntitySet Name="Property" EntityType="${NS}.Property"/><EntitySet Name="EntityEvent" EntityType="WEBAPI.EntityEvent"/>`
  )
);

describe('resourceKey', () => {
  it('gives a numeric key its Edm type, through an alias-spelled entity set', () => {
    expect(resourceKey(RESO, 'EntityEvent')).toEqual({
      entityType: 'EntityEvent',
      properties: [{ name: 'EntityEventSequence', type: 'Edm.Int64' }]
    });
  });

  it('gives a string key Edm.String', () => {
    expect(resourceKey(RESO, 'Property')?.properties).toEqual([{ name: 'ListingKey', type: 'Edm.String' }]);
  });

  it('is undefined for a resource the metadata does not have', () => {
    expect(resourceKey(RESO, 'Teams')).toBeUndefined();
  });

  it('follows an entity set to a type with another name', () => {
    const schema = parseCsdlXml(
      edmx(
        `<EntityType Name="Event"><Key><PropertyRef Name="Seq"/></Key><Property Name="Seq" Type="Edm.Int32"/></EntityType>`,
        `<EntitySet Name="Events" EntityType="${NS}.Event"/>`
      )
    );
    expect(resourceKey(schema, 'Events')?.properties).toEqual([{ name: 'Seq', type: 'Edm.Int32' }]);
  });

  it('takes the key and its property from a base type', () => {
    const schema = parseCsdlXml(
      edmx(
        `<EntityType Name="Base" Abstract="true"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.Int64"/></EntityType>
         <EntityType Name="Derived" BaseType="${NS}.Base"><Property Name="Name" Type="Edm.String"/></EntityType>`,
        `<EntitySet Name="Derived" EntityType="${NS}.Derived"/>`
      )
    );
    expect(resourceKey(schema, 'Derived')).toEqual({ entityType: 'Base', properties: [{ name: 'Id', type: 'Edm.Int64' }] });
  });

  it('ends a base type cycle instead of looping', () => {
    const schema = parseCsdlXml(
      edmx(
        `<EntityType Name="A" BaseType="${NS}.B"><Property Name="X" Type="Edm.String"/></EntityType>
         <EntityType Name="B" BaseType="${NS}.A"><Property Name="Y" Type="Edm.String"/></EntityType>`,
        `<EntitySet Name="A" EntityType="${NS}.A"/>`
      )
    );
    expect(resourceKey(schema, 'A')).toBeUndefined();
  });

  it('lists every property of a compound key in order', () => {
    const schema = parseCsdlXml(
      edmx(
        `<EntityType Name="Pair"><Key><PropertyRef Name="Left"/><PropertyRef Name="Right"/></Key>
           <Property Name="Left" Type="Edm.String"/><Property Name="Right" Type="Edm.Int32"/></EntityType>`,
        `<EntitySet Name="Pair" EntityType="${NS}.Pair"/>`
      )
    );
    expect(resourceKey(schema, 'Pair')?.properties).toEqual([
      { name: 'Left', type: 'Edm.String' },
      { name: 'Right', type: 'Edm.Int32' }
    ]);
  });

  it('keeps a declared enumeration and leaves an undeclared or missing type unknown', () => {
    const schema = parseCsdlXml(
      edmx(
        `<EntityType Name="ByStatus"><Key><PropertyRef Name="Status"/></Key><Property Name="Status" Type="${ENUMS}.StandardStatus"/></EntityType>
         <EntityType Name="ByAlias"><Key><PropertyRef Name="Code"/></Key><Property Name="Code" Type="${NS}.CodeType"/></EntityType>
         <EntityType Name="Undeclared"><Key><PropertyRef Name="Missing"/></Key><Property Name="Other" Type="Edm.String"/></EntityType>`,
        `<EntitySet Name="ByStatus" EntityType="${NS}.ByStatus"/><EntitySet Name="ByAlias" EntityType="${NS}.ByAlias"/>
         <EntitySet Name="Undeclared" EntityType="${NS}.Undeclared"/>`,
        `<EnumType Name="StandardStatus"><Member Name="Active" Value="0"/></EnumType>`
      )
    );
    expect(resourceKey(schema, 'ByStatus')?.properties).toEqual([{ name: 'Status', type: `${ENUMS}.StandardStatus` }]);
    expect(resourceKey(schema, 'ByAlias')?.properties).toEqual([{ name: 'Code', type: undefined }]);
    expect(resourceKey(schema, 'Undeclared')?.properties).toEqual([{ name: 'Missing', type: undefined }]);
  });

  it('uses an entity type of that name when there is no entity container', () => {
    const schema = parseCsdlXml(`<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices>
<Schema Namespace="${NS}" xmlns="http://docs.oasis-open.org/odata/ns/edm">
  <EntityType Name="EntityEvent"><Key><PropertyRef Name="EntityEventSequence"/></Key><Property Name="EntityEventSequence" Type="Edm.Int64"/></EntityType>
</Schema></edmx:DataServices></edmx:Edmx>`);
    expect(resourceKey(schema, 'EntityEvent')?.properties).toEqual([{ name: 'EntityEventSequence', type: 'Edm.Int64' }]);
  });
});
