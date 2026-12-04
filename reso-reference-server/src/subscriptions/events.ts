/**
 * Reading the EntityEvent Resource on behalf of a subscription: the events that match its filter and follow its
 * position (RCP-49, Section 2.4), and the checks a filter has to pass before it is saved.
 */

import { LexerError, ParseError, parseFilter } from '@reso-standards/odata-expression-parser';
import type { DataAccessLayer, EntityRecord, ResourceContext } from '../db/data-access.js';

export interface EventReader {
  /** The EntityEventSequence of the most recent event, or 0 when the log is empty. */
  readonly latestSequence: () => Promise<number>;
  /** The events after a position that match a filter, in ascending order of EntityEventSequence. */
  readonly eventsAfter: (filter: string | null, sequence: number, top: number, skip?: number) => Promise<ReadonlyArray<EntityRecord>>;
  /** Why a filter cannot be saved, or undefined when it can. */
  readonly filterProblem: (filter: string) => Promise<string | undefined>;
}

const SEQUENCE = 'EntityEventSequence';

/** A filter with its string literals removed, so a name inside quotes is not mistaken for a field. */
const withoutLiterals = (filter: string): string => filter.replace(/'(?:[^']|'')*'/g, "''");

/** The `$filter` for a subscription's events: after the position, and matching the saved filter when there is one. */
export const subscriptionFilter = (filter: string | null, sequence: number): string =>
  filter === null ? `${SEQUENCE} gt ${sequence}` : `${SEQUENCE} gt ${sequence} and (${filter})`;

export const createEventReader = (dal: DataAccessLayer, eventContext: ResourceContext): EventReader => ({
  latestSequence: async () => {
    const latest = await dal.queryCollection(eventContext, { $orderby: `${SEQUENCE} desc`, $top: 1, $select: SEQUENCE });
    return Number(latest.value[0]?.[SEQUENCE] ?? 0);
  },

  eventsAfter: async (filter, sequence, top, skip = 0) => {
    const result = await dal.queryCollection(eventContext, {
      $filter: subscriptionFilter(filter, sequence),
      $orderby: `${SEQUENCE} asc`,
      $top: top,
      ...(skip > 0 && { $skip: skip })
    });
    return result.value;
  },

  filterProblem: async filter => {
    if (filter.trim() === '') return 'EntityEventFilter is empty. Use null for every event.';
    // The position is the subscription's own EntityEventSequence, so the filter carries none (RCP-49, Section 2.4).
    if (new RegExp(`\\b${SEQUENCE}\\b`).test(withoutLiterals(filter))) {
      return `EntityEventFilter must not refer to ${SEQUENCE}: the position of the subscription is its own ${SEQUENCE} field.`;
    }
    try {
      parseFilter(filter);
      // Evaluating it once is how the server learns whether its backend can: an unknown field or an operator the
      // backend does not translate is refused here, not at the first delivery.
      await dal.queryCollection(eventContext, { $filter: subscriptionFilter(filter, 0), $top: 1 });
      return undefined;
    } catch (err) {
      if (err instanceof ParseError || err instanceof LexerError || err instanceof Error) {
        return `EntityEventFilter is not a filter this server can evaluate on the EntityEvent Resource: ${err.message}`;
      }
      throw err;
    }
  }
});
