/**
 * MongoDB Data Access Layer implementation.
 *
 * Key differences from the PostgreSQL implementation:
 *
 * 1. No JOINs — uses batch queries per navigation property for $expand.
 *    For each parent entity that matches the query, we collect parent keys,
 *    then issue a single query per navigation property to fetch all related
 *    documents, then stitch results together in application code.
 *
 * 2. $filter translation targets MongoDB query operators ($eq, $gt, $regex)
 *    via the filterToMongo() translator in filter-to-mongo.ts.
 *
 * 3. Collection fields are stored natively as arrays (no JSON serialization).
 *
 * 4. Pagination is naturally correct — $skip/$limit apply to the parent
 *    cursor first, then batchExpandNavigation() resolves navigation properties
 *    against the already-paginated parent set. No CTE needed (unlike PostgreSQL).
 *
 * 5. Multi-level $expand is supported via recursive batch lookups.
 */

import type { ExpandExpression } from '@reso-standards/odata-expression-parser';
import type { Collection, Db, Document } from 'mongodb';
import { narrowInteger } from '../metadata/edm-types.js';
import { keyQueryValue, keyTypeOf } from '../metadata/keys.js';
import type { ResoField } from '../metadata/types.js';
import type {
  CollectionQueryOptions,
  CollectionResult,
  DataAccessLayer,
  EntityRecord,
  NavigationPropertyBinding,
  ResourceContext,
  SingleResult
} from './data-access.js';
import { MAX_EXPAND_DEPTH } from './data-access.js';
import { applyMongoExpandOptions, nestedCollectionFilter, nestedCollectionSearch } from './expand-options.js';
import { filterToMongo } from './filter-to-mongo.js';
import { coerceServedInteger } from './queries.js';
import { allMongoConditions, searchToMongo } from './search.js';

// ---------------------------------------------------------------------------
// _id suppression helper
// ---------------------------------------------------------------------------

/** Remove MongoDB's _id field from a document. */
const stripId = (doc: Record<string, unknown>): Record<string, unknown> => {
  const { _id: _, ...rest } = doc;
  return rest;
};

/**
 * A document with every property a response should carry, `null` where it has no value, in the order given (the
 * declared order, as the SQL backends answer). MongoDB stores only the properties a record has, so without this a
 * property with no value would be missing from the response rather than null; OData 4.01 leaves one out only when a
 * client asks for `omit-values=nulls` and the response says it applied it (Protocol, 8.2.8.6).
 */
const withNullProperties = (doc: Record<string, unknown>, names: ReadonlyArray<string>): Record<string, unknown> => ({
  ...Object.fromEntries(names.map(name => [name, null])),
  ...doc
});

/** The names of the properties a resource serves in its own record: everything declared except its expansions. */
const servedFieldNames = (fields: ReadonlyArray<ResoField>): ReadonlyArray<string> =>
  fields.filter(f => !f.isExpansion).map(f => f.fieldName);

/** Coerce null collection fields to [] for DD 2.0 compliance. */
const coerceCollections = (doc: Record<string, unknown>, collectionFields: ReadonlySet<string>): Record<string, unknown> => {
  for (const field of collectionFields) {
    if (doc[field] == null) doc[field] = [];
  }
  return doc;
};

/** Coerce integer-served fields (Edm.Int*, and scale-0 Decimal/Double advertised as Int64) to true integers across
 *  a document — the mongo parallel to the SQLite/pg serialize+deserialize coercion, keyed on the SAME shared rule
 *  (coerceServedInteger), so a scale-0 seed decimal is stored and served as an integer and a `$filter`/`$orderby`
 *  agrees with the served value. */
const coerceServedTypes = (doc: Record<string, unknown>, fields: ReadonlyArray<ResoField>): Record<string, unknown> => {
  for (const field of fields) {
    if (field.fieldName in doc) doc[field.fieldName] = coerceServedInteger(doc[field.fieldName], field);
  }
  return doc;
};

/**
 * A collection whose 64-bit integers are read as bigints. By default the driver turns a BSON Int64 into a JavaScript
 * number, which rounds any integer above 2^53; `exactIntegers` then turns each one a number holds exactly back into a
 * number, as it always was. A bigint is written as a BSON Int64, so what is stored is exact too.
 */
const collectionOf = (db: Db, name: string): Collection<Document> => db.collection(name, { useBigInt64: true });

const exactValue = (value: unknown): unknown =>
  typeof value === 'bigint' ? narrowInteger(value) : Array.isArray(value) ? value.map(exactValue) : value;

