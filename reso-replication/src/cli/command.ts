/**
 * The `reso-replicate` command line: the engine from a shell, for a person or an agent.
 *
 * ```
 * reso-replicate replicate --url <service root> [--state <dir>] [--models A,B] [--strategies a,b] [--validate]
 *                          [--strict] [--out <dir>] [--json]
 * reso-replicate replicate --rcf <file, zip or directory> [--dd-version <x.y>] [--state <dir>] [--validate] ...
 * reso-replicate validate  --rcf <file, zip or directory> | --url <service root>  [--strict] [--out <dir>] [--json]
 * reso-replicate audit     --url <service root> --state <dir> --model <Model> [--method counts|keys] [--json]
 * reso-replicate events    --state <dir> --consumer <name> [--limit <n>] [--commit] [--json]
 * ```
 *
 * A run with `--state` keeps its records, events and positions in that directory, so the same command run again
 * resumes where it stopped. The bearer token is read from the environment variable that `--token-env` names
 * (`RESO_TOKEN` by default) and is never printed. Metadata comes from `--metadata <file>`, or else the service's
 * `$metadata`, or for RESO Common Format files the Data Dictionary reference for the version their context names.
 *
 * `--json` writes one JSON object per line: each event as it happens, then a `result` line.
 */

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { type AuditMethod, type AuditResult, mergeAudit } from '../audit/merge-audit.js';
import { DEFAULT_PAGE_SIZE, DEFAULT_RECORD_LIMIT, STRATEGIES, type StrategyName, ddPlans } from '../engine/plans.js';
import { type RunResult, type RunSource, replicate } from '../engine/run.js';
import { jsonLine, progressHook } from '../hooks/progress.js';
import { buildModel } from '../model/build-model.js';
import { referenceModel, referencePath } from '../model/reference.js';
import type { EngineModel } from '../model/types.js';
import { writeEngineFiles } from '../output/files.js';
import { type HttpClient, type HttpTextClient, createHttpClient } from '../sources/http.js';
import { openRcfInput, scanRcfInput } from '../sources/rcf-read.js';
import { planRcf, rcfSource, rcfVersion } from '../sources/rcf.js';
import { type WalkPlan, nextLinkOf, onServiceOrigin, recordsOf } from '../sources/walks.js';
import { openJournalStore } from '../state/journal-store.js';
import { createMemoryStore } from '../state/memory-store.js';
import type { StateStore } from '../state/types.js';
import { type Findings, createFindings } from '../validate/findings.js';
import { type RecordValidator, createValidator } from '../validate/schema.js';

/** Exit codes. */
export const EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  stoppedStrict: 3,
  notAuditable: 4,
  findings: 5
} as const;

export const DEFAULT_TOKEN_ENV = 'RESO_TOKEN';

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export const USAGE = `reso-replicate: replicate a RESO Web API or RESO Common Format files, audit what is held, and read
change events.

Commands
  replicate   Walk the service, or read the files, and hold every record. With --state, the same command again resumes.
  validate    replicate --validate, failing (exit 5) when a record or payload has an error, or no record was read.
  audit       Reconcile the records held for one model with the server, and hold what changed.
  events      Read the change events a consumer has not read yet.

Options
  --url <service root>       The RESO Web API service root.
  --rcf <path>               RESO Common Format payloads: a .json file, a .zip or a directory of either.
  --dd-version <x.y>         The Data Dictionary version of --rcf input (default: the first payload's context).
  --metadata <file>          CSDL metadata; default: the service's $metadata, or for --rcf the Data Dictionary
                             reference for the version.
  --token-env <name>         The environment variable holding the bearer token (default ${DEFAULT_TOKEN_ENV}).
  --state <dir>              Where records, events and positions are kept. Without it a run is held in memory.
  --json                     One JSON object per line: each event, then a result line.

replicate
  --models <A,B>             The models to walk (default: every entity set, or every payload).
  --strategies <a,b>         ${Object.values(STRATEGIES).join(', ')} (default: all three).
  --expand <how>             each, together or none (default each).
  --page-size <n>            Records per page (default ${DEFAULT_PAGE_SIZE}).
  --limit <n>                Top-level records per walk (default ${DEFAULT_RECORD_LIMIT}).
  --filter <expr>            A filter every request carries.
  --delay-ms <n>             A pause between requests.
  --validate                 Validate every record against the metadata and the Lookup Resource.
  --strict                   Stop at the end of the first page with a schema error; with --rcf, before
                             reading a record when a payload's context has one.
  --out <dir>                Write Availability.json, RequestSummary.json and the findings here.

audit
  --model <Model>            The model to audit (a single-field key).
  --method <counts|keys>     counts: compare keys only where range counts differ; keys: every key.
                             Default: counts for a numeric key, keys otherwise.
  --filter <expr>            The filter the model was replicated with.

events
  --consumer <name>          Whose position to read from.
  --limit <n>                At most this many events.
  --commit                   Move the consumer's position past the events printed.

Exit codes
  0 done · 1 failed · 2 usage · 3 stopped by --strict on a schema error · 4 the model cannot be audited
  5 validate found an error, or read no record`;

