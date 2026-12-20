/**
 * One run's rollup, computed once at ingest.
 *
 * - The summary: the counts the endorsements list shows and searches by. The same numbers go on the Endorsement record
 *   (flat, so OData `$filter` can use them) and in the report's summary document.
 * - Field rows and value rows: the run's availability joined with its metadata and the reference classification, one
 *   row per sampled field and origin, and one per served value. They feed the report pages and the market rollups.
 *
 * Every output carries the reference version it was classified against and the ETL version that computed it.
 */

import type { AvailabilityFile, FieldRecord, MetadataFiles, RunManifest, SampleOrigin } from '../format/types.js';
import { MODEL_TYPES } from '../format/types.js';
import type { Reference } from '../reference/from-legacy-reference.js';
import { VERSION } from '../version.js';
import { classify } from './classify.js';

/** Identifies the run and how the rollup was made; on every output. */
export interface RollupStamp {
  readonly RunKey: string;
  readonly Endorsement: string;
  readonly Version: string;
  readonly ProviderUoi: string;
  readonly ProviderUsi: string;
  readonly RecipientUoi: string;
  readonly GeneratedOn?: string;
  readonly ReferenceVersion: string;
  readonly EtlVersion: string;
}

export interface ReportSummary extends RollupStamp {
  readonly Outcome?: string;
  readonly StandardModelCount: number;
  readonly LocalModelCount: number;
  readonly ShapeCount: number;
  readonly StandardFieldCount: number;
  readonly LocalFieldCount: number;
  readonly StandardLookupCount: number;
  readonly LocalLookupCount: number;
  readonly IdxFieldCount: number;
  readonly IdxFieldTotal: number;
  /** Availability, top-level requests only. Absent for a run with no availability. */
  readonly SampledRecordCount?: number;
  readonly StandardFieldsWithDataCount?: number;
  readonly LocalFieldsWithDataCount?: number;
  readonly IdxFieldsWithDataCount?: number;
  readonly Populations?: ReadonlyArray<{ readonly ModelKey: string; readonly Records: number; readonly ServerCount?: number }>;
}

export interface FieldRow extends RollupStamp, SampleOrigin {
  readonly FieldKey: string;
  readonly ModelKey: string;
  readonly FieldName: string;
  readonly Standard: boolean;
  readonly Idx: boolean;
  readonly Declared: boolean;
  readonly Type?: string;
  readonly LookupName?: string;
  readonly Records: number;
  readonly Population: number;
  /** Records / Population: the share of sampled records with a value. */
  readonly Availability: number;
}

export interface ValueRow extends RollupStamp, SampleOrigin {
  readonly FieldKey: string;
  readonly ModelKey: string;
  readonly FieldName: string;
  readonly Value: string;
  /** The field is standard and the reference lookup accepts the value. */
  readonly Standard: boolean;
  readonly Records: number;
  readonly FieldRecords: number;
  readonly Population: number;
}

export interface ReportRollup {
  readonly summary: ReportSummary;
  readonly fieldRows: ReadonlyArray<FieldRow>;
  readonly valueRows: ReadonlyArray<ValueRow>;
}

const ratio = (numerator: number, denominator: number): number => (denominator > 0 ? Math.round((numerator / denominator) * 1e6) / 1e6 : 0);

const originKey = (model: string, origin: SampleOrigin): string => `${model}<${origin.ParentFieldKey ?? origin.ParentModelKey ?? ''}`;

