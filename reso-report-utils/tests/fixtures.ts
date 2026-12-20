/** Small run files in the shape the earlier producer wrote, for the converter tests. */

export const METADATA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0">
  <edmx:DataServices>
    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="org.reso.metadata">
      <EntityType Name="Property">
        <Key><PropertyRef Name="ListingKey"/></Key>
        <Property Name="ListingKey" Type="Edm.String" MaxLength="255" Nullable="false"/>
        <Property Name="ListPrice" Type="Edm.Decimal" Precision="14" Scale="2"/>
        <Property Name="StandardStatus" Type="org.reso.metadata.enums.StandardStatus"/>
        <Property Name="AreaSource" Type="Edm.String" MaxLength="50">
          <Annotation Term="RESO.OData.Metadata.LookupName" String="AreaSource"/>
          <Annotation Term="Core.Description" String="Where the area came from."/>
        </Property>
        <Property Name="LocalThing" Type="Edm.String"/>
        <Property Name="Appliances" Type="org.reso.metadata.enums.Appliances"/>
        <Property Name="Location" Type="org.reso.metadata.Geo"/>
        <NavigationProperty Name="ListAgent" Type="org.reso.metadata.Member"/>
        <NavigationProperty Name="BuyerAgent" Type="org.reso.metadata.Member"/>
        <NavigationProperty Name="Media" Type="Collection(org.reso.metadata.Media)"/>
      </EntityType>
      <EntityType Name="Member">
        <Key><PropertyRef Name="MemberKey"/></Key>
        <Property Name="MemberKey" Type="Edm.String"/>
        <Property Name="MemberFirstName" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Media">
        <Key><PropertyRef Name="MediaKey"/><PropertyRef Name="ResourceRecordKey"/></Key>
        <Property Name="MediaKey" Type="Edm.String"/>
        <Property Name="ResourceRecordKey" Type="Edm.String"/>
        <Property Name="MediaURL" Type="Edm.String"/>
      </EntityType>
      <ComplexType Name="Geo">
        <Property Name="Latitude" Type="Edm.Decimal"/>
      </ComplexType>
      <EntityContainer Name="Default">
        <EntitySet Name="Property" EntityType="org.reso.metadata.Property"/>
        <EntitySet Name="Member" EntityType="org.reso.metadata.Member"/>
        <EntitySet Name="Media" EntityType="org.reso.metadata.Media"/>
      </EntityContainer>
    </Schema>
    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="org.reso.metadata.enums">
      <EnumType Name="StandardStatus">
        <Member Name="Active"><Annotation Term="RESO.OData.Metadata.StandardName" String="Active"/></Member>
        <Member Name="Closed"><Annotation Term="RESO.OData.Metadata.StandardName" String="Closed"/></Member>
      </EnumType>
      <EnumType Name="Appliances" IsFlags="true">
        <Member Name="Dishwasher" Value="1"/>
        <Member Name="Oven" Value="2"/>
      </EnumType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

const lookupRow = (lookupName: string, lookupValue: string, annotations = true) => ({
  lookupName,
  lookupValue,
  type: 'Edm.String',
  ...(annotations
    ? {
        annotations: [
          { term: 'RESO.OData.Metadata.LegacyODataValue', value: lookupValue.replace(/\s/g, '') },
          { term: 'RESO.OData.Metadata.StandardName', value: lookupValue }
        ]
      }
    : {})
});

/** The final report: EnumType values repeated per field, Lookup Resource rows, one repeat without annotations. */
export const METADATA_REPORT = {
  description: 'RESO Data Dictionary Metadata Report',
  version: '2.1',
  resources: [{ resourceName: 'Property' }, { resourceName: 'Member' }, { resourceName: 'Media' }],
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String' },
    { resourceName: 'Property', fieldName: 'ListPrice', type: 'Edm.Decimal' },
    { resourceName: 'Property', fieldName: 'StandardStatus', type: 'org.reso.metadata.enums.StandardStatus' },
    { resourceName: 'Property', fieldName: 'AreaSource', type: 'AreaSource', isEnumeration: true },
    { resourceName: 'Property', fieldName: 'LocalThing', type: 'Edm.String' },
    {
      resourceName: 'Property',
      fieldName: 'Appliances',
      type: 'org.reso.metadata.enums.Appliances',
      isEnumeration: true,
      isFlags: true
    }
  ],
  lookups: [
    { lookupName: 'org.reso.metadata.enums.StandardStatus', lookupValue: 'Active', type: 'Edm.Int32' },
    { lookupName: 'org.reso.metadata.enums.StandardStatus', lookupValue: 'Closed', type: 'Edm.Int32' },
    { lookupName: 'org.reso.metadata.enums.StandardStatus', lookupValue: 'Active', type: 'Edm.Int32' },
    // A Lookup Resource value filed under the EnumType's name that the EnumType does not declare.
    { lookupName: 'org.reso.metadata.enums.StandardStatus', lookupValue: 'Coming Soon', type: 'Edm.String' },
    lookupRow('AreaSource', 'Appraiser'),
    lookupRow('AreaSource', 'Plans'),
    lookupRow('AreaSource', 'Plans', false),
    { lookupName: 'org.reso.metadata.enums.Appliances', lookupValue: 'Dishwasher', type: 'Edm.Int64' },
    { lookupName: 'org.reso.metadata.enums.Appliances', lookupValue: 'Oven', type: 'Edm.Int64' }
  ]
};

