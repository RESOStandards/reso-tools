/**
 * Resources Web API Core does not sample or test.
 *
 * Core reads a resource by sampling its records and choosing fields from them, and its scenarios lean on
 * ModificationTimestamp and on a string key. EntityEvent and InternetTracking have no ModificationTimestamp (Data
 * Dictionary 2.0 and 2.1), and EntityEvent's key, EntityEventSequence, is an Edm.Int64. Josh, 2026-12-29: "we're trying
 * to use normal core sampling methods for EE. But, EE works differently from other resources in that there's no mod
 * timestamp. And it has a numeric key which no other resource does", and the direction for 0.14.0: "removing EE and
 * InternetTracking sampling from Core for testing". EntityEvent is certified by its own test (`reso-cert entity-event`).
 *
 * What stays: a resource here is still reported, as not tested, so it never drops silently out of a run. EntityEvent is
 * still a required resource at Core 2.1.0 (REQUIRED_RESOURCES_V21), so declaring it without serving it still fails
 * (serving.ts, decided from the metadata and the service document, with no request), and so does serving it empty,
 * which is read here with one request for one record instead of a sample.
 */

import { type ODataRequester, buildResourceUrl } from '../test-runner/index.js';
import type { EntityType } from '../test-runner/types.js';
import { originatingSystemScopeFor } from './queries.js';

/** The resources Core reports as not tested, and the reason each one gives the provider. */
const NOT_TESTED_REASONS: Readonly<Record<string, string>> = {
  EntityEvent:
    'EntityEvent has no ModificationTimestamp and its key, EntityEventSequence, is numeric, so Web API Core does not sample or test it. It is certified by the EntityEvent test.',
  InternetTracking: 'InternetTracking has no ModificationTimestamp, so Web API Core does not sample or test it.'
};

export const NOT_TESTED_BY_CORE: ReadonlyArray<string> = Object.keys(NOT_TESTED_REASONS);

export const isNotTestedByCore = (resource: string): boolean => Object.hasOwn(NOT_TESTED_REASONS, resource);

/** Why Core does not test a resource, in the words the provider sees; undefined for a resource Core tests. */
export const notTestedReason = (resource: string): string | undefined =>
  Object.hasOwn(NOT_TESTED_REASONS, resource) ? NOT_TESTED_REASONS[resource] : undefined;

/**
 * Whether the resource returns at least one record at the top level: one `$top=1` request, scoped to the run's
 * OriginatingSystem where the resource carries the field (as the sample fetch is). A response other than 200 counts as
 * no record, as it does for a sample, and a request that throws is left to the caller, as it is for a sample.
 */
export const hasTopLevelRecord = async (args: {
  readonly serverUrl: string;
  readonly resource: string;
  readonly entityType: EntityType;
  readonly authToken: string;
  readonly requester: ODataRequester;
  readonly originatingSystem?: { readonly name?: string; readonly id?: string };
}): Promise<boolean> => {
  const { clause } = originatingSystemScopeFor(args.entityType.properties, args.originatingSystem);
  const url = `${buildResourceUrl(args.serverUrl, args.resource)}?$top=1${clause ? `&$filter=${encodeURIComponent(clause)}` : ''}`;
  const response = await args.requester.request({ method: 'GET', url, authToken: args.authToken });
  const value = (response.body as { readonly value?: unknown } | null)?.value;
  return response.status === 200 && Array.isArray(value) && value.length > 0;
};
