/**
 * Where a run reads its pages: a RESO Web API, or RESO Common Format files. A run asks a source for the pages of each
 * walk, from the start or from a position a previous run stored, and holds every page the same way whatever it came
 * from.
 */

import type { JsonValue } from '../identity/record-identity.js';
import type { ModelDef } from '../model/types.js';
import type { HttpClient } from './http.js';
import { type Page, type WalkPlan, serverCount, walk } from './walks.js';

export interface Source {
  /** What the records are read from, part of each model's view: a service root, or `rcf`. */
  readonly label: string;
  /** Pages are HTTP responses, timed in `RequestSummary.json`. */
  readonly overHttp: boolean;
  /** The pages of a walk, from the start or from a stored position. */
  readonly pages: (plan: WalkPlan, from?: JsonValue) => AsyncGenerator<Page>;
  /** How many records the source holds for a model, when it can say. */
  readonly count?: (model: ModelDef) => Promise<number | undefined>;
}

/** A RESO Web API. */
export const odataSource = (http: HttpClient, serviceRoot: string): Source => ({
  label: serviceRoot,
  overHttp: true,
  pages: (plan, from) => walk(http, serviceRoot, plan, from),
  count: model => serverCount(http, serviceRoot, model)
});
