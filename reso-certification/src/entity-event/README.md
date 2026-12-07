# EntityEvent Compliance Testing (RCP-027)

Validates EntityEvent change tracking against the RESO EntityEvent specification. Tests that the server correctly records create, update, and delete events with monotonically increasing sequence numbers.

## Usage

```bash
# Observe mode – read-only, validates existing EntityEvent records
reso-cert entity-event --url https://api.example.com --auth-token TOKEN

# Full mode – creates, updates, and deletes a canary record, then verifies events
reso-cert entity-event --url https://api.example.com --auth-token TOKEN --mode full

# Use a config file
reso-cert entity-event --config sample-configs/entity-event-config.json
```

## Modes

| Mode | What It Does | Scenarios |
|------|-------------|-----------|
| **observe** (default) | Read-only – queries existing EntityEvent records and validates structure | 9 |
| **full** | Writes a canary record (create, update, delete) and verifies EntityEvent entries are generated | 12 |

## Scenarios

### Both Modes (9 scenarios)

| Scenario | What is Tested |
|----------|---------------|
| metadata-valid | EntityEvent entity type exists in `/$metadata` |
| read-only-enforced | POST, PATCH, DELETE to EntityEvent return 4xx (read-only) |
| event-structure | GET EntityEvent returns records with required fields |
| sequence-monotonic | `EntityEventSequence` values are strictly ascending |
| query-filter | `$filter=ResourceName eq 'Property'` works |
| query-orderby-top-skip | `$orderby`, `$top`, `$skip` work on EntityEvent |
| query-count | `$count=true` returns `@odata.count` |
| incremental-sync | Events after the newest one at the start: polled for (observe) or queried after the canary writes (full) |
| data-validation | The records sampled events point to: each is returned, or answers `HTTP 404` by key (see [Record Check](#record-check)) |

### Full Mode Only (3 additional scenarios)

| Scenario | What is Tested |
|----------|---------------|
| create-triggers-event | POST to writable resource creates an EntityEvent entry |
| update-triggers-event | PATCH to writable resource creates an EntityEvent with higher sequence |
| delete-triggers-event | DELETE creates an EntityEvent with higher sequence |

## Record Check

The `data-validation` scenario checks the records that the sampled events point to. The [EntityEvent specification](https://github.com/RESOStandards/transport/blob/main/proposals/entity-events.md) asks, for each record in a sample of events, that either the record is returned or an `HTTP 404` response says it is no longer available. The check asks in two steps:

1. **The query for several records comes first.** One `in` query per resource for the sampled keys, up to `--batch-size` keys per request, a single page. A record missing from the answer is never a failure. `@odata.nextLink` is not followed in this check.
2. **Each missing key is then asked for by itself,** `GET /Resource('key')`. The answer decides:

| Answer by Key | Result |
|---------------|--------|
| `HTTP 200` with the record | A valid sample. The record is validated like one from the query, but a validation failure in it is a warning, not a failure: earlier versions of the check never validated a record reached only by key, and a server that passed before must not fail on retest. |
| `HTTP 404` | A valid sample. The record is no longer available. |
| Anything else: another status, a timeout or a network error | A server error, reported as a warning that names the key and the status. It does not fail the check. |

A query for several records that does not answer `HTTP 200` is reported as a warning, and each of its keys is asked for by key.

The check fails when no sampled record gives a valid sample at all, from the query or by key: there is no valid sample to certify on (decided by the Transport Workgroup chair, 2026-11-30).

A `ResourceName` that is not found in the metadata is a warning that does not fail the check, and its records are not asked for.

In the report, `notFoundKeys` lists the keys that answered `HTTP 404` by key, and `eventsValidated` counts the records returned, by the query or by key.

## Pipeline

1. **Health check** – wait for server
2. **Resolve auth** – token or OAuth2
3. **Fetch metadata** – verify EntityEvent entity type exists
4. **Generate payloads** – canary write payload (full mode only)
5. **Run scenarios** – all applicable scenarios
6. **Write reports** – generic + detailed JSON reports

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `--mode` | observe | Testing mode: `observe` or `full` |
| `--writable-resource` | Property | Resource for canary writes in full mode |
| `--max-events` | 1000 | Max EntityEvent records to validate |
| `--batch-size` | 100 | Keys per batch fetch request |
| `--poll-interval` | 5000 | Milliseconds between incremental sync checks |
| `--poll-timeout` | 30000 | Max milliseconds to wait for new events |

## Files

```
src/entity-event/
├── test-runner.ts           # Runs all scenarios
├── data-validator.ts        # The record check
├── compliance-report.ts     # Generates Cert API compatible report
├── types.ts                 # EntityEvent-specific types
├── mock/
│   ├── server.ts            # Mock EntityEvent server for testing
│   └── handlers.ts          # Its routes, and the ways it can be told to misbehave
└── index.ts                 # Exports
```
