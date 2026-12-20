/**
 * `data-availability-report.json` (before DD 2.2) → `Availability.json`, `PostalCodes.json` and `RequestSummary.json`.
 *
 * What the earlier producer counted (reso-certification `src/legacy/lib/replication/utils.js`):
 * - Records are deduplicated by a hash of the model, the parent model and the record. A field's `frequency` and its
 *   model's `numUniqueRecordsFetched` are both incremented only for a record not seen before, so the second is the
 *   denominator of the first. The converter checks that on every row instead of assuming it.
 * - A value counted when it was truthy, so `false`, `0` and `""` counted as absent. The converted file says so in
 *   `CountRule`.
 * - A field got a row only when some sampled record carried its key. The converter adds an explicit zero for every
 *   other declared field of a sampled model, so a missing row only ever means "not sampled".
 * - Expanded records were counted by parent model, not by navigation field.
 */

import { fieldKey } from '../format/keys.js';
import {
  type AvailabilityFile,
  COUNT_RULES,
  type ConversionCheck,
  type FieldCountRecord,
  type FieldRecord,
  type ModelRecord,
  type PopulationRecord,
  type PostalCodeRecord,
  type RequestSummaryRecord,
  type SampleOrigin
} from '../format/types.js';
import type { LegacyAvailabilityReport, LegacyResourceStats } from './legacy-types.js';

export interface AvailabilityConversion {
  readonly availability: AvailabilityFile;
  readonly postalCodes: ReadonlyArray<PostalCodeRecord>;
  readonly requestSummary: ReadonlyArray<RequestSummaryRecord>;
  readonly checks: ReadonlyArray<ConversionCheck>;
  readonly notes: ReadonlyArray<string>;
}

const lastSegment = (qualified: string): string => qualified.split('.').pop() ?? qualified;

/** The key of a model under one origin: `Model` or `Model<Parent`. */
const originKey = (model: string, parent: string | undefined): string => (parent ? `${model}<${parent}` : model);

/**
 * Resolve which navigation field an expansion came through. Only when the parent model has exactly one navigation to
 * the child model is the answer known; otherwise the field is left out, never guessed.
 */
const resolveParentField = (
  childModel: string,
  parentModel: string,
  fields: ReadonlyArray<FieldRecord>,
  modelKeyByTypeName: ReadonlyMap<string, string>
): string | undefined => {
  const candidates = fields.filter(
    f =>
      f.ModelKey === parentModel &&
      f.ExpandableYN &&
      (modelKeyByTypeName.get(f.Type) ?? modelKeyByTypeName.get(lastSegment(f.Type)) ?? lastSegment(f.Type)) === childModel
  );
  return candidates.length === 1 ? candidates[0].FieldKey : undefined;
};

const origin = (
  parent: string | undefined,
  child: string,
  fields: ReadonlyArray<FieldRecord>,
  modelKeyByTypeName: ReadonlyMap<string, string>
): SampleOrigin => {
  if (!parent) return {};
  const parentField = resolveParentField(child, parent, fields, modelKeyByTypeName);
  return { ParentModelKey: parent, ...(parentField ? { ParentFieldKey: parentField } : {}) };
};

const populationOf = (stats: LegacyResourceStats, sampleOrigin: SampleOrigin, topLevel: boolean): PopulationRecord => ({
  ModelKey: stats.resourceName,
  ...sampleOrigin,
  Records: stats.numUniqueRecordsFetched ?? 0,
  ...(topLevel && stats.recordCount !== undefined ? { ServerCount: stats.recordCount } : {}),
  ...(stats.dateField !== undefined ? { DateField: stats.dateField } : {}),
  ...(stats.dateLow !== undefined ? { DateLow: stats.dateLow } : {}),
  ...(stats.dateHigh !== undefined ? { DateHigh: stats.dateHigh } : {})
});

const requestSummaryOf = (stats: LegacyResourceStats, sampleOrigin: SampleOrigin, topLevel: boolean): RequestSummaryRecord => ({
  ModelKey: stats.resourceName,
  ...sampleOrigin,
  Requests: stats.numSamples ?? 0,
  ...(stats.pageSize !== undefined ? { PageSize: stats.pageSize } : {}),
  RecordsFetched: (topLevel ? stats.numRecordsFetched : stats.numExpandedRecordsFetched) ?? 0,
  ...(stats.averageResponseTimeMs !== undefined ? { MeanResponseMs: stats.averageResponseTimeMs } : {}),
  ...(stats.medianResponseTimeMs !== undefined ? { MedianResponseMs: stats.medianResponseTimeMs } : {}),
  ...(stats.stdDevResponseTimeMs !== undefined ? { StdDevResponseMs: stats.stdDevResponseTimeMs } : {}),
  ...(stats.averageResponseBytes !== undefined ? { MeanResponseBytes: stats.averageResponseBytes } : {}),
  ...(stats.medianResponseBytes !== undefined ? { MedianResponseBytes: stats.medianResponseBytes } : {})
});

/**
 * Convert one legacy availability report, given the run's converted metadata.
 */
