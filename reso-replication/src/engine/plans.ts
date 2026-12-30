/**
 * Walk plans for a Data Dictionary run: the same three ways of reading a server the earlier replicator used, over every
 * entity set the metadata declares.
 *
 * - `timestamp-desc`: newest first by ModificationTimestamp, `$top` pages. Here a keyset walk, which is exact at page
 *   boundaries; a model without ModificationTimestamp or with a compound key is read by next link instead.
 * - `next-link`: server-driven paging with `Prefer: odata.maxpagesize`.
 * - `next-link-modified-since`: server-driven paging over what was modified in the last few years, oldest first. Only
 *   for models that declare ModificationTimestamp.
 *
 * For each strategy, each model is walked once without `$expand`, then, as before, once per navigation property with
 * that one navigation expanded (`expand: 'each'`), or once with all of them (`expand: 'together'`).
 */

import type { EngineModel, ModelDef } from '../model/types.js';
import type { WalkPlan, WalkStrategy } from '../sources/walks.js';

export const STRATEGIES = {
  timestampDesc: 'timestamp-desc',
  nextLink: 'next-link',
  nextLinkModifiedSince: 'next-link-modified-since'
} as const;
export type StrategyName = (typeof STRATEGIES)[keyof typeof STRATEGIES];

export const DEFAULT_RECORD_LIMIT = 100_000;
export const DEFAULT_PAGE_SIZE = 1000;
export const DEFAULT_YEARS_BACK = 3;
const TIMESTAMP_FIELD = 'ModificationTimestamp';

export interface DdPlanOptions {
  readonly strategies?: ReadonlyArray<StrategyName>;
  /** Top-level records per walk. Default 100,000. */
  readonly limit?: number;
  readonly pageSize?: number;
  /** One walk per navigation (the default, as before), all navigations in one walk, or none. */
  readonly expand?: 'each' | 'together' | 'none';
  /** The models to walk; default every entity set. */
  readonly models?: ReadonlyArray<string>;
  /** For the modified-since strategy: how many years back, from the start of the current year. Default 3. */
  readonly yearsBack?: number;
  /** A filter every request carries, such as an originating system. */
  readonly filter?: string;
  /** Now, for the modified-since cutoff. */
  readonly now?: Date;
}

const and = (...conditions: ReadonlyArray<string | undefined>): string | undefined => {
  const present = conditions.filter((condition): condition is string => condition !== undefined && condition !== '');
  if (present.length === 0) return undefined;
  return present.length === 1 ? present[0] : present.map(condition => `(${condition})`).join(' and ');
};

/** The strategy for a model, or undefined when the model cannot be read that way. */
const strategyFor = (
  name: StrategyName,
  model: ModelDef,
  pageSize: number,
  filter: string | undefined,
  cutoff: string
): WalkStrategy | undefined => {
  const hasTimestamp = model.fields.has(TIMESTAMP_FIELD);
  switch (name) {
    case STRATEGIES.timestampDesc:
      return hasTimestamp && model.keyFields.length === 1
        ? { kind: 'keyset', field: TIMESTAMP_FIELD, top: pageSize, ...(filter ? { filter } : {}) }
        : { kind: 'nextLink', maxPageSize: pageSize, ...(filter ? { filter } : {}) };
    case STRATEGIES.nextLink:
      return { kind: 'nextLink', maxPageSize: pageSize, ...(filter ? { filter } : {}) };
    case STRATEGIES.nextLinkModifiedSince: {
      if (!hasTimestamp) return undefined;
      const combined = and(`${TIMESTAMP_FIELD} ge ${cutoff}`, filter);
      return { kind: 'nextLink', maxPageSize: pageSize, orderby: `${TIMESTAMP_FIELD} asc`, ...(combined ? { filter: combined } : {}) };
    }
  }
};

/** The plans, in order: per strategy, every model without expansion, then every model's expansions. */
export const ddPlans = (engine: EngineModel, options: DdPlanOptions = {}): ReadonlyArray<WalkPlan> => {
  const strategies = options.strategies ?? [STRATEGIES.timestampDesc, STRATEGIES.nextLink, STRATEGIES.nextLinkModifiedSince];
  const limit = options.limit ?? DEFAULT_RECORD_LIMIT;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const expand = options.expand ?? 'each';
  const now = options.now ?? new Date();
  const cutoff = new Date(Date.UTC(now.getUTCFullYear() - (options.yearsBack ?? DEFAULT_YEARS_BACK), 0)).toISOString();
  const models = (options.models ?? engine.entitySets)
    .map(name => engine.models.get(name))
    .filter((model): model is ModelDef => model !== undefined && model.kind === 'entity');
  const expansionsOf = (model: ModelDef): ReadonlyArray<ReadonlyArray<string>> => {
    const navigations = model.navigationOrder.filter(name => {
      const target = model.navigations.get(name)?.targetModel;
      return target !== undefined && engine.models.has(target);
    });
    if (expand === 'none' || navigations.length === 0) return [];
    return expand === 'together' ? [navigations] : navigations.map(name => [name]);
  };
  return strategies.flatMap(name => {
    const withStrategy = models.flatMap(model => {
      const strategy = strategyFor(name, model, pageSize, options.filter, cutoff);
      return strategy ? [{ model, strategy }] : [];
    });
    const plain = withStrategy.map(
      ({ model, strategy }): WalkPlan => ({ name: `${name}:${model.name}`, model, expand: [], strategy, limit })
    );
    const expanded = withStrategy.flatMap(({ model, strategy }) =>
      expansionsOf(model).map(
        (navigations): WalkPlan => ({ name: `${name}:${model.name}+${navigations.join(',')}`, model, expand: navigations, strategy, limit })
      )
    );
    return [...plain, ...expanded];
  });
};