/** The integers of a document as the server carries them: a number while that is exact, a bigint beyond it. */
const exactIntegers = (doc: Record<string, unknown>): Record<string, unknown> => {
  for (const [name, value] of Object.entries(doc)) {
    if (typeof value === 'bigint' || Array.isArray(value)) doc[name] = exactValue(value);
  }
  return doc;
};

// ---------------------------------------------------------------------------
// Batch expand resolution (document store pattern)
// ---------------------------------------------------------------------------

/**
 * Resolve navigation properties for a set of parent entities using batch
 * queries. Supports multi-level $expand via recursive resolution.
 */
const batchExpandNavigation = async (
  db: Db,
  parentResource: string,
  parentKeyField: string,
  parents: ReadonlyArray<EntityRecord>,
  expandTree: ReadonlyArray<ExpandExpression>,
  navigationBindings: ReadonlyArray<NavigationPropertyBinding>,
  resolveChildContext: ((resource: string) => ResourceContext | undefined) | undefined,
  depth: number
): Promise<ReadonlyArray<EntityRecord>> => {
  if (expandTree.length === 0 || parents.length === 0) return parents;

  const bindingMap = new Map(navigationBindings.map(b => [b.name, b]));
  const bindings = expandTree
    .map(expr => ({ expr, binding: bindingMap.get(expr.property) }))
    .filter((e): e is { expr: ExpandExpression; binding: NavigationPropertyBinding } => e.binding !== undefined);

  if (bindings.length === 0) return parents;

  // Collect all parent key values
  const parentKeys = parents.map(p => String(p[parentKeyField] ?? ''));

  // For each navigation property, fetch all related documents in one query
  const navResults = new Map<string, Map<string, Record<string, unknown>[]>>();

  for (const { binding, expr } of bindings) {
    const collection = collectionOf(db, binding.targetResource);
    // A $filter or $search inside the expansion narrows the children, through the same translators as at the top level.
    const nestedFilter = nestedCollectionFilter(binding, expr);
    const nestedSearch = nestedCollectionSearch(binding, expr);
    const fk = binding.foreignKey;

    // Build projection for target fields — exclude _id and expansion fields (lazy via $expand)
    const navProjection: Record<string, number> = { _id: 0 };
    for (const f of binding.targetFields) {
      if (f.isExpansion) navProjection[f.fieldName] = 0;
    }

    if (fk.strategy === 'parent-fk') {
      const fkColumn = fk.parentColumn!;
      // The values as stored, not as text: a numeric key is matched as a number.
      const fkValues = [...new Set(parents.map(p => p[fkColumn]).filter(v => v != null && String(v).length > 0))];
      if (fkValues.length === 0) {
        navResults.set(binding.name, new Map());
        continue;
      }
      const docs = (await collection.find({ [binding.targetKeyField]: { $in: fkValues } }, { projection: navProjection }).toArray()).map(
        d => withNullProperties(exactIntegers(d), servedFieldNames(binding.targetFields))
      );

      const byKey = new Map<string, Record<string, unknown>>();
      for (const doc of docs) {
        byKey.set(String(doc[binding.targetKeyField] ?? ''), doc);
      }

      const grouped = new Map<string, Record<string, unknown>[]>();
      for (const parent of parents) {
        const pk = String(parent[parentKeyField] ?? '');
        const fkVal = String(parent[fkColumn] ?? '');
        const target = byKey.get(fkVal);
        grouped.set(pk, target ? [target] : []);
      }
      navResults.set(binding.name, grouped);
      continue;
    }

    let filter: Record<string, unknown>;
    if (fk.strategy === 'resource-record-key') {
      filter = {
        ResourceName: parentResource,
        ResourceRecordKey: { $in: parentKeys }
      };
    } else {
      const targetCol = fk.targetColumn ?? parentKeyField;
      // The parent keys as stored, not as text: a numeric key is matched as a number.
      filter = { [targetCol]: { $in: parents.map(p => p[parentKeyField]).filter(v => v != null) } };
    }

    const nested = allMongoConditions([
      nestedFilter ? filterToMongo(nestedFilter, binding.targetFields).query : undefined,
      nestedSearch !== undefined ? searchToMongo(nestedSearch, binding.targetFields, binding.targetKeyField) : undefined
    ]);
    const query = nested ? { $and: [filter, nested] } : filter;
    const docs = (await collection.find(query, { projection: navProjection }).toArray()).map(d =>
      withNullProperties(exactIntegers(d), servedFieldNames(binding.targetFields))
    );

    const grouped = new Map<string, Record<string, unknown>[]>();
    for (const doc of docs) {
      const parentKey =
        fk.strategy === 'resource-record-key' ? String(doc.ResourceRecordKey ?? '') : String(doc[fk.targetColumn ?? parentKeyField] ?? '');
      if (!grouped.has(parentKey)) {
        grouped.set(parentKey, []);
      }
      grouped.get(parentKey)!.push(doc);
    }

    navResults.set(binding.name, grouped);
  }

  // Stitch navigation results into parent entities
  const stitched = parents.map(parent => {
    const parentKey = String(parent[parentKeyField] ?? '');
    const expanded: Record<string, unknown> = { ...parent };

    for (const { binding } of bindings) {
      const grouped = navResults.get(binding.name);
      const related = grouped?.get(parentKey) ?? [];

      if (binding.isCollection) {
        expanded[binding.name] = related;
      } else {
        expanded[binding.name] = related[0] ?? null;
      }
    }

    return expanded;
  });

  // Recursively resolve nested $expand (level 2+), then apply inline $select
  if (depth < MAX_EXPAND_DEPTH && resolveChildContext) {
    const result: EntityRecord[] = [];

    for (const entity of stitched) {
      const expanded: Record<string, unknown> = { ...entity };

      for (const { expr, binding } of bindings) {
        const nestedExpand = expr.options.$expand;
        if (!nestedExpand || nestedExpand.length === 0) continue;

        const childCtx = resolveChildContext(binding.targetResource);
        if (!childCtx) continue;

        const children = expanded[binding.name];
        if (!children) continue;

        const childEntities = binding.isCollection ? (children as ReadonlyArray<EntityRecord>) : [children as EntityRecord];

        if (childEntities.length === 0) continue;

        const expandedChildren = await batchExpandNavigation(
          db,
          binding.targetResource,
          childCtx.keyField,
          childEntities,
          nestedExpand,
          childCtx.navigationBindings,
          childCtx.resolveChildContext,
          depth + 1
        );

        expanded[binding.name] = binding.isCollection ? expandedChildren : (expandedChildren[0] ?? null);
      }

      result.push(expanded);
    }

    return applyMongoExpandOptions(result, bindings);
  }

  return applyMongoExpandOptions(stitched, bindings);
};

