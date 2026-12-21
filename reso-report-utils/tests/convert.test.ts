import { describe, expect, it } from 'vitest';
import { convertMetadata } from '../src/convert/metadata.js';
import { convertRun } from '../src/convert/run.js';
import type { AvailabilityFile, FieldRecord, LookupRecord, ModelRecord, RcfDocument, RunManifest } from '../src/format/types.js';
import { AVAILABILITY_REPORT, METADATA_REPORT, METADATA_XML, REPORT, RUN_PATH, runFiles } from './fixtures.js';

const parse = <T>(files: ReadonlyMap<string, string>, name: string): T => {
  const text = files.get(name);
  if (text === undefined) throw new Error(`missing ${name}`);
  return JSON.parse(text) as T;
};

const converted = convertRun(RUN_PATH, runFiles());
const manifest = parse<RunManifest>(converted.files, 'Run.json');
const models = parse<RcfDocument<ModelRecord>>(converted.files, 'Models.json').value;
const fields = parse<RcfDocument<FieldRecord>>(converted.files, 'Fields.json').value;
const lookups = parse<RcfDocument<LookupRecord>>(converted.files, 'Lookups.json').value;
const availability = parse<AvailabilityFile>(converted.files, 'Availability.json');

const field = (key: string): FieldRecord | undefined => fields.find(f => f.FieldKey === key);
const lookup = (key: string): LookupRecord | undefined => lookups.find(l => l.LookupKey === key);
const check = (name: string) => manifest.Conversion?.Checks.find(c => c.Name === name);

describe('the run manifest', () => {
  it('names the run from its path', () => {
    expect(manifest).toMatchObject({
      RunKey: RUN_PATH,
      Environment: 'production',
      Endorsement: 'Data Dictionary',
      Version: '2.1',
      ProviderUoi: 'Tprovider',
      ProviderUsi: 'sys1',
      RecipientUoi: 'Mrecipient',
      RunId: 'run-1',
      Outcome: 'passed'
    });
  });

  it('keeps metadata.xml, postal codes and timings private and publishes the metadata and availability', () => {
    const access = Object.fromEntries(manifest.Files.map(f => [f.Name, f.Access]));
    expect(access).toMatchObject({
      'Models.json': 'Public',
      'Fields.json': 'Public',
      'Lookups.json': 'Public',
      'Availability.json': 'Public',
      'report.json': 'Public',
      'metadata.xml': 'Parties',
      'PostalCodes.json': 'Parties',
      'RequestSummary.json': 'Parties'
    });
  });

  it('makes every file of a failed run private', () => {
    const failed = convertRun(RUN_PATH, runFiles({ 'report.json': { ...REPORT, outcome: 'failed' } }));
    expect(failed.manifest.Files.every(f => f.Access === 'Parties')).toBe(true);
  });

  it('records a hash and size for every file it writes', () => {
    const wrong = manifest.Files.filter(
      f => !/^[0-9a-f]{64}$/.test(f.Sha256) || f.Bytes !== Buffer.byteLength(converted.files.get(f.Name) ?? '')
    );
    expect(wrong).toEqual([]);
  });
});

describe('the metadata files', () => {
  it('has one model per resource and one shape per complex type', () => {
    expect(models.map(m => [m.ModelKey, m.ModelType])).toEqual([
      ['Property', 'Resource'],
      ['Member', 'Resource'],
      ['Media', 'Resource'],
      ['Geo', 'Shape']
    ]);
  });

  it('keeps the declared type, not the lookup name, for a string enumeration', () => {
    expect(field('Property.AreaSource')).toMatchObject({ Type: 'Edm.String', LookupName: 'AreaSource', Length: 50 });
  });

  it('turns annotations into properties', () => {
    expect(field('Property.AreaSource')?.Definition).toBe('Where the area came from.');
  });

  it('names an EnumType field’s lookup by the qualified type', () => {
    expect(field('Property.StandardStatus')).toMatchObject({
      Type: 'org.reso.metadata.enums.StandardStatus',
      LookupName: 'org.reso.metadata.enums.StandardStatus'
    });
  });

  it('marks a flags enumeration as holding several values', () => {
    expect(field('Property.Appliances')).toMatchObject({
      Type: 'org.reso.metadata.enums.Appliances',
      CollectionYN: true,
      LookupName: 'org.reso.metadata.enums.Appliances'
    });
    expect(field('Property.StandardStatus')?.CollectionYN).toBe(false);
  });

  it('marks a flags enumeration from metadata-report.json when the XML cannot be read', () => {
    const fallback = convertMetadata(undefined, METADATA_REPORT);
    const appliances = fallback.files.fields.value.find(f => f.FieldKey === 'Property.Appliances');
    expect(fallback.source).toBe('metadata-report.json');
    expect(appliances?.CollectionYN).toBe(true);
  });

  it('marks a string enumeration that holds several values, the form DD 3.0 keeps', () => {
    const xml = METADATA_XML.replace(
      '<Property Name="AreaSource" Type="Edm.String" MaxLength="50">',
      '<Property Name="AreaSource" Type="Collection(Edm.String)" MaxLength="50">'
    );
    expect(xml).not.toBe(METADATA_XML);
    const areaSource = convertMetadata(xml, METADATA_REPORT).files.fields.value.find(f => f.FieldKey === 'Property.AreaSource');
    expect(areaSource).toMatchObject({ Type: 'Edm.String', LookupName: 'AreaSource', CollectionYN: true, ExpandableYN: false });
  });

  it('marks every field of a compound key (RCP-42)', () => {
    expect(fields.filter(f => f.ModelKey === 'Media' && f.PrimaryKeyYN).map(f => f.FieldName)).toEqual(['MediaKey', 'ResourceRecordKey']);
  });

  it('describes navigations with their target type', () => {
    expect(field('Property.Media')).toMatchObject({ Type: 'org.reso.metadata.Media', CollectionYN: true, ExpandableYN: true });
  });

  it('has no LookupName on a field that is not an enumeration', () => {
    expect(field('Property.ListPrice')?.LookupName).toBeUndefined();
  });

  it('lists each lookup value once, however many fields share it', () => {
    expect(lookups.filter(l => l.LookupKey === 'org.reso.metadata.enums.StandardStatus:Active')).toHaveLength(1);
  });

  it('keeps a Lookup Resource value filed under an EnumType name the EnumType does not declare', () => {
    expect(lookup('org.reso.metadata.enums.StandardStatus:Coming Soon')).toBeDefined();
  });

  it('merges a repeated value with its annotated copy', () => {
    expect(lookup('AreaSource:Plans')).toMatchObject({ LegacyODataValue: 'Plans', StandardLookupValue: 'Plans' });
  });
});

