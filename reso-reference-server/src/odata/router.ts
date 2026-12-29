import { type RequestHandler, Router } from 'express';
import type { DataAccessLayer, NavigationPropertyBinding, ResourceContext } from '../db/data-access.js';
import { getFieldsForResource, getKeyFieldForResource } from '../metadata/loader.js';
import type { ResoMetadata } from '../metadata/types.js';
import { buildODataError } from './errors.js';
import { collectionHandler, createHandler, deleteHandler, navigationPropertyHandler, readHandler, updateHandler } from './handlers.js';

const HTTP_METHOD_NOT_ALLOWED = 405;

/**
 * The answer to a write to a read-only resource: 405 Method Not Allowed, with the `Allow` header HTTP requires on a 405
 * (RFC 9110, Section 15.5.6) and an OData error body.
 */
const readOnlyHandler =
  (resource: string): RequestHandler =>
  (req, res) => {
    const message = `${resource} is read-only on this server: ${req.method} is not allowed.`;
    res
      .status(HTTP_METHOD_NOT_ALLOWED)
      .set('Allow', 'GET')
      .json(buildODataError('40500', message, [{ target: resource, message }]));
  };

/**
 * Build navigation property bindings for a resource from isExpansion metadata.
 *
 * Each field with isExpansion=true defines a navigation property. The FK
 * strategy is determined by inspecting the target resource's fields:
 *
 * 1. resource-record-key — target has ResourceName + ResourceRecordKey
 *    (polymorphic child, e.g. Media belongs to Property, Member, Office, ...)
 *
 * 2. direct — target has the parent's key field directly
 *    (dedicated child, e.g. OpenHouse.ListingKey → Property.ListingKey)
 *
 * 3. parent-fk — parent has {NavPropName}Key referencing the target's key
 *    (to-one lookup, e.g. Property.BuyerAgentKey → Member.MemberKey)
 */
export const buildNavigationBindings = (
  resource: string,
  metadata: ResoMetadata,
  targetResources: ReadonlyArray<string>
): ReadonlyArray<NavigationPropertyBinding> => {
  const parentFields = getFieldsForResource(metadata, resource);
  const expansionFields = parentFields.filter(f => f.isExpansion);
  const parentKeyField = getKeyFieldForResource(resource);
  const targetResourceSet = new Set(targetResources);
  const bindings: NavigationPropertyBinding[] = [];

  for (const field of expansionFields) {
    const targetResource = field.typeName;
    if (!targetResource || !targetResourceSet.has(targetResource)) continue;

    const targetKeyField = getKeyFieldForResource(targetResource);

    const targetFields = getFieldsForResource(metadata, targetResource);
    const hasResourceRecordKey =
      targetFields.some(f => f.fieldName === 'ResourceName') && targetFields.some(f => f.fieldName === 'ResourceRecordKey');

    let foreignKey: NavigationPropertyBinding['foreignKey'];

    if (field.isCollection && hasResourceRecordKey) {
      // Polymorphic child (Media, HistoryTransactional, SocialMedia)
      foreignKey = { strategy: 'resource-record-key' };
    } else if (field.isCollection && parentKeyField && targetFields.some(f => f.fieldName === parentKeyField)) {
      // Dedicated child with parent's key as direct FK (OpenHouse.ListingKey, Showing.ListingKey)
      foreignKey = { strategy: 'direct', targetColumn: parentKeyField };
    } else if (!field.isCollection) {
      // To-one lookup: parent has {NavPropName}Key → target's key
      const parentFkColumn = `${field.fieldName}Key`;
      if (parentFields.some(f => f.fieldName === parentFkColumn)) {
        foreignKey = { strategy: 'parent-fk', parentColumn: parentFkColumn };
      } else {
        continue; // Can't resolve FK, skip
      }
    } else {
      continue; // Can't resolve FK, skip
    }

    bindings.push({
      name: field.fieldName,
      targetResource,
      targetKeyField,
      targetFields,
      foreignKey,
      isCollection: field.isCollection ?? false
    });
  }

  return bindings;
};