// ---------------------------------------------------------------------------
// MongoDB DAL implementation
// ---------------------------------------------------------------------------

/**
 * Creates a MongoDB Data Access Layer implementation.
 *
 * @param db - MongoDB Db instance (from MongoClient.db())
 */
export const createMongoDal = (db: Db): DataAccessLayer => {
  /** Returns the set of collection field names for a resource context (excludes expansion/navigation properties). */
  const collectionFieldSet = (ctx: ResourceContext): ReadonlySet<string> =>
    new Set(ctx.fields.filter(f => f.isCollection && !f.isExpansion).map(f => f.fieldName));

  const queryCollection = async (ctx: ResourceContext, options?: CollectionQueryOptions): Promise<CollectionResult> => {
    const collection = collectionOf(db, ctx.resource);

    // Build MongoDB filter from $filter and $search: a document has to match both (OData 4.01 Protocol, $search).
    const filter =
      allMongoConditions([
        options?.$filter ? filterToMongo(options.$filter, ctx.fields).query : undefined,
        options?.$search !== undefined ? searchToMongo(options.$search, ctx.fields, ctx.keyField) : undefined
      ]) ?? {};

    // Build projection from $select (always suppress _id and expansion fields — they are lazy, loaded via $expand)
    const expansionFieldNames = new Set(ctx.fields.filter(f => f.isExpansion).map(f => f.fieldName));
    const projection: Record<string, number> = { _id: 0 };
    if (options?.$select) {
      const selectFields = options.$select
        .split(',')
        .map(s => s.trim())
        .filter(s => s.length > 0);
      for (const f of selectFields) {
        if (!expansionFieldNames.has(f)) projection[f] = 1;
      }
      projection[ctx.keyField] = 1; // always include key
    } else {
      // Explicitly exclude expansion fields from default projection
      for (const name of expansionFieldNames) projection[name] = 0;
    }

    // Start cursor
    let cursor = collection.find(filter);

    // Always apply projection (at minimum to suppress _id)
    cursor = cursor.project(projection);

    // $orderby — validate field names and build sort spec. The key is always the last sort field, and the only one when
    // $orderby is absent, so every page sees the rows in the same order (stable-order.ts).
    const fieldNames = new Set(ctx.fields.map(f => f.fieldName));
    const sort: Record<string, 1 | -1> = {};
    for (const part of options?.$orderby?.split(',') ?? []) {
      const [fieldName, dir] = part.trim().split(/\s+/);
      if (fieldName) {
        if (!fieldNames.has(fieldName)) {
          throw new Error(`Unknown field in $orderby: ${fieldName}`);
        }
        sort[fieldName] = dir?.toLowerCase() === 'desc' ? -1 : 1;
      }
    }
    if (!(ctx.keyField in sort)) sort[ctx.keyField] = 1;
    cursor = cursor.sort(sort);

    // $skip / $top — pagination applies to parent cursor (naturally correct)
    if (options?.$skip !== undefined) cursor = cursor.skip(options.$skip);
    if (options?.$top !== undefined) cursor = cursor.limit(options.$top);

    const collFields = collectionFieldSet(ctx);
    // With $select, only the selected properties are served, so only those are given a null.
    const served = servedFieldNames(ctx.fields).filter(name => !options?.$select || projection[name] === 1);
    const docs = ((await cursor.toArray()) as Record<string, unknown>[]).map(d =>
      withNullProperties(coerceServedTypes(coerceCollections(exactIntegers(d), collFields), ctx.fields), served)
    );

    // $count — uses the same filter for accurate count
    let count: number | undefined;
    if (options?.$count) {
      count = await collection.countDocuments(filter);
    }

    // $expand — batch query per navigation property (supports multi-level)
    let entities: ReadonlyArray<EntityRecord> = docs;
    if (options?.$expand) {
      entities = await batchExpandNavigation(
        db,
        ctx.resource,
        ctx.keyField,
        docs,
        options.$expand,
        ctx.navigationBindings,
        ctx.resolveChildContext,
        0
      );
    }

    return { value: entities, ...(count !== undefined ? { count } : {}) };
  };

  const readByKey = async (
    ctx: ResourceContext,
    keyValue: string,
    options?: { readonly $select?: string; readonly $expand?: ReadonlyArray<ExpandExpression> }
  ): Promise<SingleResult> => {
    const collection = collectionOf(db, ctx.resource);
    // Exclude expansion fields from projection — they are lazy, loaded via $expand
    const expansionNames = new Set(ctx.fields.filter(f => f.isExpansion).map(f => f.fieldName));
    const readProjection: Record<string, number> = { _id: 0 };
    for (const name of expansionNames) readProjection[name] = 0;
    const found = await collection.findOne({ [ctx.keyField]: keyQueryValue(keyValue, keyTypeOf(ctx)) }, { projection: readProjection });
    if (!found) return undefined;
    const doc = withNullProperties(
      coerceServedTypes(coerceCollections(exactIntegers(found), collectionFieldSet(ctx)), ctx.fields),
      servedFieldNames(ctx.fields)
    );

    // Apply $select
    let entity: EntityRecord = doc;
    if (options?.$select) {
      const selectFields = new Set(
        options.$select
          .split(',')
          .map(s => s.trim())
          .filter(s => s.length > 0)
      );
      selectFields.add(ctx.keyField);
      entity = Object.fromEntries(Object.entries(doc).filter(([k]) => selectFields.has(k)));
    }

    // Apply $expand
    if (options?.$expand) {
      const [expanded] = await batchExpandNavigation(
        db,
        ctx.resource,
        ctx.keyField,
        [entity],
        options.$expand,
        ctx.navigationBindings,
        ctx.resolveChildContext,
        0
      );
      return expanded;
    }

    return entity;
  };

  const insert = async (ctx: ResourceContext, record: Readonly<Record<string, unknown>>): Promise<EntityRecord> => {
    const collection = collectionOf(db, ctx.resource);
    // Store integer-served fields as true integers (the seed carries scale-0 decimals) so mongo's $filter/$orderby
    // and the served value agree — the same guarantee the SQLite/pg insert coercion gives.
    const stored = coerceServedTypes({ ...record }, ctx.fields);
    await collection.insertOne(stored);
    // Return the record without _id
    return stripId(stored);
  };

  const update = async (ctx: ResourceContext, keyValue: string, updates: Readonly<Record<string, unknown>>): Promise<SingleResult> => {
    const collection = collectionOf(db, ctx.resource);
    const key = keyQueryValue(keyValue, keyTypeOf(ctx));
    const result = await collection.updateOne({ [ctx.keyField]: key }, { $set: updates });
    if (result.matchedCount === 0) return undefined;
    const updated = await collection.findOne({ [ctx.keyField]: key }, { projection: { _id: 0 } });
    return updated === null ? undefined : exactIntegers(updated);
  };

  const deleteByKey = async (ctx: ResourceContext, keyValue: string): Promise<boolean> => {
    const collection = collectionOf(db, ctx.resource);
    const result = await collection.deleteOne({ [ctx.keyField]: keyQueryValue(keyValue, keyTypeOf(ctx)) });
    return result.deletedCount > 0;
  };

  return { queryCollection, readByKey, insert, update, deleteByKey };
};
