/**
 * A page record and the records expanded inside it, each on its own with where it came from.
 *
 * The origin names the navigation property, not only the parent model: `ListAgent` and `BuyerAgent` both reach
 * `Member` from `Property`, and their records are counted apart. A record's data is held without its expanded
 * navigation properties, which are records of their own.
 */

import type { JsonRecord } from '../identity/record-identity.js';
import type { EngineModel, ModelDef } from '../model/types.js';

/** Where a record was sampled from: a top-level request, or an expansion through a navigation property. */
export interface Origin {
  readonly parentModel?: string;
  readonly parentField?: string;
}

export interface FlatRecord {
  readonly model: ModelDef;
  readonly origin: Origin;
  /** The record as served, without its expanded navigation properties. */
  readonly data: JsonRecord;
  /** The navigation properties the record carried with a value (an object, or an array, empty or not). */
  readonly expandedWith: ReadonlyArray<string>;
  /** The navigation properties the record carried at all, null included: the ones the server expanded. */
  readonly navigationsServed: ReadonlyArray<string>;
  /** Navigation properties the record carried that the metadata does not declare a target for. */
  readonly unresolvedNavigations: ReadonlyArray<string>;
  /** The position of the record's parent in the same flattened list, for an expanded record. */
  readonly parentIndex?: number;
}

const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A stable key for an origin: `Model`, or `Model<-Parent.Navigation`. */
export const originKey = (model: string, origin: Origin): string =>
  origin.parentModel === undefined ? model : `${model}<-${origin.parentModel}.${origin.parentField ?? ''}`;

/** The record and every record expanded inside it, parents before their children. */
export const flatten = (engine: EngineModel, model: ModelDef, record: JsonRecord, origin: Origin = {}): ReadonlyArray<FlatRecord> => {
  // Local to this call: the list the visit below fills, parents before children, so a child can name its parent's
  // position.
  const out: FlatRecord[] = [];
  const visit = (current: ModelDef, value: JsonRecord, from: Origin, parentIndex: number | undefined): void => {
    const present = current.navigationOrder.filter(name => value[name] !== undefined);
    const children = present.map(name => {
      const navigation = current.navigations.get(name);
      return { name, target: navigation ? engine.models.get(navigation.targetModel) : undefined, value: value[name] };
    });
    const index = out.length;
    out.push({
      model: current,
      origin: from,
      data: Object.fromEntries(Object.entries(value).filter(([name]) => !current.navigations.has(name))),
      expandedWith: present.filter(name => value[name] !== null),
      navigationsServed: present,
      unresolvedNavigations: children.filter(child => child.target === undefined).map(child => child.name),
      ...(parentIndex === undefined ? {} : { parentIndex })
    });
    for (const child of children) {
      if (child.target === undefined) continue;
      const items = Array.isArray(child.value) ? child.value.filter(isRecord) : isRecord(child.value) ? [child.value] : [];
      for (const item of items) visit(child.target, item, { parentModel: current.name, parentField: child.name }, index);
    }
  };
  visit(model, record, origin, undefined);
  return out;
};