/** Availability as the earlier producer wrote it: Member is expanded through two navigations, so it merged them. */
export const AVAILABILITY_REPORT = {
  description: 'RESO Data Availability Report',
  version: '2.1',
  resources: [
    {
      resourceName: 'Property',
      dateField: 'ModificationTimestamp',
      numUniqueRecordsFetched: 10,
      recordCount: 1000,
      numRecordsFetched: 12,
      numSamples: 2,
      pageSize: 10,
      averageResponseTimeMs: 100,
      postalCodes: ['00000'],
      expansions: [{ resourceName: 'Member', numUniqueRecordsFetched: 4, numExpandedRecordsFetched: 20, numSamples: 2 }]
    }
  ],
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', frequency: 10 },
    { resourceName: 'Property', fieldName: 'StandardStatus', frequency: 9 },
    { resourceName: 'Property', fieldName: 'AreaSource', frequency: 3 },
    { resourceName: 'Property', fieldName: 'Undeclared', frequency: 1 },
    { resourceName: 'Member', fieldName: 'MemberFirstName', frequency: 4, parentResourceName: 'Property' }
  ],
  lookupValues: [
    { resourceName: 'Property', fieldName: 'StandardStatus', lookupValue: 'Active', frequency: 6 },
    { resourceName: 'Property', fieldName: 'StandardStatus', lookupValue: 'Closed', frequency: 3 },
    { resourceName: 'Property', fieldName: 'AreaSource', lookupValue: 'Plans', frequency: 2 },
    { resourceName: 'Property', fieldName: 'AreaSource', lookupValue: 'Guess', frequency: 1 }
  ]
};

export const REPORT = { description: 'Data Dictionary', version: '2.1', generatedOn: '2026-11-20T00:00:00.000Z', outcome: 'passed' };

/** A reference with Property.StandardStatus (IDX), Property.ListPrice (IDX), Property.AreaSource and Property.ListingKey. */
export const LEGACY_REFERENCE = {
  version: '2.1',
  // reso-common's dd-{version}.json lists resources as names, not objects.
  resources: ['Property', 'Member'],
  fields: [
    { resourceName: 'Property', fieldName: 'ListingKey', type: 'Edm.String' },
    { resourceName: 'Property', fieldName: 'ListPrice', type: 'Edm.Decimal', payloads: 'IDX' },
    {
      resourceName: 'Property',
      fieldName: 'StandardStatus',
      type: 'org.reso.metadata.enums.StandardStatus',
      isEnumeration: true,
      payloads: 'IDX,OM'
    },
    { resourceName: 'Property', fieldName: 'AreaSource', type: 'org.reso.metadata.enums.AreaSource', isEnumeration: true },
    { resourceName: 'Member', fieldName: 'MemberFirstName', type: 'Edm.String', payloads: 'IDX' }
  ],
  lookups: [
    {
      lookupName: 'org.reso.metadata.enums.StandardStatus',
      lookupValue: 'Active',
      annotations: [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: 'Active' }]
    },
    {
      lookupName: 'org.reso.metadata.enums.StandardStatus',
      lookupValue: 'Closed',
      annotations: [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: 'Closed' }]
    },
    {
      lookupName: 'org.reso.metadata.enums.AreaSource',
      lookupValue: 'Appraiser',
      annotations: [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: 'Appraiser' }]
    },
    {
      lookupName: 'org.reso.metadata.enums.AreaSource',
      lookupValue: 'Plans',
      annotations: [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: 'Plans' }]
    }
  ]
};

export const RUN_PATH = 'production/data-dictionary-2.1/Tprovider-sys1/Mrecipient/run-1';

export const runFiles = (overrides: Readonly<Record<string, unknown>> = {}): ReadonlyMap<string, string> =>
  new Map(
    Object.entries({
      'metadata.xml': METADATA_XML,
      'metadata-report.json': METADATA_REPORT,
      'data-availability-report.json': AVAILABILITY_REPORT,
      'report.json': REPORT,
      ...overrides
    }).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)])
  );
