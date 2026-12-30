/**
 * Data availability: per model and origin, how many distinct records were sampled and how many of them had a value
 * in each field, with the served values of every enumeration.
 *
 * A record is counted once per origin, the first time it is seen there, by its key (a record without a key, by its
 * content hash). A value counts when it is present and not null: `false`, `0`, `""` and `[]` all count, which the
 * earlier producer's truthiness rule did not (see `COUNT_RULE`).
 *
 * The counts are written in the report format's `Availability.json` shape: one population per model and origin, and
 * one row per declared field of every sampled model and origin, so a zero is a real zero.
 */

import { type FlatRecord, type Origin, originKey } from '../engine/flatten.js';
import { type JsonRecord, type JsonValue, isAnnotationProperty } from '../identity/record-identity.js';
import type { EngineModel, FieldDef, ModelDef } from '../model/types.js';

/** What counts as having a value. */
export const COUNT_RULE = 'non-null';

/** A population row of `Availability.json`. */
export interface PopulationRow {
  readonly ModelKey: string;
  readonly ParentModelKey?: string;
  readonly ParentFieldKey?: string;
  readonly Records: number;
  readonly ServerCount?: number;
  readonly DateField?: string;
  readonly DateLow?: string;
  readonly DateHigh?: string;
}

/** A field row of `Availability.json`. */
export interface FieldCountRow {
  readonly FieldKey: string;
  readonly ParentModelKey?: string;
  readonly ParentFieldKey?: string;
  readonly Records: number;
  readonly Values?: Readonly<Record<string, number>>;
  readonly DeclaredYN?: boolean;
}

/** `Availability.json`. */
export interface Availability {
  readonly CountRule: typeof COUNT_RULE;
  readonly Populations: ReadonlyArray<PopulationRow>;
  readonly Fields: ReadonlyArray<FieldCountRow>;
}

export interface AvailabilityObserver {
  /** Counts a record seen under its origin, once per identity. */
  readonly observe: (record: FlatRecord, identity: string) => void;
  /** Records the timestamp field a top-level model was walked by, for the population's date range. */
  readonly dateFieldFor: (model: string, field: string) => void;
  /** The counts so far. */
  readonly availability: (serverCounts?: ReadonlyMap<string, number>) => Availability;
  /** Distinct records sampled per origin key. */
  readonly populations: () => ReadonlyMap<string, number>;
}

/** The counts for one model and origin. Mutable, and local to the observer. */
interface OriginCounts {
  readonly model: ModelDef;
  readonly origin: Origin;
  readonly seen: Set<string>;
  readonly fields: Map<string, number>;
  readonly values: Map<string, Map<string, number>>;
  readonly undeclared: Map<string, number>;
  readonly navigations: Map<string, number>;
  readonly expanded: Set<string>;
  dateLow?: string;
  dateHigh?: string;
}

const hasValue = (value: JsonValue | undefined): boolean => value !== undefined && value !== null;

/** The distinct values a record holds in an enumeration: each item of a collection, each member of a flags value. */
export const servedValues = (engine: EngineModel, field: FieldDef, value: JsonValue): ReadonlyArray<string> => {
  const items = Array.isArray(value) ? value : [value];
  const flags = field.enumeration?.kind === 'enumType' && engine.enumerations.get(field.enumeration.typeName)?.isFlags === true;
  const strings = items
    .filter((item): item is string | number | boolean => item !== null && typeof item !== 'object')
    .flatMap(item => (flags && typeof item === 'string' ? item.split(',').map(part => part.trim()) : [String(item)]))
    .filter(item => item !== '' || !flags);
  return [...new Set(strings)];
};

const increment = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

const originFields = (origin: Origin): { readonly ParentModelKey?: string; readonly ParentFieldKey?: string } =>
  origin.parentModel === undefined
    ? {}
    : { ParentModelKey: origin.parentModel, ParentFieldKey: `${origin.parentModel}.${origin.parentField ?? ''}` };

const earlier = (a: string | undefined, b: string): string => (a === undefined || Date.parse(b) < Date.parse(a) ? b : a);
const later = (a: string | undefined, b: string): string => (a === undefined || Date.parse(b) > Date.parse(a) ? b : a);