const OPTIONS = {
  url: { type: 'string' },
  rcf: { type: 'string' },
  'dd-version': { type: 'string' },
  metadata: { type: 'string' },
  'token-env': { type: 'string' },
  state: { type: 'string' },
  json: { type: 'boolean' },
  models: { type: 'string' },
  strategies: { type: 'string' },
  expand: { type: 'string' },
  'page-size': { type: 'string' },
  limit: { type: 'string' },
  filter: { type: 'string' },
  'delay-ms': { type: 'string' },
  validate: { type: 'boolean' },
  strict: { type: 'boolean' },
  out: { type: 'string' },
  model: { type: 'string' },
  method: { type: 'string' },
  consumer: { type: 'string' },
  commit: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

/** A mistake in how the command was called: printed with the usage, exit 2. */
const usageError = (message: string): Error => Object.assign(new Error(message), { name: 'UsageError' });
const isUsageError = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'UsageError' || ('code' in error && String(error.code).startsWith('ERR_PARSE_ARGS')));

const required = (values: Values, name: 'url' | 'state' | 'model' | 'consumer'): string => {
  const value = values[name];
  if (value === undefined || value === '') throw usageError(`--${name} is required.`);
  return value;
};

const count = (values: Values, name: 'page-size' | 'limit' | 'delay-ms'): number | undefined => {
  const text = values[name];
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) throw usageError(`--${name} must be a whole number, not ${text}.`);
  return value;
};

const list = (text: string | undefined): ReadonlyArray<string> | undefined =>
  text === undefined
    ? undefined
    : text
        .split(',')
        .map(item => item.trim())
        .filter(item => item.length > 0);

const STRATEGY_NAMES: ReadonlySet<string> = new Set(Object.values(STRATEGIES));
const isStrategy = (name: string): name is StrategyName => STRATEGY_NAMES.has(name);

const strategiesOf = (values: Values): ReadonlyArray<StrategyName> | undefined => {
  const names = list(values.strategies);
  if (names === undefined) return undefined;
  const unknown = names.filter(name => !isStrategy(name));
  if (unknown.length > 0) throw usageError(`Unknown strategy ${unknown.join(', ')}; use ${[...STRATEGY_NAMES].join(', ')}.`);
  return names.filter(isStrategy);
};

const expandOf = (values: Values): 'each' | 'together' | 'none' | undefined => {
  const expand = values.expand;
  if (expand === undefined || expand === 'each' || expand === 'together' || expand === 'none') return expand;
  throw usageError(`--expand must be each, together or none, not ${expand}.`);
};

const methodOf = (values: Values): AuditMethod | undefined => {
  const method = values.method;
  if (method === undefined || method === 'counts' || method === 'keys') return method;
  throw usageError(`--method must be counts or keys, not ${method}.`);
};

const serviceRoot = (url: string): string => url.replace(/\/+$/, '');

/** The bearer credential from the environment. An empty variable is none, so `||`, not `??`. */
const bearerOf = (values: Values, io: CliIo): string | undefined => io.env[values['token-env'] ?? DEFAULT_TOKEN_ENV] || undefined;