export const convertAvailability = (
  legacy: LegacyAvailabilityReport,
  models: ReadonlyArray<ModelRecord>,
  fields: ReadonlyArray<FieldRecord>
): AvailabilityConversion => {
  const modelKeyByTypeName: ReadonlyMap<string, string> = new Map(
    models.flatMap(m => [
      [m.TypeName, m.ModelKey],
      [lastSegment(m.TypeName), m.ModelKey]
    ])
  );

  const sampled = (legacy.resources ?? []).flatMap(top => [
    { stats: top, parent: undefined, topLevel: true },
    ...(top.expansions ?? []).map(exp => ({ stats: exp, parent: top.resourceName, topLevel: false }))
  ]);

  const withOrigin = sampled.map(s => ({
    ...s,
    key: originKey(s.stats.resourceName, s.parent),
    origin: origin(s.parent, s.stats.resourceName, fields, modelKeyByTypeName)
  }));

  const populations = withOrigin.map(s => populationOf(s.stats, s.origin, s.topLevel));
  const requestSummary = withOrigin.map(s => requestSummaryOf(s.stats, s.origin, s.topLevel));
  const postalCodes: ReadonlyArray<PostalCodeRecord> = withOrigin
    .filter(s => (s.stats.postalCodes?.length ?? 0) > 0)
    .map(s => ({ ModelKey: s.stats.resourceName, ...s.origin, PostalCodes: s.stats.postalCodes ?? [] }));

  const populationByKey = new Map(withOrigin.map((s, i) => [s.key, { origin: s.origin, records: populations[i].Records }]));

  // Counts as the producer wrote them, keyed by origin and field.
  const frequencyByKey = new Map((legacy.fields ?? []).map(f => [`${originKey(f.resourceName, f.parentResourceName)}|${f.fieldName}`, f]));
  const valuesByKey: ReadonlyMap<string, Readonly<Record<string, number>>> = (legacy.lookupValues ?? []).reduce((acc, v) => {
    const key = `${originKey(v.resourceName, v.parentResourceName)}|${v.fieldName}`;
    const values = acc.get(key) ?? {};
    const value = String(v.lookupValue);
    values[value] = (values[value] ?? 0) + (v.frequency ?? 0);
    acc.set(key, values);
    return acc;
  }, new Map<string, Record<string, number>>());

  const declaredByModel: ReadonlyMap<string, ReadonlyArray<string>> = fields
    .filter(f => !f.ExpandableYN)
    .reduce((acc, f) => {
      const names = acc.get(f.ModelKey) ?? [];
      names.push(f.FieldName);
      return acc.set(f.ModelKey, names);
    }, new Map<string, string[]>());

  // Every declared field of every sampled model and origin, plus any field the producer counted that the metadata
  // does not declare.
  const rowKeys = [
    ...withOrigin.flatMap(s => (declaredByModel.get(s.stats.resourceName) ?? []).map(name => `${s.key}|${name}`)),
    ...frequencyByKey.keys(),
    ...valuesByKey.keys()
  ];
  const rowKeySet: ReadonlySet<string> = new Set(rowKeys);
  const uniqueRowKeys = [...rowKeySet];

  const declared = new Set(fields.map(f => f.FieldKey));
  const fieldRows: ReadonlyArray<FieldCountRecord> = uniqueRowKeys.map(rowKey => {
    const [modelOrigin, fieldName] = rowKey.split('|');
    const [model, parent] = modelOrigin.split('<');
    const population = populationByKey.get(modelOrigin);
    const sampleOrigin = population?.origin ?? (parent ? { ParentModelKey: parent } : {});
    const key = fieldKey(model, fieldName);
    const values = valuesByKey.get(rowKey);
    return {
      FieldKey: key,
      ...sampleOrigin,
      Records: frequencyByKey.get(rowKey)?.frequency ?? 0,
      ...(values ? { Values: values } : {}),
      ...(declared.has(key) ? {} : { DeclaredYN: false })
    };
  });

  const overPopulation = fieldRows.filter(row => {
    const [model] = row.FieldKey.split('.');
    const records = populationByKey.get(originKey(model, row.ParentModelKey))?.records;
    return records !== undefined && row.Records > records;
  });
  const withoutPopulation = uniqueRowKeys.filter(k => !populationByKey.has(k.split('|')[0]));
  const undeclared = fieldRows.filter(r => r.DeclaredYN === false);
  const merged = withOrigin.filter(s => s.parent && s.origin.ParentFieldKey === undefined);

  const checks: ReadonlyArray<ConversionCheck> = [
    {
      Name: 'Field counts within their population',
      Passed: overPopulation.length === 0,
      Detail:
        overPopulation.length === 0
          ? `${fieldRows.length} field rows, none above the distinct records sampled`
          : `${overPopulation.length} of ${fieldRows.length} rows above their population, e.g. ${overPopulation
              .slice(0, 3)
              .map(r => `${r.FieldKey}${r.ParentModelKey ? `<${r.ParentModelKey}` : ''}`)
              .join(', ')}`
    },
    {
      Name: 'Every counted field has a population',
      Passed: withoutPopulation.length === 0,
      Detail: withoutPopulation.length === 0 ? 'yes' : `${withoutPopulation.length} rows without one`
    },
    {
      Name: 'Every legacy row carried over',
      Passed: [...frequencyByKey.keys(), ...valuesByKey.keys()].every(k => rowKeySet.has(k)),
      Detail: `${legacy.fields?.length ?? 0} field rows and ${legacy.lookupValues?.length ?? 0} value rows read`
    }
  ];

  const notes = [
    'Counted before DD 2.2: a value counted only when it was truthy, so false, 0 and empty strings counted as absent.',
    ...(merged.length > 0
      ? [
          `Expansions counted by parent model, not navigation field: ${merged
            .map(s => `${s.stats.resourceName} under ${s.parent}`)
            .join(', ')}. Their rows carry ParentModelKey only.`
        ]
      : []),
    ...(undeclared.length > 0 ? [`${undeclared.length} counted fields are not in the metadata; their rows carry DeclaredYN false.`] : [])
  ];

  return {
    availability: { CountRule: COUNT_RULES.truthy, Populations: populations, Fields: fieldRows },
    postalCodes,
    requestSummary,
    checks,
    notes
  };
};
