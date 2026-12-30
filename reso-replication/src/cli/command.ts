/**
 * The `reso-replicate` command line: the engine from a shell, for a person or an agent.
 *
 * ```
 * reso-replicate replicate --url <service root> [--state <dir>] [--models A,B] [--strategies a,b] [--validate]
 *                          [--strict] [--out <dir>] [--json]
 * reso-replicate audit     --url <service root> --state <dir> --model <Model> [--method counts|keys] [--json]
 * reso-replicate events    --state <dir> --consumer <name> [--limit <n>] [--commit] [--json]
 * ```
 *
 * A run with `--state` keeps its records, events and positions in that directory, so the same command run again
 * resumes where it stopped. The bearer token is read from the environment variable that `--token-env` names
 * (`RESO_TOKEN` by default) and is never printed. Metadata comes from `--metadata <file>`, or else the service's
 * `$metadata`.
 *
 * `--json` writes one JSON object per line: each event as it happens, then a `result` line.
 */

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { type AuditMethod, type AuditResult, mergeAudit } from '../audit/merge-audit.js';
import { DEFAULT_PAGE_SIZE, DEFAULT_RECORD_LIMIT, STRATEGIES, type StrategyName, ddPlans } from '../engine/plans.js';
import { type RunResult, replicate } from '../engine/run.js';
import { jsonLine, progressHook } from '../hooks/progress.js';
import { buildModel } from '../model/build-model.js';
import type { EngineModel } from '../model/types.js';
import { writeEngineFiles } from '../output/files.js';
import { type HttpClient, type HttpTextClient, createHttpClient } from '../sources/http.js';
import { nextLinkOf, onServiceOrigin, recordsOf } from '../sources/walks.js';
import { openJournalStore } from '../state/journal-store.js';
import { createMemoryStore } from '../state/memory-store.js';
import type { StateStore } from '../state/types.js';
import { createValidator } from '../validate/schema.js';

/** Exit codes. */
export const EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  stoppedStrict: 3,
  notAuditable: 4
} as const;

export const DEFAULT_TOKEN_ENV = 'RESO_TOKEN';

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export const USAGE = `reso-replicate: replicate a RESO Web API, audit what is held, and read change events.

Commands
  replicate   Walk the service and hold every record. With --state, the same command again resumes.
  audit       Reconcile the records held for one model with the server, and hold what changed.
  events      Read the change events a consumer has not read yet.

Options
  --url <service root>       The RESO Web API service root.
  --metadata <file>          CSDL metadata; default: the service's $metadata.
  --token-env <name>         The environment variable holding the bearer token (default ${DEFAULT_TOKEN_ENV}).
  --state <dir>              Where records, events and positions are kept. Without it a run is held in memory.
  --json                     One JSON object per line: each event, then a result line.

replicate
  --models <A,B>             The models to walk (default: every entity set).
  --strategies <a,b>         ${Object.values(STRATEGIES).join(', ')} (default: all three).
  --expand <how>             each, together or none (default each).
  --page-size <n>            Records per page (default ${DEFAULT_PAGE_SIZE}).
  --limit <n>                Top-level records per walk (default ${DEFAULT_RECORD_LIMIT}).
  --filter <expr>            A filter every request carries.
  --delay-ms <n>             A pause between requests.
  --validate                 Validate every record against the metadata and the Lookup Resource.
  --strict                   Stop at the end of the first page with a schema error.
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
  0 done · 1 failed · 2 usage · 3 stopped by --strict on a schema error · 4 the model cannot be audited`;

const OPTIONS = {
  url: { type: 'string' },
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
  errors: result.walks.flatMap(walk => (walk.error === undefined ? [] : [`${walk.walk}: ${walk.error}`]))
});

const replicateCommand = async (values: Values, io: CliIo): Promise<number> => {
  const root = serviceRoot(required(values, 'url'));
  const http = httpOf(values, io);
  const engine = await loadEngine(values, http);
  const validate = values.validate === true;
  const stringLookups = validate && engine.models.has('Lookup') ? await lookupValues(http, root) : undefined;
  if (validate && !values.json) {
    io.stdout(
      stringLookups === undefined
        ? 'The metadata declares no Lookup Resource: string lookup values are not checked.'
        : `Lookup Resource: ${plural(
            [...stringLookups.values()].reduce((sum, set) => sum + set.size, 0),
            'value'
          )} in ${plural(stringLookups.size, 'lookup')}.`
    );
  }
  const filter = values.filter;
  const plans = ddPlans(engine, {
    ...(strategiesOf(values) === undefined ? {} : { strategies: strategiesOf(values) }),
    ...(list(values.models) === undefined ? {} : { models: list(values.models) }),
    ...(expandOf(values) === undefined ? {} : { expand: expandOf(values) }),
    ...(count(values, 'page-size') === undefined ? {} : { pageSize: count(values, 'page-size') }),
    ...(count(values, 'limit') === undefined ? {} : { limit: count(values, 'limit') }),
    ...(filter === undefined ? {} : { filter })
  });
  if (plans.length === 0) throw usageError('Nothing to walk: no model matches --models, or no strategy fits.');
  const store = await openStore(values);
  try {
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
      engine,
      http,
      serviceRoot: root,
      plans,
      store,
      ...(validate
        ? {
            validator: createValidator(engine, {
              acquisition: 'transport',
              ...(stringLookups ? { stringLookupValues: stringLookups } : {})
            })
          }
        : {}),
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
      files: written.map(file => file.name)
    };
    if (values.json) io.stdout(jsonLine(summary));
    else {
      io.stdout(
        `${summary.status}: ${plural(summary.walks, 'walk')} (${summary.walksSkipped} skipped, ${summary.walksFailed} failed), ` +
          `${plural(summary.recordsRead, 'record')} read, ${plural(summary.recordsHeld, 'record')} held, ` +
          `${summary.recordsWithErrors} with errors, ${summary.recordsWithWarnings} with warnings.`
      );
      if (written.length > 0) io.stdout(`Wrote ${written.map(file => file.name).join(', ')} to ${values.out}.`);
      if (summary.resumed) {
        io.stdout(
          'Resumed: the counts, timing and findings above, and any files written, describe only what this run read, not the records read before it stopped.'
        );
      }
    }
    return result.status === 'complete' ? EXIT.done : result.status === 'stopped-strict' ? EXIT.stoppedStrict : EXIT.failed;
  } finally {
    await store.close();
  }
};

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