export const createAvailabilityObserver = (engine: EngineModel): AvailabilityObserver => {
  // Local to the observer: counts by origin key, in the order origins were first seen.
  const origins = new Map<string, OriginCounts>();
  const dateFields = new Map<string, string>();

  const countsFor = (record: FlatRecord): OriginCounts => {
    const key = originKey(record.model.name, record.origin);
    const existing = origins.get(key);
    if (existing) return existing;
    const created: OriginCounts = {
      model: record.model,
      origin: record.origin,
      seen: new Set(),
      fields: new Map(),
      values: new Map(),
      undeclared: new Map(),
      navigations: new Map(),
      expanded: new Set()
    };
    origins.set(key, created);
    return created;
  };

  const countData = (counts: OriginCounts, data: JsonRecord): void => {
    for (const [name, value] of Object.entries(data)) {
      if (isAnnotationProperty(name) || !hasValue(value)) continue;
      const field = counts.model.fields.get(name);
      if (field === undefined) {
        if (!counts.model.navigations.has(name)) increment(counts.undeclared, name);
        continue;
      }
      increment(counts.fields, name);
      if (field.enumeration === undefined) continue;
      const values = counts.values.get(name) ?? new Map<string, number>();
      for (const served of servedValues(engine, field, value)) increment(values, served);
      counts.values.set(name, values);
    }
  };

  return {
    observe: (record, identity) => {
      const counts = countsFor(record);
      for (const name of record.navigationsServed) counts.expanded.add(name);
      if (counts.seen.has(identity)) return;
      counts.seen.add(identity);
      countData(counts, record.data);
      for (const name of record.expandedWith) increment(counts.navigations, name);
      const dateField = record.origin.parentModel === undefined ? dateFields.get(record.model.name) : undefined;
      const stamp = dateField === undefined ? undefined : record.data[dateField];
      if (typeof stamp === 'string' && !Number.isNaN(Date.parse(stamp))) {
        counts.dateLow = earlier(counts.dateLow, stamp);
        counts.dateHigh = later(counts.dateHigh, stamp);
      }
    },
    dateFieldFor: (model, field) => {
      if (!dateFields.has(model)) dateFields.set(model, field);
    },
    populations: () => new Map([...origins.entries()].map(([key, counts]) => [key, counts.seen.size])),
    availability: serverCounts => {
      const all = [...origins.values()];
      const populations = all.map((counts): PopulationRow => {
        const topLevel = counts.origin.parentModel === undefined;
        const serverCount = topLevel ? serverCounts?.get(counts.model.name) : undefined;
        const dateField = topLevel ? dateFields.get(counts.model.name) : undefined;
        return {
          ModelKey: counts.model.name,
          ...originFields(counts.origin),
          Records: counts.seen.size,
          ...(serverCount === undefined ? {} : { ServerCount: serverCount }),
          ...(dateField === undefined ? {} : { DateField: dateField }),
          ...(counts.dateLow === undefined ? {} : { DateLow: counts.dateLow }),
          ...(counts.dateHigh === undefined ? {} : { DateHigh: counts.dateHigh })
        };
      });
      const fields = all.flatMap((counts): ReadonlyArray<FieldCountRow> => {
        const from = originFields(counts.origin);
        const declared = counts.model.fieldOrder.map((name): FieldCountRow => {
          const values = counts.values.get(name);
          return {
            FieldKey: `${counts.model.name}.${name}`,
            ...from,
            Records: counts.fields.get(name) ?? 0,
            ...(values && values.size > 0
              ? { Values: Object.fromEntries([...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) }
              : {})
          };
        });
        const navigations = counts.model.navigationOrder
          .filter(name => counts.expanded.has(name))
          .map(
            (name): FieldCountRow => ({ FieldKey: `${counts.model.name}.${name}`, ...from, Records: counts.navigations.get(name) ?? 0 })
          );
        const undeclared = [...counts.undeclared.entries()].map(
          ([name, records]): FieldCountRow => ({ FieldKey: `${counts.model.name}.${name}`, ...from, Records: records, DeclaredYN: false })
        );
        return [...declared, ...navigations, ...undeclared];
      });
      return { CountRule: COUNT_RULE, Populations: populations, Fields: fields };
    }
  };
};