/**
 * Creates an Express router with dynamic OData routes for all target resources.
 *
 * For each resource, registers:
 * - GET /{Resource} — collection query (with $filter, $select, $orderby, etc.)
 * - POST /{Resource} — create
 * - GET /{Resource}(key) — read (regex route)
 * - PATCH /{Resource}(key) — update (regex route)
 * - DELETE /{Resource}(key) — delete (regex route)
 *
 * The key is a literal of the key property's Edm type: `Property('abc')` for a string key, `EntityEvent(123)` for a
 * numeric one (metadata/keys.ts).
 */
export const createODataRouter = (
  metadata: ResoMetadata,
  dal: DataAccessLayer,
  baseUrlOverride: string | undefined,
  targetResources: ReadonlyArray<string>,
  readOnlyResources: ReadonlySet<string> = new Set(),
  /** Read-only resources whose writes are answered 405. A read-only resource not in this set has no write routes. */
  methodNotAllowedResources: ReadonlySet<string> = new Set()
): Router => {
  const router = Router();

  // Pre-build all ResourceContexts so resolveChildContext can reference any resource
  const contextMap = new Map<string, ResourceContext>();

  const resolveChildContext = (resourceName: string): ResourceContext | undefined => contextMap.get(resourceName);

  for (const resource of targetResources) {
    const fields = getFieldsForResource(metadata, resource);
    const keyField = getKeyFieldForResource(resource);

    if (!keyField) {
      console.warn(`No key field mapping for resource "${resource}", skipping`);
      continue;
    }

    if (fields.length === 0) {
      console.warn(`No fields found for resource "${resource}", skipping`);
      continue;
    }

    const navigationBindings = buildNavigationBindings(resource, metadata, targetResources);

    const resourceCtx: ResourceContext = {
      resource,
      keyField,
      fields,
      navigationBindings,
      resolveChildContext
    };

    contextMap.set(resource, resourceCtx);

    const ctx = { resourceCtx, dal, ...(baseUrlOverride !== undefined && { baseUrlOverride }) };

    // OData key pattern: /{Resource}(key). The route takes any key predicate; the handler reads it by the key
    // property's type in the metadata, so EntityEvent(123) and Property('abc') are found and a key of the wrong type
    // is answered 400 instead of falling through as an unknown route.
    // The group does not capture: Express would decode a captured key itself and answer a malformed one in its own way.
    const keyPattern = new RegExp(`^/${resource}\\((?:[^/]*)\\)$`);

    // Collection route must be registered first (exact match)
    const isReadOnly = readOnlyResources.has(resource);
    router.get(`/${resource}`, collectionHandler(ctx));
    router.get(keyPattern, readHandler(ctx));
    if (isReadOnly) {
      // A write to a resource that is read-only by its nature is a 405 that says so, not a 404 that reads as a
      // missing resource.
      if (methodNotAllowedResources.has(resource)) {
        router.post(`/${resource}`, readOnlyHandler(resource));
        router.put(keyPattern, readOnlyHandler(resource));
        router.patch(keyPattern, readOnlyHandler(resource));
        router.delete(keyPattern, readOnlyHandler(resource));
      }
    } else {
      router.post(`/${resource}`, createHandler(ctx));
      router.patch(keyPattern, updateHandler(ctx));
      router.delete(keyPattern, deleteHandler(ctx));
    }

    // OData navigation-property-path: /{Resource}('key')/{NavProp} — GET the related entity(ies) via the same
    // $expand resolution (Web API Core 2.1.0 §2.5.10.2). One route per binding; the pattern is anchored so it
    // never collides with the keyPattern read route above. Registered read-only (nav-path writes are out of scope).
    for (const binding of navigationBindings) {
      const navPattern = new RegExp(`^/${resource}\\((?:[^/]*)\\)/${binding.name}$`);
      router.get(navPattern, navigationPropertyHandler(ctx, binding));
    }

    console.log(
      `  Registered routes for ${resource} (${fields.length} fields, key: ${keyField}${isReadOnly ? ', read-only' : ''}, navProps: ${navigationBindings.map(b => b.name).join(', ') || 'none'})`
    );
  }

  return router;
};