/** The HTTP client every request goes through: it adds the bearer credential, paces, retries and waits out a 429. */
const httpOf = (values: Values, io: CliIo): HttpTextClient => {
  const bearer = bearerOf(values, io);
  const delayMs = count(values, 'delay-ms');
  return createHttpClient({
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(delayMs === undefined ? {} : { delayMs }),
    token: async () => bearer
  });
};

const loadEngine = async (values: Values, http: HttpTextClient): Promise<EngineModel> => {
  if (values.metadata !== undefined) return buildModel(await readFile(values.metadata, 'utf8'));
  const response = await http.getText(`${serviceRoot(required(values, 'url'))}/$metadata`, { Accept: 'application/xml' });
  return buildModel(response.text);
};

const openStore = async (values: Values): Promise<StateStore> =>
  values.state === undefined ? createMemoryStore() : openJournalStore({ directory: values.state });

/** Every value the Lookup Resource lists, by LookupName, read page by page. */
const lookupValues = async (http: HttpClient, root: string): Promise<ReadonlyMap<string, ReadonlySet<string>>> => {
  const read = async (url: string | undefined, values: Map<string, Set<string>>): Promise<ReadonlyMap<string, ReadonlySet<string>>> => {
    if (url === undefined) return values;
    const response = await http.getJson(url);
    for (const row of recordsOf(response.body)) {
      if (typeof row.LookupName !== 'string' || typeof row.LookupValue !== 'string') continue;
      values.set(row.LookupName, (values.get(row.LookupName) ?? new Set()).add(row.LookupValue));
    }
    const link = nextLinkOf(response.body);
    return read(link === undefined ? undefined : onServiceOrigin(link, root), values);
  };
  return read(`${root}/Lookup?$select=LookupName,LookupValue`, new Map());
};

const plural = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

const runSummary = (result: RunResult, held: number) => ({
  type: 'result',
  status: result.status,
  resumed: result.resumed,
  walks: result.walks.length,
  walksSkipped: result.walks.filter(walk => walk.end === 'skipped').length,
  walksFailed: result.walks.filter(walk => walk.end === 'error').length,
  recordsRead: result.walks.reduce((sum, walk) => sum + walk.records, 0),
  recordsHeld: held,
  recordsWithoutKey: result.recordsWithoutKey,
  recordsWithErrors: result.findings.totals().errors,
  recordsWithWarnings: result.findings.totals().warnings,
  payloadsWithErrors: result.findings.payloadTotals().errors,
  payloadsWithWarnings: result.findings.payloadTotals().warnings,
  errors: result.walks.flatMap(walk => (walk.error === undefined ? [] : [`${walk.walk}: ${walk.error}`]))
});

/** A run, prepared: its model, its walks, where it reads, and what was found before it. Close it when done. */
interface Prepared {
  readonly engine: EngineModel;
  readonly plans: ReadonlyArray<WalkPlan>;
  readonly source: RunSource;
  readonly validator?: RecordValidator;
  readonly findings: Findings;
  /** What the preparation found, printed before the run. */
  readonly notes: ReadonlyArray<string>;
  /** Fields the result line adds. */
  readonly summary: Readonly<Record<string, unknown>>;
  /** A run with no walk is still run: an RCF input whose payloads were all refused has findings to report. */
  readonly mayBeEmpty: boolean;
  readonly close: () => Promise<void>;
}

/** Options that only a Web API run reads. */
const WEB_API_ONLY = ['strategies', 'expand', 'limit', 'filter', 'delay-ms'] as const;