export const rollupReport = (
  manifest: RunManifest,
  metadata: MetadataFiles,
  availability: AvailabilityFile | undefined,
  reference: Reference
): ReportRollup => {
  const stamp: RollupStamp = {
    RunKey: manifest.RunKey,
    Endorsement: manifest.Endorsement,
    Version: manifest.Version,
    ProviderUoi: manifest.ProviderUoi,
    ProviderUsi: manifest.ProviderUsi,
    RecipientUoi: manifest.RecipientUoi,
    ...(manifest.GeneratedOn !== undefined ? { GeneratedOn: manifest.GeneratedOn } : {}),
    ReferenceVersion: reference.version,
    EtlVersion: VERSION
  };
  const c = classify(metadata, reference);

  const resources = metadata.models.value.filter(m => m.ModelType === MODEL_TYPES.resource);
  const resourceKeys = new Set(resources.map(m => m.ModelKey));
  const resourceFields = metadata.fields.value.filter(f => resourceKeys.has(f.ModelKey));
  const fieldByKey = new Map<string, FieldRecord>(metadata.fields.value.map(f => [f.FieldKey, f]));
  const standardFields = resourceFields.filter(f => c.isStandardField(f.FieldKey));
  const standardLookups = metadata.lookups.value.filter(l => c.isStandardLookup(l.LookupKey));

  const populations = new Map((availability?.Populations ?? []).map(p => [originKey(p.ModelKey, p), p.Records]));

  const fieldRows: ReadonlyArray<FieldRow> = (availability?.Fields ?? []).map(row => {
    const [model, ...rest] = row.FieldKey.split('.');
    const fieldName = rest.join('.');
    const declared = fieldByKey.get(row.FieldKey);
    const population = populations.get(originKey(model, row)) ?? 0;
    return {
      ...stamp,
      FieldKey: row.FieldKey,
      ModelKey: model,
      FieldName: fieldName,
      ...(row.ParentModelKey !== undefined ? { ParentModelKey: row.ParentModelKey } : {}),
      ...(row.ParentFieldKey !== undefined ? { ParentFieldKey: row.ParentFieldKey } : {}),
      Standard: c.isStandardField(row.FieldKey),
      Idx: c.isIdxField(row.FieldKey),
      Declared: declared !== undefined,
      ...(declared ? { Type: declared.Type } : {}),
      ...(typeof declared?.LookupName === 'string' ? { LookupName: declared.LookupName } : {}),
      Records: row.Records,
      Population: population,
      Availability: ratio(row.Records, population)
    };
  });

  const valueRows: ReadonlyArray<ValueRow> = (availability?.Fields ?? []).flatMap((row, index) =>
    Object.entries(row.Values ?? {}).map(([value, records]) => ({
      ...stamp,
      FieldKey: row.FieldKey,
      ModelKey: fieldRows[index].ModelKey,
      FieldName: fieldRows[index].FieldName,
      ...(row.ParentModelKey !== undefined ? { ParentModelKey: row.ParentModelKey } : {}),
      ...(row.ParentFieldKey !== undefined ? { ParentFieldKey: row.ParentFieldKey } : {}),
      Value: value,
      Standard: c.isStandardValue(row.FieldKey, value),
      Records: records,
      FieldRecords: row.Records,
      Population: fieldRows[index].Population
    }))
  );

  const topLevelWithData = fieldRows.filter(r => r.ParentModelKey === undefined && r.Records > 0);
  const summary: ReportSummary = {
    ...stamp,
    ...(manifest.Outcome !== undefined ? { Outcome: manifest.Outcome } : {}),
    StandardModelCount: resources.filter(m => c.isStandardModel(m.ModelKey)).length,
    LocalModelCount: resources.filter(m => !c.isStandardModel(m.ModelKey)).length,
    ShapeCount: metadata.models.value.length - resources.length,
    StandardFieldCount: standardFields.length,
    LocalFieldCount: resourceFields.length - standardFields.length,
    StandardLookupCount: standardLookups.length,
    LocalLookupCount: metadata.lookups.value.length - standardLookups.length,
    IdxFieldCount: standardFields.filter(f => c.isIdxField(f.FieldKey)).length,
    IdxFieldTotal: c.idxFieldTotal,
    ...(availability
      ? {
          SampledRecordCount: availability.Populations.filter(p => p.ParentModelKey === undefined).reduce((n, p) => n + p.Records, 0),
          StandardFieldsWithDataCount: topLevelWithData.filter(r => r.Standard).length,
          LocalFieldsWithDataCount: topLevelWithData.filter(r => !r.Standard).length,
          IdxFieldsWithDataCount: topLevelWithData.filter(r => r.Idx).length,
          Populations: availability.Populations.filter(p => p.ParentModelKey === undefined).map(p => ({
            ModelKey: p.ModelKey,
            Records: p.Records,
            ...(p.ServerCount !== undefined ? { ServerCount: p.ServerCount } : {})
          }))
        }
      : {})
  };

  return { summary, fieldRows, valueRows };
};
