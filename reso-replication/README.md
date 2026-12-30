# RESO Replication

Replicate records from a RESO Web API or from RESO Common Format files, hold each one by its key and a hash of its content, resume after a stop, audit what is held against the server and validate every record against the metadata.

> **Status:** 0.1.0, in development and not yet published to npm. Build it from the [`reso-tools`](https://github.com/RESOStandards/reso-tools) monorepo.

Moving from `reso-cert replicate` or `reso-cert rcf`? See [Moving from reso-cert to reso-replicate](MIGRATING.md).

## What It Does

- **Walks** a service by one of three strategies: newest first by `ModificationTimestamp` and key, following `@odata.nextLink`, or following `@odata.nextLink` over records modified since a cutoff. The timestamp walk asks for the records after the last one it holds, by timestamp and then key, so no record is read twice or skipped at a page boundary, even when more records share one timestamp than a page holds.
- **Reads** RESO Common Format (RCF) payloads from a `.json` file, a `.zip` or a directory of either, streaming each payload's records a page at a time, so a large file is not read into memory whole. Each payload is checked for its `@reso.context` and validated against the model its context names.
- **Holds** every record by its key, with a SHA-256 hash of its content. A record seen again unchanged writes nothing; a new or changed record is held with an upsert event.
- **Resumes.** Each page is written in one batch: its records, their events and the walk's new position. A position is never written ahead of the records it covers, so a run stopped at any point resumes from the last page it holds.
- **Audits** the records held for a model against what the server serves now, and holds what changed: records the server added are fetched, and records it no longer serves are removed with a delete event.
- **Validates** every record against the CSDL metadata, and string lookups against the Lookup Resource. Enumerations are found from the metadata alone: a declared `EnumType`, or an `Edm.String` field with a `RESO.OData.Metadata.LookupName` annotation.
- **Reports** in the report format: `Availability.json`, `RequestSummary.json` and the schema findings.
- **Tells** a person or a program what it is doing: every step is an event, with a progress hook in the desktop client's shape, JSON lines for agents and a command line.

Without a validator, a run is pure replication.

## Command Line

The examples read the reference server on its default port. To start one with its seed data:

```bash
cd reso-reference-server
docker compose up -d
docker compose --profile seed up seed
```

The command is `reso-replicate` once the package is installed. From this package's folder in the monorepo, build it and run the built file:

```bash
npm install && npm run build
```

Replicate Property into a state folder, validate every record and write the report files:

```bash
node dist/cli/main.js replicate --url http://localhost:8080 --state ./state \
  --models Property --strategies next-link --expand none --validate --out ./report
```

Run the same command again and it resumes: a walk it finished is skipped. A resumed run's counts, timing and findings, and the report files it writes, cover only what that run read. It says so on its last line, its `--json` result line carries `"resumed": true` and `replication-summary.json` carries `"Resumed": true`. Then reconcile what is held with the server:

```bash
node dist/cli/main.js audit --url http://localhost:8080 --state ./state --model Property
```

And read the change events a consumer has not read yet, moving its position past them:

```bash
node dist/cli/main.js events --state ./state --consumer my-app --limit 100 --commit
```

`--json` writes one JSON object per line: each event as it happens, then a `result` line. The bearer token is read from the environment variable `RESO_TOKEN`, or the one `--token-env` names, and is never printed. `--help` lists every option.

### RESO Common Format Files

`--rcf` reads payloads from files in place of `--url`. Validate a folder of payloads against the Data Dictionary reference for the version their `@reso.context` names:

```bash
node dist/cli/main.js validate --rcf ./payloads --out ./report
```

`validate` is `replicate --validate` that fails when a record or a payload has an error, or when no record was read. `--dd-version` names the Data Dictionary version when the payloads do not, and `--metadata` validates against a CSDL file of your own in place of the reference. A payload whose context names no resource the metadata defines is not read, and is reported. Every walk is resumable, as it is over the Web API: a stopped run continues from the last page it holds.

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed: a walk or the audit failed, or another error |
| 2 | Usage: the command was not called correctly |
| 3 | Stopped by `--strict` at a page with a schema error, or before reading an RCF payload when one has an error |
| 4 | The model cannot be audited |
| 5 | `validate` found an error, or read no record |

## Library

```typescript
import {
  buildModel,
  createHttpClient,
  createValidator,
  ddPlans,
  openJournalStore,
  progressHook,
  runToEnd,
  writeEngineFiles
} from '@reso-standards/reso-replication';

const serviceRoot = 'http://localhost:8080';
const engine = buildModel(await (await fetch(`${serviceRoot}/$metadata`)).text());
const store = await openJournalStore({ directory: './state' });

const result = await runToEnd(
  {
    engine,
    http: createHttpClient({ token: async () => process.env.RESO_TOKEN }),
    serviceRoot,
    plans: ddPlans(engine, { models: ['Property'], expand: 'none' }),
    store,
    validator: createValidator(engine, { acquisition: 'transport' })
  },
  progressHook(progress => console.log(`${progress.totalRecords} records`))
);

await writeEngineFiles('./report', result);
await store.close();
```

`replicate` is the same run as an async generator, for a caller that wants each event as it happens or to stop the run. `mergeAudit` and `auditToEnd` are the audit, in the same two forms.

RESO Common Format files are a source of their own. `planRcf` plans one walk per payload and reports, per payload, what its context check found:

```typescript
import {
  createFindings,
  createValidator,
  openJournalStore,
  openRcfInput,
  planRcf,
  rcfSource,
  rcfVersion,
  referenceModel,
  runToEnd,
  scanRcfInput,
  writeEngineFiles
} from '@reso-standards/reso-replication';

const input = await openRcfInput('./payloads');
const headers = await scanRcfInput(input);
const engine = await referenceModel(rcfVersion(headers) ?? '2.1');
const planning = planRcf(engine, headers);
const findings = createFindings();
for (const finding of planning.findings) findings.addPayload(finding.model, finding.source, finding.violations);

const store = await openJournalStore({ directory: './state' });
const result = await runToEnd({
  engine,
  source: rcfSource(input),
  plans: planning.plans,
  store,
  findings,
  validator: createValidator(engine, { acquisition: 'rcf' })
});

await writeEngineFiles('./report', result);
await store.close();
await input.close();
```

## How State Is Kept

A store holds the records, the change events about them, where each walk got to and where each consumer got to. Every change is a batch that is applied whole or not at all. `openJournalStore` keeps a journal on disk: each batch is written as one line and flushed before it is applied, a torn last line is dropped when the store is opened, and a snapshot replaces the journal when it grows large. `createMemoryStore` holds the same in memory.

A change event is a pointer to a record, with the hash the record had. A consumer reads the events after its position, and a record's events can be compacted to the latest one, so a reader always converges on the records held. Events carry what wrote them: a walk, an EntityEvent pulse or the audit.

A store holds one view of each model: one source, one credential label and one field list. A run that reads a model from another view is refused, because hashes from two views cannot be compared.

## The Merge Audit

The audit counts both sides over a range of the key: the store's records, and the server's with `$count`. A range whose counts agree is taken as agreeing. A range whose counts differ is split at the middle key held, and small ranges are compared key by key.

A record is removed only when the server, asked for that one key, does not return it. No ordering, paging or listing problem on the server can remove a record it still serves; at worst, the audit misses a change.

Counts that agree are not proof:

- A record added and another removed in the same range cancel out. The counts are exact when every record the server serves is already held, as it is right after a catch-up walk: then the only difference left is a removal.
- Ranges compare only when both sides order keys alike, and a database collation can order strings differently from the client (letter case, punctuation).

So counts are the default only for a numeric key. Any other key is compared key by key unless `method: 'counts'` is asked for. With counts, a leaf that shows the two sides place keys in different ranges makes the audit compare every key, and the result says so (`rangeMismatch`).

The audit keeps no position. Run again, it finds nothing left to do.

## Validation

`createValidator` checks every value against its declared type and range, dates and date-times against their formats, strings against their length, decimals of scale 0 against their precision and enumerations against their members. The scale of other decimals is not checked.

Records arriving over the Web API (`acquisition: 'transport'`) are held to the metadata strictly: each of those checks is an error, and so is a field the metadata does not declare. Given the Lookup Resource's values (`stringLookupValues`), a string lookup must be one of the values listed for its LookupName, and a LookupName with no values listed accepts none.

RCF payloads (`acquisition: 'rcf'`) are taken as the Data Dictionary allows them to be extended: a local field and a value outside an enumeration's members are accepted, and a length or precision past the declared one is a warning. Every declared field is still held to its type, range and format.

Findings are counted per model, field and rule, in distinct records, with a few sample values and keys each.

## Progress

`createProgressTracker` folds run events into the replication progress shape the desktop client renders: records and bytes per resource, the mean response time, records per second, and the slow responses. A response is slow when it is more than two standard deviations above its resource's running mean, once the resource has three timed responses. `progressHook` passes a snapshot on at most once a second and at the end of every walk, and `jsonLine` writes any event as one line of JSON.

## Tests

```bash
npm test
```

The tests run offline against an in-memory OData server and against the reference server on SQLite, started in-process.
