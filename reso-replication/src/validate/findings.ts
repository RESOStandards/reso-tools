/**
 * Findings, aggregated: one row per model, origin, field, rule, severity and message, with how many times it was
 * found, in how many distinct records, and a few sample values and record keys.
 *
 * A finding is counted once per record: the same record seen again, by another walk or another page, is not counted
 * twice. Samples are capped so a report stays small whatever the run's size.
 */

import type { Origin } from '../engine/flatten.js';
import type { JsonValue } from '../identity/record-identity.js';
import type { Rule, Severity, Violation } from './schema.js';

/** How many sample values and keys a finding keeps. */
export const SAMPLE_LIMIT = 5;

/** A row of `schema-validation-errors.json` or `schema-validation-warnings.json`. */
export interface FindingRow {
  readonly ModelKey: string;
  readonly ParentModelKey?: string;
  readonly ParentFieldKey?: string;
  /** `Model.Field`, or the model alone for a finding about the record as a whole. */
  readonly FieldKey: string;
  readonly Rule: Rule;
  readonly Severity: Severity;
  readonly Message: string;
  /** Distinct records the finding was made in. */
  readonly Records: number;
  readonly SampleValues: ReadonlyArray<JsonValue>;
  readonly SampleKeys: ReadonlyArray<string>;
}

export interface FindingsTotals {
  readonly errors: number;
  readonly warnings: number;
}

export interface Findings {
  /** Adds what one record broke. `identity` is the record's key id, or its content hash when it has no key. */
  readonly add: (
    model: string,
    origin: Origin,
    identity: string,
    recordKey: string | undefined,
    violations: ReadonlyArray<Violation>
  ) => void;
  /** Distinct records with an error and with a warning. */
  readonly totals: () => FindingsTotals;
  readonly rows: (severity: Severity) => ReadonlyArray<FindingRow>;
}

/** One aggregated finding. Mutable, and local to the aggregator. */
interface Aggregate {
  readonly row: Omit<FindingRow, 'Records' | 'SampleValues' | 'SampleKeys'>;
  readonly records: Set<string>;
  readonly values: JsonValue[];
  readonly valueKeys: Set<string>;
  readonly keys: string[];
}

const sameOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const createFindings = (): Findings => {
  // Local to the aggregator.
  const aggregates = new Map<string, Aggregate>();
  const withErrors = new Set<string>();
  const withWarnings = new Set<string>();

  return {
    add: (model, origin, identity, recordKey, violations) => {
      for (const violation of violations) {
        const parent =
          origin.parentModel === undefined
            ? {}
            : { ParentModelKey: origin.parentModel, ParentFieldKey: `${origin.parentModel}.${origin.parentField ?? ''}` };
        const fieldKey = violation.field === '' ? model : `${model}.${violation.field}`;
        const key = JSON.stringify([model, parent.ParentFieldKey ?? '', fieldKey, violation.rule, violation.severity, violation.message]);
        const aggregate: Aggregate = aggregates.get(key) ?? {
          row: {
            ModelKey: model,
            ...parent,
            FieldKey: fieldKey,
            Rule: violation.rule,
            Severity: violation.severity,
            Message: violation.message
          },
          records: new Set(),
          values: [],
          valueKeys: new Set(),
          keys: []
        };
        aggregates.set(key, aggregate);
        (violation.severity === 'error' ? withErrors : withWarnings).add(`${model}\u0000${identity}`);
        if (aggregate.records.has(identity)) continue;
        aggregate.records.add(identity);
        if (recordKey !== undefined && aggregate.keys.length < SAMPLE_LIMIT) aggregate.keys.push(recordKey);
        if (violation.value === undefined || aggregate.values.length >= SAMPLE_LIMIT) continue;
        const valueKey = JSON.stringify(violation.value);
        if (aggregate.valueKeys.has(valueKey)) continue;
        aggregate.valueKeys.add(valueKey);
        aggregate.values.push(violation.value);
      }
    },
    totals: () => ({ errors: withErrors.size, warnings: withWarnings.size }),
    rows: severity =>
      [...aggregates.values()]
        .filter(aggregate => aggregate.row.Severity === severity)
        .map(aggregate => ({
          ...aggregate.row,
          Records: aggregate.records.size,
          SampleValues: [...aggregate.values],
          SampleKeys: [...aggregate.keys]
        }))
        .sort(
          (a, b) =>
            sameOrder(a.ModelKey, b.ModelKey) ||
            sameOrder(a.FieldKey, b.FieldKey) ||
            sameOrder(a.ParentFieldKey ?? '', b.ParentFieldKey ?? '') ||
            sameOrder(a.Message, b.Message)
        )
  };
};
