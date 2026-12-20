/**
 * The market rollup: the industry figures a report is compared against, precomputed after every ingest and stored, so
 * nothing aggregates when a page is read.
 *
 * It is computed over the current reports of one endorsement version (the caller decides which reports are current)
 * and stamped with when it was computed, which reports it includes and the reference and ETL versions. Percentiles
 * are exact: computed from every report's value, never averaged from other summaries.
 *
 * Anonymity: a figure computed from fewer reports than `MINIMUM_COHORT` is withheld, so no figure describes one or two
 * providers.
 */

import { VERSION } from '../version.js';
import type { FieldRow, ReportSummary, ValueRow } from './report-rollup.js';

/** Proposed; to confirm. */
export const MINIMUM_COHORT = 5;

export interface Distribution {
  readonly Count: number;
  readonly Mean: number;
  readonly Min: number;
  readonly P25: number;
  readonly P50: number;
  readonly P75: number;
  readonly P90: number;
  readonly Max: number;
}

export interface MarketFieldFigure {
  readonly FieldKey: string;
  readonly Idx: boolean;
  /** Reports whose server declares the field. */
  readonly ReportsDeclaring: number;
  /** Reports with at least one sampled record that has a value. */
  readonly ReportsWithData: number;
  /** Availability across the reports that sampled the field. Withheld below the minimum cohort. */
  readonly Availability?: Distribution;
}

export interface MarketValueFigure {
  readonly FieldKey: string;
  readonly Value: string;
  /** Reports that served the value at least once. */
  readonly ReportsServing: number;
  /** The value's share of the field's records, across the reports that serve the field. */
  readonly Share?: Distribution;
}

export interface MarketRollup {
  readonly Endorsement: string;
  readonly Version: string;
  readonly ReferenceVersion: string;
  readonly EtlVersion: string;
  readonly AsOf: string;
  readonly MinimumCohort: number;
  readonly ReportCount: number;
  readonly RunKeys: ReadonlyArray<string>;
  /** Distributions of the report summary counts. */
  readonly Summary: Readonly<Record<string, Distribution>>;
  /** Standard fields, top-level requests only. */
  readonly Fields: ReadonlyArray<MarketFieldFigure>;
  /** Standard values of standard fields, top-level requests only. */
  readonly Values: ReadonlyArray<MarketValueFigure>;
}

/** Linear interpolation between closest ranks. */
const percentile = (sorted: ReadonlyArray<number>, p: number): number => {
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
};

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

export const distribution = (values: ReadonlyArray<number>): Distribution | undefined => {
  if (values.length < MINIMUM_COHORT) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    Count: sorted.length,
    Mean: round(sorted.reduce((sum, v) => sum + v, 0) / sorted.length),
    Min: sorted[0],
    P25: round(percentile(sorted, 0.25)),
    P50: round(percentile(sorted, 0.5)),
    P75: round(percentile(sorted, 0.75)),
    P90: round(percentile(sorted, 0.9)),
    Max: sorted[sorted.length - 1]
  };
};

const SUMMARY_METRICS = [
  'StandardModelCount',
  'LocalModelCount',
  'StandardFieldCount',
  'LocalFieldCount',
  'StandardLookupCount',
  'LocalLookupCount',
  'IdxFieldCount',
  'SampledRecordCount',
  'StandardFieldsWithDataCount',
  'LocalFieldsWithDataCount',
  'IdxFieldsWithDataCount'
] as const;

const groupBy = <T>(items: ReadonlyArray<T>, keyOf: (item: T) => string): ReadonlyMap<string, ReadonlyArray<T>> =>
  items.reduce((acc, item) => {
    const key = keyOf(item);
    const list = acc.get(key) ?? [];
    list.push(item);
    return acc.set(key, list);
  }, new Map<string, T[]>());

/**
 * @param summaries the current reports' summaries, one endorsement and version
 * @param fieldRows their field rows
 * @param valueRows their value rows
 * @param asOf when the rollup is computed (ISO 8601), passed in so the function stays pure
 */
export const rollupMarket = (
  summaries: ReadonlyArray<ReportSummary>,
  fieldRows: ReadonlyArray<FieldRow>,
  valueRows: ReadonlyArray<ValueRow>,
  asOf: string
): MarketRollup => {
  const first = summaries[0];
  if (!first) throw new Error('A market rollup needs at least one report');

  const summary = Object.fromEntries(
    SUMMARY_METRICS.flatMap(metric => {
      const values = summaries.map(s => s[metric]).filter((v): v is number => typeof v === 'number');
      const d = distribution(values);
      return d ? [[metric, d] as const] : [];
    })
  );

  const topLevelStandard = fieldRows.filter(r => r.ParentModelKey === undefined && r.Standard && r.Declared);
  const fields: ReadonlyArray<MarketFieldFigure> = [...groupBy(topLevelStandard, r => r.FieldKey).entries()]
    .map(([key, rows]) => {
      const sampled = rows.filter(r => r.Population > 0);
      const availability = distribution(sampled.map(r => r.Availability));
      return {
        FieldKey: key,
        Idx: rows[0].Idx,
        ReportsDeclaring: rows.length,
        ReportsWithData: rows.filter(r => r.Records > 0).length,
        ...(availability ? { Availability: availability } : {})
      };
    })
    .sort((a, b) => a.FieldKey.localeCompare(b.FieldKey));

  const standardValues = valueRows.filter(r => r.ParentModelKey === undefined && r.Standard);
  const values: ReadonlyArray<MarketValueFigure> = [...groupBy(standardValues, r => `${r.FieldKey}\u0000${r.Value}`).values()]
    .map(rows => {
      const share = distribution(rows.filter(r => r.FieldRecords > 0).map(r => r.Records / r.FieldRecords));
      return {
        FieldKey: rows[0].FieldKey,
        Value: rows[0].Value,
        ReportsServing: rows.filter(r => r.Records > 0).length,
        ...(share ? { Share: share } : {})
      };
    })
    .filter(v => v.ReportsServing >= MINIMUM_COHORT)
    .sort((a, b) => a.FieldKey.localeCompare(b.FieldKey) || a.Value.localeCompare(b.Value));

  return {
    Endorsement: first.Endorsement,
    Version: first.Version,
    ReferenceVersion: first.ReferenceVersion,
    EtlVersion: VERSION,
    AsOf: asOf,
    MinimumCohort: MINIMUM_COHORT,
    ReportCount: summaries.length,
    RunKeys: summaries.map(s => s.RunKey).sort(),
    Summary: summary,
    Fields: fields,
    Values: values
  };
};