const prepareWebApi = async (values: Values, io: CliIo, validate: boolean): Promise<Prepared> => {
  const root = serviceRoot(required(values, 'url'));
  const http = httpOf(values, io);
  const engine = await loadEngine(values, http);
  const stringLookups = validate && engine.models.has('Lookup') ? await lookupValues(http, root) : undefined;
  const filter = values.filter;
  const plans = ddPlans(engine, {
    ...(strategiesOf(values) === undefined ? {} : { strategies: strategiesOf(values) }),
    ...(list(values.models) === undefined ? {} : { models: list(values.models) }),
    ...(expandOf(values) === undefined ? {} : { expand: expandOf(values) }),
    ...(count(values, 'page-size') === undefined ? {} : { pageSize: count(values, 'page-size') }),
    ...(count(values, 'limit') === undefined ? {} : { limit: count(values, 'limit') }),
    ...(filter === undefined ? {} : { filter })
  });
  return {
    engine,
    plans,
    source: { http, serviceRoot: root },
    ...(validate
      ? {
          validator: createValidator(engine, { acquisition: 'transport', ...(stringLookups ? { stringLookupValues: stringLookups } : {}) })
        }
      : {}),
    findings: createFindings(),
    notes: validate
      ? [
          stringLookups === undefined
            ? 'The metadata declares no Lookup Resource: string lookup values are not checked.'
            : `Lookup Resource: ${plural(
                [...stringLookups.values()].reduce((sum, set) => sum + set.size, 0),
                'value'
              )} in ${plural(stringLookups.size, 'lookup')}.`
        ]
      : [],
    summary: {},
    mayBeEmpty: false,
    close: async () => undefined
  };
};

/** The model an RCF run validates against: `--metadata`, or the Data Dictionary reference for the run's version. */
const rcfEngine = async (values: Values, version: string | undefined): Promise<EngineModel> => {
  if (values.metadata !== undefined) return buildModel(await readFile(values.metadata, 'utf8'));
  if (version === undefined) throw usageError('No payload names a Data Dictionary version: give --dd-version or --metadata.');
  if (referencePath(version) === undefined) throw usageError(`There is no Data Dictionary ${version} reference: give --metadata.`);
  return referenceModel(version);
};

const prepareRcf = async (path: string, values: Values, validate: boolean): Promise<Prepared> => {
  const given = WEB_API_ONLY.filter(name => values[name] !== undefined);
  if (given.length > 0) throw usageError(`${given.map(name => `--${name}`).join(', ')} read a Web API, not --rcf.`);
  const input = await openRcfInput(path);
  try {
    const headers = await scanRcfInput(input);
    if (headers.length === 0) {
      throw new Error(`${path} holds no RCF payload: no file carries an "@reso.context" or "@odata.context" and records.`);
    }
    const version = values['dd-version'] ?? rcfVersion(headers);
    const engine = await rcfEngine(values, version);
    const planning = planRcf(engine, headers, {
      ...(version === undefined ? {} : { version }),
      pageSize: count(values, 'page-size') ?? DEFAULT_PAGE_SIZE
    });
    const models = list(values.models);
    const plans = models === undefined ? planning.plans : planning.plans.filter(plan => models.includes(plan.model.name));
    // A payload that was not read is always reported. What is wrong with a payload that was read is a validation finding.
    const refused = new Set(planning.refused);
    const findings = createFindings();
    for (const finding of planning.findings) {
      if (validate || refused.has(finding.source)) findings.addPayload(finding.model, finding.source, finding.violations);
    }
    return {
      engine,
      plans,
      source: { source: rcfSource(input) },
      ...(validate ? { validator: createValidator(engine, { acquisition: 'rcf' }) } : {}),
      findings,
      notes: [
        `RCF input: ${plural(headers.length, 'payload')} in ${plural(input.entries.length, 'file')}, ` +
          `Data Dictionary ${version ?? 'version not given'}, ${plural(planning.refused.length, 'payload')} not read.`
      ],
      summary: { payloads: headers.length, payloadsRefused: planning.refused.length },
      mayBeEmpty: true,
      close: input.close
    };
  } catch (error) {
    await input.close();
    throw error;
  }
};

/** Prepares the run a command line asks for: a Web API with `--url`, RCF files with `--rcf`. */
const prepare = (values: Values, io: CliIo, validate: boolean): Promise<Prepared> => {
  if (values.url !== undefined && values.rcf !== undefined) throw usageError('Give --url or --rcf, not both.');
  if (values.rcf !== undefined) return prepareRcf(values.rcf, values, validate);
  if (values.url === undefined) throw usageError('--url or --rcf is required.');
  return prepareWebApi(values, io, validate);
};