describe('the availability file', () => {
  it('says what counted as a value', () => {
    expect(availability.CountRule).toBe('truthy');
  });

  it('keeps the distinct records sampled as the population and the server total beside it', () => {
    expect(availability.Populations[0]).toMatchObject({ ModelKey: 'Property', Records: 10, ServerCount: 1000 });
  });

  it('writes an explicit zero for a declared field no sampled record had', () => {
    expect(availability.Fields.find(f => f.FieldKey === 'Property.LocalThing' && !f.ParentModelKey)?.Records).toBe(0);
  });

  it('keeps a counted field the metadata does not declare, and says so', () => {
    expect(availability.Fields.find(f => f.FieldKey === 'Property.Undeclared')).toMatchObject({ Records: 1, DeclaredYN: false });
  });

  it('keeps served values outside the lookup', () => {
    expect(availability.Fields.find(f => f.FieldKey === 'Property.AreaSource')?.Values).toEqual({ Plans: 2, Guess: 1 });
  });

  it('leaves ParentFieldKey out when two navigations lead to the expanded model', () => {
    const member = availability.Populations.find(p => p.ModelKey === 'Member');
    expect(member).toMatchObject({ ParentModelKey: 'Property', Records: 4 });
    expect(member?.ParentFieldKey).toBeUndefined();
  });

  it('names the navigation when only one leads to the expanded model', () => {
    const only = convertRun(
      RUN_PATH,
      runFiles({
        'metadata.xml': runFiles()
          .get('metadata.xml')
          ?.replace('<NavigationProperty Name="BuyerAgent" Type="org.reso.metadata.Member"/>', '')
      })
    );
    const file = JSON.parse(only.files.get('Availability.json') ?? '{}') as AvailabilityFile;
    expect(file.Populations.find(p => p.ModelKey === 'Member')?.ParentFieldKey).toBe('Property.ListAgent');
  });

  it('moves postal codes to their own private file', () => {
    expect(converted.files.get('Availability.json')).not.toContain('00000');
    expect(JSON.parse(converted.files.get('PostalCodes.json') ?? '[]')).toEqual([{ ModelKey: 'Property', PostalCodes: ['00000'] }]);
  });
});

describe('the checks', () => {
  it('pass on consistent files', () => {
    expect(manifest.Conversion?.Checks.filter(c => !c.Passed)).toEqual([]);
  });

  it('catch a field counted in more records than were sampled', () => {
    const bad = convertRun(
      RUN_PATH,
      runFiles({
        'data-availability-report.json': {
          ...AVAILABILITY_REPORT,
          fields: [{ resourceName: 'Property', fieldName: 'ListingKey', frequency: 11 }]
        }
      })
    );
    expect(bad.manifest.Conversion?.Checks.find(c => c.Name === 'Field counts within their population')?.Passed).toBe(false);
  });

  it('catch an EnumType value missing from the report', () => {
    const bad = convertRun(
      RUN_PATH,
      runFiles({ 'metadata-report.json': { ...METADATA_REPORT, lookups: METADATA_REPORT.lookups.filter(l => l.lookupValue !== 'Closed') } })
    );
    expect(bad.manifest.Conversion?.Checks.find(c => c.Name.startsWith('Every EnumType value'))?.Passed).toBe(false);
  });

  it('catch repeated lookup values that disagree', () => {
    const bad = convertRun(
      RUN_PATH,
      runFiles({
        'metadata-report.json': {
          ...METADATA_REPORT,
          lookups: [
            ...METADATA_REPORT.lookups,
            {
              lookupName: 'AreaSource',
              lookupValue: 'Plans',
              annotations: [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: 'Other' }]
            }
          ]
        }
      })
    );
    expect(bad.manifest.Conversion?.Checks.find(c => c.Name === 'Repeated lookup values agree')?.Passed).toBe(false);
  });

  it('report which merged expansions lost their navigation field', () => {
    expect(manifest.Conversion?.Notes.some(n => n.includes('Member under Property'))).toBe(true);
    expect(check('Every legacy row carried over')?.Passed).toBe(true);
  });

  it('fall back to the report when the XML does not parse, and say so', () => {
    const fallback = convertRun(RUN_PATH, runFiles({ 'metadata.xml': '<not xml' }));
    expect(fallback.manifest.Conversion?.Notes.some(n => n.includes('did not parse'))).toBe(true);
    expect(fallback.files.has('Fields.json')).toBe(true);
  });
});
