# RESO Reference OData Server

A metadata-driven OData 4.01 reference server for the [RESO Data Dictionary](https://www.reso.org/data-dictionary/). Reads the RESO JSON metadata format and dynamically generates PostgreSQL tables, OData CRUD endpoints, EDMX metadata and OpenAPI documentation.

> **[User Guide](https://tools.reso.org/guides/reso-reference-server/)** – a task-oriented walk-through with realistic examples.

> **Use it as a package.** Also published to npm as `@reso-standards/reso-reference-server` – import `createApp`, `startServer` and `loadConfig` to embed a RESO OData server in your own Node process (handy for test harnesses). Running the server directly from the package (`npx`, no clone or Docker) is tracked in [#238](https://github.com/RESOStandards/reso-tools/issues/238).

## Quick Start (Docker)

The server supports three database backends: **PostgreSQL** (default), **MongoDB** and **SQLite**. Each has its own Docker Compose profile.

### PostgreSQL (Default)

```bash
cd reso-reference-server
docker compose up -d
```

This starts:
- **Server** at `http://localhost:8080` (OData API, `DB_BACKEND=postgres`)
- **PostgreSQL** at `localhost:5432`

Seed with test data:

```bash
docker compose --profile seed up seed
```

### MongoDB

```bash
cd reso-reference-server
docker compose --profile mongodb up -d mongodb server-mongo
```

This starts:
- **Server** at `http://localhost:8080` (OData API, `DB_BACKEND=mongodb`)
- **MongoDB** at `localhost:27017`

Seed with test data:

```bash
docker compose --profile mongodb --profile seed-mongo up seed-mongo
```

### SQLite

```bash
cd reso-reference-server
docker compose --profile sqlite up -d server-sqlite
```

This starts:
- **Server** at `http://localhost:8080` (OData API, `DB_BACKEND=sqlite`)
- No external database – SQLite file stored in a Docker volume

Seed with test data:

```bash
docker compose --profile sqlite --profile seed-sqlite up seed-sqlite
```

### Switching Between Backends

Stop the current backend and start the other:

```bash
# Stop everything and remove volumes
docker compose --profile mongodb --profile sqlite down -v

# Start with PostgreSQL
docker compose up -d
docker compose --profile seed up seed

# – or start with MongoDB – 
docker compose --profile mongodb up -d mongodb server-mongo
docker compose --profile mongodb --profile seed-mongo up seed-mongo

# – or start with SQLite – 
docker compose --profile sqlite up -d server-sqlite
docker compose --profile sqlite --profile seed-sqlite up seed-sqlite
```

### Verify

```bash
# Health check
curl http://localhost:8080/health

# OData metadata
curl http://localhost:8080/\$metadata

# Query Property records via the API
curl -H 'Accept: application/json' 'http://localhost:8080/Property?\$top=5&\$select=ListPrice,City,StateOrProvince'

# Create a Property record
curl -X POST http://localhost:8080/Property \
  -H "Content-Type: application/json" \
  -H "Prefer: return=representation" \
  -H "Authorization: Bearer test" \
  -d '{"ListPrice": 250000, "City": "Austin", "StateOrProvince": "TX", "PostalCode": "78701", "Country": "US", "BedroomsTotal": 3}'
```

Seeding loads a committed static data set (`seed-data/seed.json.gz`) via `POST /admin/seed`. The server inserts it through the DAL with FK links preserved: Office (17), Member (39), OUID (2), Teams (5), Property (50), plus child collections (Media, OpenHouse, Showing, Rooms, etc.) – 948 records total. The call is idempotent – it is a no-op once the server is already seeded.

### Reseed (Drop Existing Data)

```bash
docker compose down -v        # or: docker compose --profile mongodb down -v
docker compose up -d          # start your chosen backend
docker compose --profile seed up seed   # or: --profile mongodb --profile seed-mongo up seed-mongo
```

## Architecture

```
reso-reference-server/
├── src/             # Node/Express/TypeScript OData server source
├── tests/           # Vitest test suite (623 tests)
├── compliance/      # RESO compliance test infrastructure (Docker)
├── docker-compose.yml
└── CLAUDE.md        # Coding conventions
```

See also: the desktop certification app, distributed from [Releases](https://github.com/RESOStandards/reso-tools/releases/latest), which bundles a browser UI over this server.

The server is **metadata-driven**: it reads `server-metadata.json` (RESO Data Dictionary 2.0) at startup and dynamically:

1. Creates database schema (PostgreSQL tables, MongoDB collections/indexes or SQLite tables) for each target resource
2. Registers OData CRUD routes with proper headers, annotations and error format
3. Generates EDMX XML metadata at `/$metadata`
4. Generates OpenAPI 3.0 documentation at `/api-docs`

The `DataAccessLayer` interface abstracts persistence, allowing the same OData handlers to work with PostgreSQL, MongoDB or SQLite.

## Supported Resources

| Resource | Primary Key | Fields |
|----------|-------------|--------|
| Property | ListingKey | 652 |
| Member | MemberKey | 87 |
| Office | OfficeKey | 73 |
| Media | MediaKey | 41 |
| OpenHouse | OpenHouseKey | 33 |
| Showing | ShowingKey | 44 |
| PropertyGreenVerification | GreenVerificationKey | 15 |
| PropertyPowerProduction | PowerProductionKey | 12 |
| PropertyRooms | RoomKey | 19 |
| PropertyUnitTypes | UnitTypeKey | 17 |
| Teams | TeamKey | 45 |
| TeamMembers | TeamMemberKey | 21 |
| OUID | OUIDKey | 46 |

## OData Compliance

The server implements OData 4.01 features required by the RESO Web API Add/Edit Endorsement (RCP-010):

- `OData-Version: 4.01` response header
- `Prefer: return=representation` and `return=minimal` support
- `Location`, `EntityId`, `Preference-Applied` response headers
- `@odata.context`, `@odata.id`, `@odata.editLink`, `@odata.etag` annotations
- OData error format with `error.code`, `error.message`, `error.details[].target`
- OData key syntax by the key's type: `/{Resource}('{key}')` for a string key, `/{Resource}({key})` for a numeric key (see [Keys](#keys))
- Exact `Edm.Int64` values and the `IEEE754Compatible` format parameter (see [64-Bit Integers](#64-bit-integers))
- EDMX 4.0 metadata at `/$metadata`

### Keys

"How the key is referenced depends on its type" (Web API Core, Section 2.5.3). The server reads the key in a URL by the
type of the key property in the metadata it serves, in the literal forms of the OData 4.01 ABNF:

| Key type | Written | Example |
|----------|---------|---------|
| `Edm.String` | In single quotes, with any single quote inside it doubled | `/Property('abc')`, `/Member('O''Brien')` |
| `Edm.Byte`, `Edm.SByte`, `Edm.Int16`, `Edm.Int32`, `Edm.Int64`, `Edm.Decimal`, `Edm.Double`, `Edm.Single` | As a number, never in quotes | `/EntityEvent(123)` |
| `Edm.Boolean`, `Edm.Guid`, `Edm.Date`, `Edm.DateTimeOffset`, `Edm.TimeOfDay`, `Edm.Duration` | As a literal of the type, without quotes | `/{Resource}(01234567-89ab-cdef-0123-456789abcdef)` |

This holds for reading, updating and deleting a record and for a navigation property path such as
`/Property('abc')/Media`. The named form `/{Resource}({KeyField}={key})` is accepted too. A key of the wrong type or a
malformed one, such as `/EntityEvent('123')` or `/Property(123)`, is answered `400` with an OData error that says how a
key of that type is written. A well-formed key that no record has is answered `404`. The links the server writes
(`@odata.id`, `@odata.editLink`, the `Location` header and `ResourceRecordUrl`) follow the same rule.

### 64-Bit Integers

An `Edm.Int64` reaches 9223372036854775807, and a JavaScript number holds integers exactly only up to
9007199254740991 (2^53 - 1). The server keeps every `Edm.Int64` value exact on PostgreSQL, MongoDB and SQLite: in a
`$filter` literal (`EntityEventSequence gt 16306586587758593` compares with that integer, not with the nearest double),
in a key, in what it stores and in what it returns. By default a response carries such a value as a JSON number with
every digit, so a client has to read it with a parser that does not round.

`IEEE754Compatible=true` (OData JSON Format 4.01, Section 3.2) asks for `Edm.Int64` and `Edm.Decimal` values, and
`@odata.count`, as strings. A Data Dictionary numeric field with scale 0 is advertised as `Edm.Int64` and follows the
same rule. Ask for it in the `Accept` header or in `$format`, which takes precedence:

```bash
curl -H 'Accept: application/json;IEEE754Compatible=true' "http://localhost:8080/EntityEvent?\$top=1&\$count=true"
# Content-Type: application/json;IEEE754Compatible=true;charset=utf-8
# {"@odata.context":"...","value":[{"EntityEventSequence":"1", ...}],"@odata.count":"42"}

curl "http://localhost:8080/EntityEvent?\$top=1&\$format=application/json;IEEE754Compatible=true"
```

The response says so in its `Content-Type`. Without the parameter, or with `IEEE754Compatible=false`, every number is a
JSON number, as before. A request body may carry `Edm.Int64` and `Edm.Decimal` values as strings when its own
`Content-Type` has `IEEE754Compatible=true`; without it, a string in a numeric field is refused with `400`.

To try a client against sequences above 2^53 without writing that many events, set `ENTITY_EVENT_SEQUENCE_START`:

| Setting | Effect |
|---------|--------|
| `ENTITY_EVENT_SEQUENCE_START` | The least `EntityEventSequence` the server writes next, an integer from 1 to 9223372036854775807. Unset by default: the sequence starts at 1. Needs `ENTITY_EVENT=true`. |

```bash
# The first event is 16306586587758593, the next 16306586587758594, and so on
ENTITY_EVENT=true ENTITY_EVENT_SEQUENCE_START=16306586587758593 docker compose up -d
```

The sequence only moves forward: when the next sequence is already at or past the setting, as on a restart, nothing
changes. The setting is for development and tests. A production instance (`PRODUCTION_INSTANCE=true`) refuses it, and
so does a server with `ENTITY_EVENT_SUBSCRIPTIONS=true` when the value is above 9007199254740991, because a
subscription's position is exact only up to there.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/$metadata` | EDMX XML metadata document |
| GET | `/api-docs` | Swagger UI documentation |
| GET | `/health` | Health check |
| POST | `/oauth/token` | Mock OAuth2 token endpoint |
| GET | `/{Resource}` | Query collection (`$filter`, `$search`, `$select`, `$orderby`, `$top`, `$skip`, `$count`, `$expand`) |
| POST | `/{Resource}` | Create a new record |
| GET | `/{Resource}('{key}')` | Get a record by key (supports `$expand`). A numeric key is not quoted: `/{Resource}({key})` |
| GET | `/{Resource}('{key}')/{NavigationProperty}` | Get the records related to a record |
| PATCH | `/{Resource}('{key}')` | Update a record |
| DELETE | `/{Resource}('{key}')` | Delete a record |
| POST | `/admin/seed` | Load the committed static seed data set (idempotent) |
| DELETE | `/admin/data-generator/reset` | Truncate all resource data (schema preserved) |

## Serving Your Own Resources, Read-Only

Three settings let a deployment serve a chosen set of resources and nothing else:

| Setting | Effect |
|---------|--------|
| `RESOURCES` | The resources served, by name, comma-separated (for example `RESOURCES=OUID`). Defaults to the resources listed above. A listed resource needs fields in the metadata file (`METADATA_PATH`) to be served. |
| `READ_ONLY=true` | No `POST`, `PATCH` or `DELETE` route on any resource. |
| `PRODUCTION_INSTANCE=true` | A production instance serving real data rather than the self-contained reference server. It serves only the service document, `/$metadata`, the resource routes and `/health` (no Swagger UI, mock OAuth token endpoint, admin routes, outbound proxy, UI endpoints or static files), and it leaves the database as it finds it: no table, index or collection setup and no Lookup seeding at start, because a production database is set up and migrated separately. |

EntityEvent, and Lookup in `string` enum mode, are read-only whatever the settings. A `POST`, `PUT`, `PATCH` or
`DELETE` to either is answered `405 Method Not Allowed`, with an `Allow: GET` header and an OData error, with or
without `READ_ONLY`. Under `READ_ONLY`, a write to any other resource is answered 404.

`READ_ONLY` is separate from `PRODUCTION_INSTANCE`, so a production instance can accept changes later. Without these
settings the server behaves as before: a self-contained reference server that sets up its own database.

## EntityEvent Subscriptions (RCP-49, In Progress)

`ENTITY_EVENT_SUBSCRIPTIONS=true`, with `ENTITY_EVENT=true`, turns on a draft implementation of the
[EntityEvent Subscriptions and Filtering proposal](https://github.com/RESOStandards/transport/issues/142). The proposal
is not ratified, and this implementation follows its draft; it is off by default.

What it adds:

- **`EventTypes` in the EntityEvent Resource**, a string collection with the `EntityEventTypes` lookup, and `$filter`
  on it: `EventTypes/any(EventType: EventType eq 'Canceled')`. In this first phase the server assigns one type: an
  event is Canceled when the request set a status field to Canceled, and has no type otherwise. That rule is this
  server's own. Delete Compliance and Delete Fraud are in the lookup, and the server does not assign them on its own:
  a request does not say why a record was removed. A host that embeds the server can, with local event types.
- **Local event types**, for a host that embeds the server: `createApp({ config, localEventTypes })` takes a classifier
  and the local values it may name. The classifier is given each change (`action`, `resourceName`,
  `resourceRecordKey` and the fields the request set) and returns the types of its event, standard or local. The
  server lists the local values in the `EntityEventTypes` lookup with no StandardLookupValue, and drops any value the
  classifier names that the lookup does not list. In enum-type mode a local value must be an OData identifier.
- **The EntityEventSubscription Resource**: `POST`, `GET`, `PATCH` and `DELETE` with the Add/Edit responses. `ActiveYN`
  starts and stops a subscription. A subscription is visible only to the client whose token created it.
- **ETags and `If-Match`** on these routes: the ETag is the subscription's version, the same in every response for
  the same state. A `PATCH` or `DELETE` whose `If-Match` names an earlier version is answered `412`. The server moves
  a started subscription's position as it delivers, which changes the ETag; a client that gets `412` reads again.
- **Pull**: `GET /EntityEventSubscription('key')/EntityEvents` returns the events after the subscription's position that
  match its filter. Reading does not move the position; `PATCH` `EntityEventSequence` does.
- **Push**: a subscription with a `CallbackUrl` is delivered as signed `POST` requests, in order, one message at a time.
  Requests are signed with HMAC-SHA256 as the [Standard Webhooks](https://www.standardwebhooks.com/) specification
  defines (`webhook-id`, `webhook-timestamp`, `webhook-signature`). A delivery is authenticated by that signature
  alone: no `Authorization` header is sent. The secret is returned once, when it is created. Before the first
  delivery the endpoint has to answer a `webhook-challenge`.
- **Retries**: a failed delivery is sent again later, never before a `Retry-After` the endpoint gave. After
  `SUBSCRIPTION_MAX_ATTEMPTS`, or a `410`, the message goes to the dead-letter queue and the subscription is stopped with
  its position where delivery last succeeded.

A `CallbackUrl` has to be `https` and globally reachable: loopback, private, link-local and other special-purpose
addresses are refused, when the subscription is saved and again at every delivery, and redirects are not followed.

### What the Server Needs Before It Accepts a Subscription

- **Authorization.** A subscription belongs to the client whose token created it, so the server refuses to start with
  subscriptions on unless `AUTH_REQUIRED=true`. A development or test server can set `SUBSCRIPTION_DEVELOPMENT=true`
  instead; every caller without a token is then one shared client. That setting is refused on a production instance.
- **A key for signing secrets.** A signing secret is stored encrypted (AES-256-GCM), never as it is. The key is
  `SUBSCRIPTION_SECRET_KEY`, the base64 encoding of 32 random bytes (`openssl rand -base64 32`). Without it the server
  accepts no subscription with a `CallbackUrl`; subscriptions that are read still work. Each stored secret carries the
  id of the key that encrypted it, so a key can be replaced: set the new key, and list the old one in
  `SUBSCRIPTION_SECRET_PREVIOUS_KEYS` under its id until no secret names it. A secret that cannot be opened (stored
  before encryption, or by a key the server no longer has) is never used: its subscription cannot be started, a
  started one is stopped, and the consumer asks for a new secret with `PATCH` `{"SigningSecret": null}`.
  A host that embeds this server can pass its own key provider, for example envelope encryption with a key
  management service (`createKmsKeyProvider`), in place of the key from the settings.

| Setting | Effect |
|---------|--------|
| `SUBSCRIPTION_SECRET_KEY`, `SUBSCRIPTION_SECRET_KEY_ID`, `SUBSCRIPTION_SECRET_PREVIOUS_KEYS` | The key that encrypts signing secrets, the id stored with what it encrypts (a digest of the key when not given) and earlier keys as a JSON object of id to key. |
| `SUBSCRIPTION_QUEUE` | `local` (in memory, the default) or `sqs`. |
| `SQS_ENDPOINT`, `SQS_REGION`, `SQS_QUEUE_URL`, `SQS_DEAD_LETTER_QUEUE_URL` | The FIFO delivery queue and the FIFO dead-letter queue for `sqs`. With `SQS_ENDPOINT` set, the server uses placeholder credentials and reads no AWS configuration. |
| `SUBSCRIPTION_MAX_ATTEMPTS` (10), `SUBSCRIPTION_RETRY_BASE_SECONDS` (5), `SUBSCRIPTION_RETRY_MAX_SECONDS` (43200) | The retry schedule: the delay doubles from the base up to the maximum. |
| `SUBSCRIPTION_REQUEST_TIMEOUT_MS` (15000), `SUBSCRIPTION_BATCH_SIZE` (25), `SUBSCRIPTION_POLL_SECONDS` (2) | How long an endpoint has to answer, events per message and the long poll of the delivery loop. |
| `SUBSCRIPTION_SECRET_OVERLAP_SECONDS` (86400) | How long deliveries carry two signatures after a secret is replaced. |
| `SUBSCRIPTION_DEVELOPMENT=true` | A development or test server: subscriptions may run without required authorization, and test-only callback origins may be set. Refused on a production instance. |
| `SUBSCRIPTION_TEST_CALLBACK_ORIGINS` | Test only, with `SUBSCRIPTION_DEVELOPMENT=true`: loopback origins such as `http://127.0.0.1:9000` that are accepted although they are not `https` and not globally reachable. Anything but a loopback origin is refused. |
| `SUBSCRIPTION_WORKER=false` | Do not run the delivery loop in this process. |

### The Two Queues

The delivery loop has no timer of its own. It waits on the queue, and a retry is a message whose visibility timeout
has not ended yet.

- **`sqs`** is the queue for a deployment: its long poll ends by itself, so a retry goes out when it is due.
- **`local`** is in memory, for development and tests, and has no timer either. It hands a waiting message out at the
  first receive after its time has come, and a receive that is waiting is ended by a new event, a change to a
  subscription or another message, not by the clock. On a server where nothing else happens, a retry waits until
  something does. Its messages do not survive a restart; nothing is lost with them, because every message is built
  again from the subscription's position.

The queue for local use is ElasticMQ, an SQS-compatible container, in the `subscriptions` profile of
`docker-compose.yml`. It runs on this machine and involves no AWS account:

```bash
ENTITY_EVENT=true ENTITY_EVENT_SUBSCRIPTIONS=true SUBSCRIPTION_QUEUE=sqs docker compose --profile subscriptions up -d

# The queue tests against the container (skipped unless SQS_ENDPOINT is set)
SQS_ENDPOINT=http://localhost:9324 npx vitest run tests/subscription-sqs.integration.test.ts
```

One server process delivers. The guarantee that a consumer's change and a delivery's result do not overwrite each
other is kept within the process; several processes on one database would need it from the database.

### Dependency Added for Subscriptions

`@aws-sdk/client-sqs`, pinned to 3.1170.0 (published 2026-11-16), used only when `SUBSCRIPTION_QUEUE=sqs` and loaded
only then.

| Checked | Result, on 2026-12-03 |
|---------|--------|
| Known vulnerabilities | None reported by `npm audit` for it or for any package it brings in. |
| License | Apache-2.0. Of the 25 packages added: 23 Apache-2.0, 1 MIT, 1 0BSD. |
| Use | 21,259,344 downloads in the week of 2026-11-26 to 2026-12-02. |
| Maintenance | Published by AWS; the newest release, 3.1184.0, is dated 2026-12-02, and releases come every few days. The pin is deliberately not the newest. |
| Transitive dependencies | 25 packages in all, none with an install script, none native. |

## The Outbound Proxy

`/api/proxy?url=<target>` lets a browser UI call another server's API, which the browser cannot do directly (CORS). It
forwards a request only to a service root the server allows, and sends the caller's credentials only there:

- **`ALLOWED_SERVICE_ROOTS`**: the service roots it may forward to, comma-separated, for example
  `ALLOWED_SERVICE_ROOTS=https://api.example.com/odata,http://localhost:8080`. A request is forwarded when its origin
  matches a root and its path is the root's path or below it. Each root is checked at start, and a bad one stops the
  server with a message naming it.
- **An embedding host** can allow roots while the server runs: `createApp` returns `allowServiceRoot(root)` and
  `forgetServiceRoot(root)`, as the desktop does for each server it connects to.
- **Redirects** are followed one hop at a time, each checked as a new request. The credentials go only to the origin the
  caller asked for.
- **Link-local and cloud-metadata addresses** are never forwarded to.
- **With no roots allowed, the proxy forwards nothing.** `ALLOW_ANY_SERVICE_ROOT=true` restores the earlier behavior of
  forwarding to any http(s) URL. It is meant for compatibility only, and is logged as a warning at every start.

A production instance (`PRODUCTION_INSTANCE=true`) does not mount the proxy.

## Enumeration Modes

The server supports two enumeration representations via `ENUM_MODE` environment variable:

- **`string` (default)** – Enum fields use `Edm.String` with `LookupName` annotations. A Lookup Resource at `/Lookup` exposes all 3,788 valid values. Human-readable display names (e.g., "Active Under Contract").
- **`enum-type`** – Enum fields reference `Edm.EnumType` definitions in EDMX metadata. PascalCase member names (e.g., `ActiveUnderContract`). No Lookup Resource.

```bash
# Start in enum-type mode
ENUM_MODE=enum-type docker compose up -d --build

# Run compliance in enum-type mode
ENUM_MODE=enum-type docker compose --profile compliance-core up compliance-core
```

Both modes pass all Web API Core 2.1.0 compliance tests.

## Compliance Testing

The server includes Docker-based compliance testing against the [`@reso-standards/reso-certification`](https://tools.reso.org/packages/reso-certification/) test runner. Tests run against seeded data and validate OData protocol compliance, metadata structure, field mappings and query behavior.

### Web API Core 2.1.0

Validates OData query operations (`$filter`, `$select`, `$orderby`, `$top`, `$skip`, `$count`, `$expand`), response formats, metadata and service document compliance. Uses the `reso-cert core` pipeline from [`@reso-standards/reso-certification`](https://tools.reso.org/packages/reso-certification/).

**Current status: 219 passed, 0 failed, 112 skipped out of 331 required tests** (plus 12 of the 18 optional tests passed)

```bash
# PostgreSQL
docker compose up -d --build --wait
docker compose --profile seed up --exit-code-from seed
docker compose --profile compliance-core up --build --exit-code-from compliance-core

# MongoDB
docker compose --profile mongodb up -d --build --wait mongodb server-mongo
docker compose --profile mongodb --profile seed-mongo up seed-mongo
docker compose --profile mongodb --profile compliance-core-mongo up --build --exit-code-from compliance-core-mongo

# SQLite
docker compose --profile sqlite up -d --build --wait server-sqlite
docker compose --profile sqlite --profile seed-sqlite up seed-sqlite
docker compose --profile sqlite --profile compliance-core-sqlite up --build --exit-code-from compliance-core-sqlite
```

The run samples live server data to pick field values for each data type (integer, decimal, date, timestamp, single and multi-value lookups).

### Data Dictionary 2.0

Validates metadata compliance, field mappings and data availability against the RESO Data Dictionary 2.0 specification. Uses the `reso-cert dd` pipeline from [`@reso-standards/reso-certification`](https://tools.reso.org/packages/reso-certification/).

The profile runs with `--skip-variations`, because continuous integration has no Variations Service to reach. The variations step is reported as skipped, so the run is recorded as not eligible for certification.

**Current status: passed** – 14 resources, 1,090 fields and 3,788 lookups validated

```bash
# PostgreSQL
docker compose --profile compliance-dd up --build --exit-code-from compliance-dd

# MongoDB
docker compose --profile mongodb --profile compliance-dd-mongo up --build --exit-code-from compliance-dd-mongo

# SQLite
docker compose --profile sqlite --profile compliance-dd-sqlite up --build --exit-code-from compliance-dd-sqlite
```

### Web API Add/Edit (RCP-010)

Validates Create, Update and Delete operations with representation and minimal response modes. Uses the custom [`@reso-standards/reso-certification`](https://tools.reso.org/packages/reso-certification/) test runner.

**Current status: 8 passed, 0 failed**

```bash
# Docker
docker compose --profile compliance-addedit up --build --exit-code-from compliance-addedit

# Local CLI
cd ../reso-certification
npx reso-cert add-edit \
  --url http://localhost:8080 \
  --resource Property \
  --payloads ./sample-payloads \
  --actions create,update,delete \
  --create-formats representation,minimal \
  --update-formats representation,minimal \
  --auth-token test \
  --output-dir ./out \
  --spec-version 2.0.0
```

The `--output-dir` flag writes the report tree: `report.json` carries the machine-readable verdict and `report-detailed.json` adds the per-step and per-scenario detail, which is the shape the certification submission expects.

### EntityEvent (RCP-027)

Validates EntityEvent change tracking in full mode, which exercises the feed with canary writes rather than observing it read-only. Uses the `reso-cert entity-event` pipeline from [`@reso-standards/reso-certification`](https://tools.reso.org/packages/reso-certification/).

**Current status: 12 of 12 scenarios passed**

```bash
# PostgreSQL
docker compose --profile compliance-entity-event up --build --exit-code-from compliance-entity-event

# MongoDB
docker compose --profile compliance-entity-event-mongo up --build --exit-code-from compliance-entity-event-mongo

# SQLite
docker compose --profile compliance-entity-event-sqlite up --build --exit-code-from compliance-entity-event-sqlite
```

### CI/CD

Compliance tests run automatically on pull requests via GitHub Actions (`.github/workflows/compliance.yml`). All three backends – PostgreSQL, MongoDB and SQLite – run in parallel, each covering the Data Dictionary, Web API Core, Add/Edit and EntityEvent flows. The PostgreSQL job adds an MCP server smoke test. Results are uploaded as build artifacts.

## Development

The server is published as [`@reso-standards/reso-reference-server`](https://www.npmjs.com/package/@reso-standards/reso-reference-server). To work on it, build from the [`reso-tools`](https://github.com/RESOStandards/reso-tools) monorepo:

```bash
git clone https://github.com/RESOStandards/reso-tools.git
cd reso-tools/reso-reference-server
npm install    # preinstall builds sibling deps if their dist/ is missing
npm run build
npm test       # 623 tests
npm run dev    # tsc --watch
npm start      # node dist/index.js
```

This package's inter-package dependencies (`odata-expression-parser`, `reso-validation`, `reso-common`) are resolved by npm workspaces: `npm install` at the repo root links them locally, and published consumers install them from the npm registry. To bootstrap and build every package at once, run `npm run bootstrap` from the repo root.

## License

See [LICENSE](https://github.com/RESOStandards/reso-tools/blob/main/LICENSE) in the repository root.