/** Runs a replication and reports it. `validating` makes any error a failing exit, as `validate` does. */
const runCommand = async (values: Values, io: CliIo, validating: boolean): Promise<number> => {
  const validate = validating || values.validate === true;
  const prepared = await prepare(values, io, validate);
  try {
    if (!values.json) for (const note of prepared.notes) io.stdout(note);
    if (prepared.plans.length === 0 && !prepared.mayBeEmpty) {
      throw usageError('Nothing to walk: no model matches --models, or no strategy fits.');
    }
    if (values.strict === true && prepared.findings.payloadTotals().errors > 0) {
      const summary = {
        type: 'result',
        status: 'stopped-strict',
        ...prepared.summary,
        payloadsWithErrors: prepared.findings.payloadTotals().errors
      };
      if (values.json) io.stdout(jsonLine(summary));
      else io.stdout(`stopped-strict: ${plural(summary.payloadsWithErrors, 'payload')} with errors; no record was read.`);
      return EXIT.stoppedStrict;
    }
    const store = await openStore(values);
    try {
      return await execute(values, io, prepared, store, validating);
    } finally {
      await store.close();
    }
  } finally {
    await prepared.close();
  }
};

const execute = async (values: Values, io: CliIo, prepared: Prepared, store: StateStore, validating: boolean): Promise<number> => {
  const { engine, plans } = prepared;
  const progress = progressHook(
    snapshot =>
      io.stdout(
        `${snapshot.currentStrategy ?? ''} ${plural(snapshot.totalRecords, 'record')}` +
          `${snapshot.throughput === null ? '' : `, ${snapshot.throughput}/s`}` +
          `${snapshot.meanResponseMs === null ? '' : `, ${snapshot.meanResponseMs} ms mean`}`
      ),
    { ...(io.now ? { now: io.now } : {}) }
  );
  const run = replicate({
    ...prepared.source,
    engine,
    plans,
    store,
    findings: prepared.findings,
    ...(prepared.validator ? { validator: prepared.validator } : {}),
    strict: values.strict === true
  });
  const drain = async (): Promise<RunResult> => {
    const step = await run.next();
    if (step.done === true) return step.value;
    if (values.json) io.stdout(jsonLine(step.value));
    else {
      progress(step.value);
      if (step.value.type === 'walk-end') {
        const { summary } = step.value;
        io.stdout(`${summary.walk}: ${summary.end}, ${plural(summary.records, 'record')}${summary.error ? ` (${summary.error})` : ''}`);
      }
    }
    return drain();
  };
  const result = await drain();
  const written = values.out === undefined ? [] : await writeEngineFiles(values.out, result);
  const models = [...new Set(plans.map(plan => plan.model.name))];
  const summary = {
    ...runSummary(
      result,
      models.reduce((sum, name) => sum + store.countKeys(name), 0)
    ),
    ...prepared.summary,
    files: written.map(file => file.name)
  };
  if (values.json) io.stdout(jsonLine(summary));
  else {
    io.stdout(
      `${summary.status}: ${plural(summary.walks, 'walk')} (${summary.walksSkipped} skipped, ${summary.walksFailed} failed), ` +
        `${plural(summary.recordsRead, 'record')} read, ${plural(summary.recordsHeld, 'record')} held, ` +
        `${summary.recordsWithErrors} with errors, ${summary.recordsWithWarnings} with warnings` +
        `${summary.payloadsWithErrors + summary.payloadsWithWarnings > 0 ? `; ${summary.payloadsWithErrors} payloads with errors, ${summary.payloadsWithWarnings} with warnings` : ''}.`
    );
    if (written.length > 0) io.stdout(`Wrote ${written.map(file => file.name).join(', ')} to ${values.out}.`);
    if (summary.resumed) {
      io.stdout(
        'Resumed: the counts, timing and findings above, and any files written, describe only what this run read, not the records read before it stopped.'
      );
    }
  }
  // Validation that read no record validated nothing, so it does not pass.
  const nothingRead = summary.recordsRead === 0;
  if (validating && nothingRead && !values.json) io.stdout('No record was read, so nothing was validated.');
  if (result.status === 'stopped-strict') return EXIT.stoppedStrict;
  if (result.status !== 'complete') return EXIT.failed;
  return validating && (nothingRead || summary.recordsWithErrors + summary.payloadsWithErrors > 0) ? EXIT.findings : EXIT.done;
};

