/**
 * RESO Common Format as a source: each payload file is one walk, read in pages, so a run holds and validates RCF
 * records exactly as it holds and validates records read from a Web API.
 *
 * A walk's position is the number of records of its file already held, so a run stopped partway through a file resumes
 * at the next record, and a finished file is skipped. Resuming assumes the input has not changed since the position
 * was stored: a changed input belongs in a new state directory.
 *
 * What is wrong with a payload as a whole is found once, from the input alone, before any record is read: its
 * `@reso.context`, and whether it names a model the metadata declares. A payload that names none is not read, and is
 * reported under the resource it names, or under `_INVALID_` when its context names none, as the earlier validator
 * reported it.
 */

import type { JsonRecord, JsonValue } from '../identity/record-identity.js';
import type { EngineModel, ModelDef } from '../model/types.js';
import type { Violation } from '../validate/schema.js';
import { checkContext } from './rcf-context.js';
import { type RcfHeader, type RcfInput, readPayload } from './rcf-read.js';
import type { Source } from './source.js';
import type { Page, WalkPlan } from './walks.js';

/** The label of every RCF model's view: records from successive RCF inputs can be compared with each other. */
export const RCF_LABEL = 'rcf';

/** The model a payload is reported under when its context names no resource. */
export const INVALID_CONTEXT_MODEL = '_INVALID_';

/** The field a payload is reported under when it names no model the metadata declares. */
export const RESOURCE_FIELD = '@resource';

export const DEFAULT_RCF_PAGE_SIZE = 1000;

/** What is wrong with one payload as a whole. */
export interface PayloadFinding {
  readonly model: string;
  readonly source: string;
  readonly violations: ReadonlyArray<Violation>;
}

export interface RcfPlanning {
  /** One walk per payload whose model the metadata declares, in input order. */
  readonly plans: ReadonlyArray<WalkPlan>;
  /** One entry per payload with a finding. */
  readonly findings: ReadonlyArray<PayloadFinding>;
  /** The payloads not read, because they name no model the metadata declares. */
  readonly refused: ReadonlyArray<string>;
}

/** The version an RCF input implies: the one the first payload's context names. */
export const rcfVersion = (headers: ReadonlyArray<RcfHeader>): string | undefined =>
  headers.find(header => header.version !== undefined)?.version;

/** The model a context's resource names: the same name, or the only one that differs from it in case alone. */
const modelNamed = (engine: EngineModel, resource: string): ModelDef | undefined => {
  const exact = engine.models.get(resource);
  if (exact !== undefined) return exact;
  const matches = [...engine.models.values()].filter(model => model.name.toLowerCase() === resource.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
};

const unresolved = (header: RcfHeader): Violation => ({
  field: RESOURCE_FIELD,
  severity: 'error',
  rule: 'context',
  message: `The "@reso.context" value could not be resolved to a resource; the payload was not validated (found ${JSON.stringify(header.context)})`
});

const undeclared = (resource: string): Violation => ({
  field: RESOURCE_FIELD,
  severity: 'error',
  rule: 'context',
  message: `The resource "${resource}" is not defined in the metadata; the payload was not validated`
});

/** One payload, planned: a walk, a finding about the payload, or both; or refused, with its finding. */
interface Planned {
  readonly plan?: WalkPlan;
  readonly finding?: PayloadFinding;
  readonly refused?: string;
}

const hasError = (violations: ReadonlyArray<Violation>): boolean => violations.some(violation => violation.severity === 'error');

/**
 * The walks for an RCF input's payloads and what is wrong with each payload. `version` is the run's Data Dictionary
 * version, against which each context is checked.
 */
export const planRcf = (
  engine: EngineModel,
  headers: ReadonlyArray<RcfHeader>,
  options: { readonly version?: string; readonly pageSize?: number } = {}
): RcfPlanning => {
  const pageSize = options.pageSize ?? DEFAULT_RCF_PAGE_SIZE;
  const planned = headers.map((header): Planned => {
    const model = header.resource === undefined ? undefined : modelNamed(engine, header.resource);
    const context = checkContext({
      context: header.context,
      acquisition: 'rcf',
      ...(model === undefined ? {} : { resource: model.name }),
      ...(options.version === undefined ? {} : { version: options.version })
    });
    if (model === undefined) {
      // The context's own error, when it has one, is the record of this payload; a second would count it twice.
      const name = header.resource ?? INVALID_CONTEXT_MODEL;
      const violations = hasError(context)
        ? context
        : [...context, header.resource === undefined ? unresolved(header) : undeclared(header.resource)];
      return { finding: { model: name, source: header.source, violations }, refused: header.source };
    }
    const plan: WalkPlan = {
      name: `rcf:${header.source}`,
      model,
      expand: [],
      strategy: { kind: 'rcf', source: header.source, pageSize },
      limit: Number.POSITIVE_INFINITY
    };
    return { plan, ...(context.length === 0 ? {} : { finding: { model: model.name, source: header.source, violations: context } }) };
  });
  return {
    plans: planned.flatMap(item => (item.plan === undefined ? [] : [item.plan])),
    findings: planned.flatMap(item => (item.finding === undefined ? [] : [item.finding])),
    refused: planned.flatMap(item => (item.refused === undefined ? [] : [item.refused]))
  };
};

const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The records of a file already held, from a stored position. */
const offsetOf = (plan: WalkPlan, from: JsonValue | undefined): number => {
  if (from === undefined) return 0;
  const offset = isRecord(from) ? from.offset : undefined;
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0) return offset;
  throw new Error(`${plan.name} has a stored position that is not an RCF position: ${JSON.stringify(from)}.`);
};

async function* rcfPages(input: RcfInput, plan: WalkPlan, from: JsonValue | undefined): AsyncGenerator<Page> {
  if (plan.strategy.kind !== 'rcf') throw new Error(`${plan.name} walks a Web API, not RESO Common Format files.`);
  const { source, pageSize } = plan.strategy;
  const entry = input.entry(source);
  if (entry === undefined) throw new Error(`${source} is not in ${input.path}.`);
  const start = offsetOf(plan, from);
  const page = (records: ReadonlyArray<JsonRecord>, at: number, next: JsonValue | undefined): Page => ({
    url: `${source}#${at}`,
    records,
    status: 0,
    ms: 0,
    bytes: 0,
    next
  });
  // Local to this walk: the records of the page being filled, where it starts, and how many records were read.
  const state = { records: [] as JsonRecord[], at: start, read: 0, payloads: 0 };
  for await (const payload of readPayload(entry)) {
    state.payloads += 1;
    for await (const record of payload.records) {
      const index = state.read;
      state.read += 1;
      if (index < start) continue;
      if (!isRecord(record)) throw new Error(`Record ${index + 1} of ${source} is not a JSON object.`);
      // A full page is given only once another record follows it, so the last page always ends the walk.
      if (state.records.length === pageSize) {
        yield page(state.records, state.at, { offset: index });
        state.records = [];
        state.at = index;
      }
      state.records.push(record);
    }
  }
  if (state.payloads === 0) throw new Error(`${source} is no longer an RCF payload.`);
  if (state.read < start) throw new Error(`${source} holds ${state.read} records, fewer than the ${start} already held.`);
  yield page(state.records, state.at, undefined);
}

/** RESO Common Format files, read from an input listed by `openRcfInput`. */
export const rcfSource = (input: RcfInput, options: { readonly label?: string } = {}): Source => ({
  label: options.label ?? RCF_LABEL,
  overHttp: false,
  pages: (plan, from) => rcfPages(input, plan, from)
});
