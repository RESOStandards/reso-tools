/**
 * Resources Web API Core does not test: EntityEvent and InternetTracking.
 *
 * Core reads a resource by sampling its records and choosing fields from them, and its scenarios lean on
 * ModificationTimestamp and on a string key. EntityEvent and InternetTracking have no ModificationTimestamp (Data
 * Dictionary 2.0 and 2.1), and the key of EntityEvent, EntityEventSequence, is an Edm.Int64. Josh, 2026-12-29:
 * "we should ignore EntityEvent entirely in Core. Separate endorsement", and "I'm inclined not to test
 * InternetTracking on Core".
 *
 * Core makes no request to either. Each is still reported, as not tested, so it never drops silently out of a run. A
 * server that has nothing else Core can certify is sent to the endorsement that applies (`instead`): EntityEvent to the
 * EntityEvent endorsement, InternetTracking to the Data Dictionary (Josh: "if all they have is EntityEvent and nothing
 * else that can be sampled for Core, then we could just tell them to use the EE endorsement instead"; "For
 * InternetTracking we could just tell them to test DD").
 */

interface NotTested {
  /** Why Core does not test the resource, in the words the provider sees. */
  readonly reason: string;
  /** What to run instead when the server has nothing else Core can certify. */
  readonly instead: string;
}

const NOT_TESTED: Readonly<Record<string, NotTested>> = {
  EntityEvent: {
    reason: 'EntityEvent is certified by its own endorsement, so Web API Core does not test it.',
    instead: 'It declares EntityEvent, which is certified by its own endorsement: run the EntityEvent endorsement instead.'
  },
  InternetTracking: {
    reason: 'InternetTracking has no ModificationTimestamp, so Web API Core does not test it.',
    instead: 'It declares InternetTracking, which Web API Core does not test: run the Data Dictionary endorsement instead.'
  }
};

const notTestedOf = (resource: string): NotTested | undefined => (Object.hasOwn(NOT_TESTED, resource) ? NOT_TESTED[resource] : undefined);

export const NOT_TESTED_BY_CORE: ReadonlyArray<string> = Object.keys(NOT_TESTED);

export const isNotTestedByCore = (resource: string): boolean => notTestedOf(resource) !== undefined;

/** Why Core does not test a resource, in the words the provider sees; undefined for a resource Core tests. */
export const notTestedReason = (resource: string): string | undefined => notTestedOf(resource)?.reason;

/** What a server should run instead when this resource is all it has for Core; undefined for a resource Core tests. */
export const notTestedInstead = (resource: string): string | undefined => notTestedOf(resource)?.instead;