const replicateCommand = (values: Values, io: CliIo): Promise<number> => runCommand(values, io, false);

const validateCommand = (values: Values, io: CliIo): Promise<number> => runCommand(values, io, true);

const auditCommand = async (values: Values, io: CliIo): Promise<number> => {
  const root = serviceRoot(required(values, 'url'));
  const directory = required(values, 'state');
  const model = required(values, 'model');
  const method = methodOf(values);
  const http = httpOf(values, io);
  const engine = await loadEngine(values, http);
  const store = await openJournalStore({ directory });
  try {
    const audit = mergeAudit({
      engine,
      http,
      serviceRoot: root,
      store,
      model,
      ...(method === undefined ? {} : { method }),
      ...(values.filter === undefined ? {} : { filter: values.filter })
    });
    const drain = async (): Promise<AuditResult> => {
      const step = await audit.next();
      if (step.done === true) return step.value;
      if (values.json) io.stdout(jsonLine(step.value));
      return drain();
    };
    const result = await drain();
    if (values.json) io.stdout(jsonLine({ type: 'result', ...result }));
    else {
      io.stdout(
        `${result.status}: ${result.model} by ${result.method}${result.rangeMismatch ? ' (the server placed keys in other ranges, so every key was compared)' : ''}, ` +
          `${plural(result.added, 'record')} added, ${plural(result.removed, 'record')} removed, ${result.kept} kept, ` +
          `${plural(result.requests, 'request')}.${result.error ? ` ${result.error}` : ''}`
      );
    }
    return result.status === 'complete' ? EXIT.done : result.status === 'not-auditable' ? EXIT.notAuditable : EXIT.failed;
  } finally {
    await store.close();
  }
};

const eventsCommand = async (values: Values, io: CliIo): Promise<number> => {
  const directory = required(values, 'state');
  const consumer = required(values, 'consumer');
  const limit = count(values, 'limit');
  const store = await openJournalStore({ directory });
  try {
    const from = store.cursor(consumer);
    const events = store.eventsAfter(from, limit);
    for (const event of events) {
      io.stdout(values.json ? jsonLine({ type: 'event', ...event }) : `${event.sequence} ${event.kind} ${event.model} ${event.recordKey}`);
    }
    const last = events[events.length - 1];
    if (values.commit === true && last !== undefined) await store.commit([{ op: 'setCursor', consumer, sequence: last.sequence }]);
    const summary = {
      type: 'result',
      consumer,
      from,
      events: events.length,
      committed: values.commit === true && last !== undefined,
      readableThrough: store.readableThrough()
    };
    io.stdout(
      values.json
        ? jsonLine(summary)
        : `${plural(events.length, 'event')} after ${from} for ${consumer}${summary.committed ? `; position now ${last?.sequence}` : ''}.`
    );
    return EXIT.done;
  } finally {
    await store.close();
  }
};

const COMMANDS: Readonly<Record<string, (values: Values, io: CliIo) => Promise<number>>> = {
  replicate: replicateCommand,
  validate: validateCommand,
  audit: auditCommand,
  events: eventsCommand
};

/** Runs the command line and returns the exit code. */
export const runCli = async (argv: ReadonlyArray<string>, io: CliIo): Promise<number> => {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    const [name] = positionals;
    if (values.help === true || name === 'help') {
      io.stdout(USAGE);
      return EXIT.done;
    }
    const command = name === undefined ? undefined : COMMANDS[name];
    if (command === undefined) throw usageError(name === undefined ? 'Name a command.' : `Unknown command ${name}.`);
    if (positionals.length > 1) throw usageError(`Unexpected ${positionals.slice(1).join(' ')}.`);
    return await command(values, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isUsageError(error)) {
      io.stderr(`${message}\n\n${USAGE}`);
      return EXIT.usage;
    }
    io.stderr(message);
    return EXIT.failed;
  }
};
