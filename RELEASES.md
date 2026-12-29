# RESO Tools – Release Notes

---

## Certification 0.14.0, reso-common 0.4.2 and Reference Server 0.10.0 – 2026-12-21

`reso-certification 0.14.0` · `reso-common 0.4.2` · `reso-reference-server 0.10.0`

The certification engine signs you in from the command line and takes questions for RESO's Assistant in a shell. Two
of its changes can alter a certification result, and both are described under "What changes for a server" below:
Add/Edit holds each step to the response that carries it, and the EntityEvent record check asks by key for each
sampled record the query did not return. In RESO's comparison of 0.13.1 and 0.14.0 on the reference server and on
mock servers, every run whose end result changed went from failing to passing, and none went from passing to
failing. reso-common keeps each suggested target when two share a value. The reference server adds a draft
implementation of EntityEvent Subscriptions and Filtering (RCP-49), off by default.

### Sign in from the command line and ask the Assistant

- **`reso-cert shell`** signs you in with the code emailed to you, the way you sign in to certification.reso.org, then
  takes questions for RESO's Assistant one after another, sending each follow-up with the answers before it. No
  `credentials.env` is needed.
- Anyone who can sign in to the certification site can sign in. Asking is for the people the desktop app admits: the
  shell checks before each question and, when questions are not available, says why and sends nothing.
- The sign-in is held in memory only and is revoked when the shell ends: `/exit`, Ctrl-D or Ctrl-C.
- **Answers are drawn for the terminal**, in `shell` and `ask` alike: tables as aligned columns, lists bulleted, links
  with their addresses and paragraphs wrapped to the window, with bold and italics in a terminal and plain text when
  piped or with `NO_COLOR`. `reso-cert ask --markdown` prints the Markdown as the Assistant wrote it.
- **Progress is one line that updates in place** at a terminal and is cleared when the answer prints, as on the web.
  Piped or redirected, each status is still its own line.
- **`ask --trail` and the shell's `/trail on`** ask for the trail, a way of answering being tested, on a question; the
  Assistant honors it only for an account it admits to the test.
- **`ask` and `shell` find the Assistant at its own address**, `https://assistant.reso.org/api`, with nothing to set.
  `--origin` or `RESO_ASSISTANT_ORIGIN` still points them elsewhere, such as a local Assistant.

### Add/Edit: each step is held to the response that carries it

The adopted RCP-10 conditions its steps on the response code. The engine applied them to every answer, which failed
servers the specification allows.

- **Create with `return=representation`:** `Preference-Applied: return=representation` is checked only on the 201
  that returns the representation. Before, a 204 had to carry it.
- **Create with `return=minimal`:** `Preference-Applied: return=minimal` is checked only when the header is sent on a
  204. Before, it was required on every answer, including a 201 from a server that returned the representation.
- **Update:** Location and, for `return=representation`, `Preference-Applied` are checked only on a 200. Before, they
  were required on every answer.
- **Any 204:** `OData-EntityId`, the OData 4.0 name of the header, is accepted when the response's `OData-Version` is
  4.0. Before, it was refused.
- **The follow-up GET after an update** goes to the URL the PATCH was made to. Before, it went to the Location header
  and was skipped when there was none, so an update answered without Location was never followed up. On that newly
  checked path a mismatch is a warning, not a failure: a server that passed under the earlier tests does not fail on
  retest. Where the update carries Location, the follow-up GET also goes to the URL of the PATCH, not to Location, and
  a mismatch still fails. A server whose Location differs from that URL was not measured.
- **What changes for a server:** a run that failed only for the reasons above now passes. On mock servers that answer
  in each of these ways, seven runs went from failing to passing and none went from passing to failing. One of the
  seven passes with two warnings: its updates were answered 204 without Location, and the follow-up GET returned the
  earlier value. A server that answers every step in the earlier way gets the same result as before: on the
  reference server the run passes in both versions, and three Location checks on the 204 update are now one skipped
  check.
- **Where the warnings are:** in `report-detailed.json`, as assertions with the status `warn` and the reason in their
  description, as in 0.13.1. The console summary and `report.json` do not list them, so a run can pass with warnings
  that only `report-detailed.json` shows.

### EntityEvent: each record missing from the query is checked by its key

The EntityEvent specification (RCP-27) asks, for each record in a sample of events, that the record is returned or
that an HTTP 404 says it is no longer available. The record check, the `data-validation` scenario, made one query for
several records and counted every key missing from its first page as not found. It never asked by key, so it could
not tell a record on a later page from one that is no longer available or from a server error, and it read a query
that answered anything other than 200 as every record being gone.

- **The query for several records comes first, as before:** for each resource, `in` queries of up to `batchSize`
  sampled keys each, a single page each. A record missing from them is never a failure. `@odata.nextLink` is not
  followed.
- **Each missing key is then asked for by itself,** `GET /Resource('key')`. An HTTP 200 with the record or an HTTP 404
  is a valid sample. A record returned by key is validated like one from the query, and a validation failure in it is
  a warning, since earlier versions never validated such a record. A failure in a record from the query still fails.
- **Any other answer by key** (another status, a timeout or a network error) is a warning that names the key and the
  status. It does not fail the check.
- **A query that does not answer 200, or gets no answer,** is a warning, and each of its keys is asked for by key.
  Before, a query that got no answer stopped the EntityEvent run with an error.
- **No valid sample fails the check.** When no sampled record is returned or answers 404, from the query or by key,
  the scenario fails with "Sampled records give a valid sample". This includes a run with no events and a run whose
  events all name resources that are not in the metadata.
- **Report fields:** `notFoundKeys` and `notFoundCount` hold the keys that answered 404 by key, not every key missing
  from the first page. `eventsValidated` counts every record the queries returned and every record returned by key.
  The report's shape is unchanged.
- **What changes for a server:** a server whose query for several records answers an error, such as HTTP 500 or 400,
  but which answers at least one sampled record by its key now passes where it failed before. Three such runs on a mock server went
  from failing with "No events were validated" to passing: the records are validated by key and the failed query is
  a warning. No run measured went from passing to failing. The runs that now fail the scenario for having no valid
  sample already ended as failing runs in 0.13.1, which fails a run that validated no records. One case that was not
  measured can change from passing to failing: a server whose query returns only records that were not asked for,
  while every sampled key answers an error by key.
- **Run time:** a request by key that answers HTTP 5xx or gets no answer is retried, so the check takes longer
  on a server that answers many keys that way.
- **Where the warnings are:** in `report-detailed.json`, as assertions with the status `warn`, as in 0.13.1. The
  console summary and `report.json` do not list them.

### Numeric keys are written without quotes, and Int64 values stay exact

- **Every key is written from its type in the server's metadata.** A numeric key is never quoted: `EntityEvent(123)`,
  `ListingKeyNumeric in (1,2,3)`. A string key is in single quotes, with any single quote inside it doubled. Before,
  every key was quoted whatever its type. This applies to the Web API Core fetch-by-key and navigation property path
  checks, the EntityEvent read-only, record and canary checks, Add/Edit updates and deletes, and the MCP server's
  update and delete tools.
- **`Edm.Int64` values above 2^53 are no longer rounded.** EntityEvent sequences and key values are read from the text
  the server sent, and sequences are compared as integers of any size. The servers are not asked to change how they
  write numbers: no request carries `IEEE754Compatible=true`.
- **Web API Core's integer filter checks are exact above 2^53 too.** The value a filter sends is one the server
  sent, digit for digit, and each returned value is compared as an integer of any size. Values within the safe
  range are sampled, sent and compared as before.
- **A key value that is not a valid literal of its type** is still written as the metadata declares the key, and the
  check that sent it says so.
- **One set of rules for keys, shared by the client and the reference server.** The literal rules live in
  odata-expression-parser 0.3.0 (`formatLiteral`, `encodeLiteral`, `parseLiteral`, `parseKeyPredicate` and the rest),
  so a key the client writes is one the server reads. They follow OData URL Conventions 2.1 and 2.2 and the ABNF: a
  string key has any single quote doubled and any `/`, `#` or `?` percent-encoded, a duration is written with its
  `duration` prefix and an enumeration value with its type name, the forms both OData 4.0 and 4.01 read.
- **reso-metadata-utils 0.1.5** adds `resourceKey`, which reads a resource's key properties and their types from
  `$metadata`, following an entity set to its type and a type to its base types.
- **reso-client 0.3.0 decides how to write a key when it sends the request.** `readEntity`, `updateEntity`,
  `replaceEntity` and `deleteEntity` read the key's type from the server's `$metadata`, once per client, and write the
  key by it. When `$metadata` cannot be read, has no key for the resource, gives it a compound key or gives the key a
  type no literal can be written for, the call is refused with a `KeyTypeError` and its request is not sent. A
  `keyType` the caller passes is used as given. `resolveKeyType` and `isKeyTypeError` are exported, along with
  `formatKeyLiteral`, `keyLiteralText`, `keyListText`, `formatKeyPredicate`, `isValidKeyLiteral`, `parseKeyFromUrl`
  and `parseJsonExact`. `.key()` and `.compoundKey()` take the key's Edm type as an optional argument; with none, the
  key is written as an Edm.String, so a single quote inside it is now doubled.
- **The MCP server's update and delete tools** leave the key's type to reso-client, so they refuse a write whose key
  type `$metadata` does not settle instead of sending the key in quotes.
- **Web API Core's Lookup query** doubles a single quote in a lookup name.
- **The reference server** reads keys with the same rules. A duration key is read only in quotes, with or without its
  prefix; an enumeration key may carry its type name; a binary key needs its `binary` prefix. A write to EntityEvent,
  or to Lookup in `string` enum mode, is answered 405 Method Not Allowed with an `Allow: GET` header and an OData
  error, where it was 404, in every deployment. With `READ_ONLY=true`, a write to any other resource is answered 404
  as before.
- **The EntityEvent report's `sequenceRange`** gives a sequence above 2^53 as its digits in a string, since JSON
  numbers at that size are rounded by most readers. Smaller sequences are numbers, as before.
- **The EntityEvent mock server** follows the same rule: `EntityEventSequence` is `Edm.Int64`, a quoted value for it
  is answered 400, and its sequences start above 2^53.

### Variations: a warning when a met suggestion's related element is missing

- Some suggested mappings name a related element as well as the suggested one, such as `PropertySubType = Farm`
  together with `PropertyType = Land`. A suggestion is met by its suggested element, as before.
- When the related element of a met suggestion is not declared in the metadata, a variations report can list it under
  `warnings`, naming the related resource, field and value.
- **The warnings come from the Variations Service, which does not list them yet.** A Data Dictionary run,
  `find-variations` and `rcf` take their variations report from the service, so each shows these warnings only once
  the service lists them. With 0.14.0 and the service as it is today, no warning appears.
- **Once the service lists them,** `find-variations` and `rcf` print each one, and a Data Dictionary run says how many
  there are in the summary of its variations step and, when it writes `variations-report.json`, lists them there
  under `warnings`.
- **A warning is never a variation and never changes a result.** Related elements are not part of the certification
  testing rules. `warnings` is a new field beside `variations`, present only when there is one, and every other
  field of the report is as it was.

### reso-common keeps each suggested target when two share a value

- When a variations item is raised, its report lists the suggestions that would clear it. `prepareResults`, which
  groups them, treated two suggestions as one whenever their values matched, even when they named a different field
  or resource. `InteriorFeatures` "Game Room" listed `PropertyRooms.RoomType` "Game Room" and left out
  `Property.RoomType` "Game Room"; `PropertySubType` "Recreation" listed `CurrentUse` "Recreational" and left out
  `PossibleUse` "Recreational".
- A repeat is now the same mapping: the same resource, field and value, related to the same element. Exact repeats
  still collapse to one.
- **Whether an item is raised does not change.** That is decided before the suggestions are grouped. Only the
  suggestions a raised item lists change.
- **Hosted variations reports are unchanged by this release.** They list both targets only when the Variations
  Service moves to reso-common 0.4.2. The certification engine's own matcher groups suggestions with its own copy of
  this step, which 0.14.0 does not change.

### The reference server adds EntityEvent Subscriptions and Filtering (RCP-49), off by default

A draft implementation of the EntityEvent Subscriptions and Filtering proposal. The proposal is not ratified.
`ENTITY_EVENT_SUBSCRIPTIONS=true` together with `ENTITY_EVENT=true` turns it on, and without that setting nothing
changes. The settings are in the [reference server README](reso-reference-server/README.md).

- **`EventTypes` in the EntityEvent Resource:** a string collection with the `EntityEventTypes` lookup, and `$filter`
  on it with `any`. In this phase the server assigns one type, Canceled. A host that embeds the server can name its
  own local event types.
- **The EntityEventSubscription Resource:** create, read, update and delete with the Add/Edit responses. `ActiveYN`
  starts and stops a subscription. A subscription is visible only to the client whose token created it and to the
  server's admin token. To any other client it is a 404.
- **ETags and `If-Match`:** a `PATCH` or `DELETE` whose `If-Match` names an earlier version is answered 412.
- **Pull:** `GET /EntityEventSubscription('key')/EntityEvents` returns the events after the subscription's position
  that match its filter. Reading does not move the position.
- **Push:** signed `POST` requests to the `CallbackUrl`, in order, one message at a time, signed with HMAC-SHA256 as
  the Standard Webhooks specification defines. No `Authorization` header is sent. The endpoint has to answer a signed
  challenge before a subscription starts and again after its `CallbackUrl` changes.
- **Callback addresses:** `https` only and globally reachable only, checked when the subscription is saved and on the
  address connected to at every delivery. Redirects are not followed.
- **Retries:** backoff, `Retry-After` honored and a stop on `410 Gone` or when the attempts are used up, with a
  dead-letter queue. The position stays where delivery last succeeded.
- **Signing secrets** are stored encrypted with AES-256-GCM. Without a key the server accepts no subscription with a
  `CallbackUrl`; pull still works.
- **Authorization is required.** The server refuses to start with subscriptions on unless `AUTH_REQUIRED=true`.
  `SUBSCRIPTION_DEVELOPMENT=true` lets a development or test server run without it and is refused on a production
  instance.
- **Two queues:** in memory for development and tests, and Amazon SQS FIFO for a deployment, with a local
  SQS-compatible container in the `subscriptions` profile of `docker-compose.yml`.
- **New dependency:** `@aws-sdk/client-sqs`, pinned to 3.1170.0 and loaded only when `SUBSCRIPTION_QUEUE=sqs`.
- **Not in this phase:** the server does not assign Delete Compliance or Delete Fraud. One server process delivers.
  The tests run on SQLite, and MongoDB was not run.
- **The guide's EntityEvent query** filters and sorts on `EntityEventSequence`. It named `Sequence`, a field the
  resource does not have, so the example failed.

### Tests

4,012 across the repository, with 6 more that run only against a local queue container: 2,562 in reso-certification,
623 in reso-reference-server and 43 in reso-common.

---

## MCP Server 0.8.0 – 2026-11-19

`reso-mcp-server 0.8.0`

The MCP server is published to npm and runs with one command, with nothing to clone or build:

```bash
npx -y @reso-standards/reso-mcp-server --credentials ~/.config/reso/mcp.env
```

In Claude Code: `claude mcp add reso -- npx -y @reso-standards/reso-mcp-server --credentials ~/.config/reso/mcp.env`.

### Credentials from a file

`--credentials <path>` reads the Web API server's address and credential from a file the user keeps, so the secret
lives in one place outside every MCP client's configuration. A variable already set in the server's environment wins,
and a file the server cannot read stops it with a message that names the path and never the contents. The flag is
not `--env-file` because Node claims that name anywhere on the command line.

### Install, run and documentation

- The [README](reso-mcp-server/README.md) and the [User Guide](https://tools.reso.org/guides/reso-mcp-server/) start
  from `npx`; Docker, RESO's hosted server at `services.reso.org/mcp` (beta for members) and building from source
  follow.
- Published from CI with provenance, like the other packages, and checked for organization identifiers before it
  publishes.
- Tests: 123 in the package (9 new), 3,632 across the repository.

---

## Reference Server 0.9.0 and Certification 0.13.1 – 2026-11-15

`reso-reference-server 0.9.0` · `odata-expression-parser 0.2.0` · `reso-certification 0.13.1`

The reference server can serve your own resources read-only, applies the query options inside `$expand`, supports `$search`, pages in a fixed order and forwards only to the service roots it allows. The expression parser reads `$search` and reads an option's value strictly. The parser is a minor release because of that behavior change: packages on `^0.1.0`, such as reso-client and the certification engine through it, are unchanged. The certification engine's Web API Core full type coverage is one rule, checked across every resource the server declares: a patch, since it corrects how released certification decides coverage.

### The reference server can serve your own resources, read-only

- **`RESOURCES`** chooses the resources a deployment serves, by name. Define them in the metadata file and list them
  here, and the server serves exactly those, with `$metadata` and the service document to match.
- **`READ_ONLY=true`** removes every create, update and delete route.
- **`PRODUCTION_INSTANCE=true`** marks a production instance serving real data rather than the self-contained
  reference server. It serves only the OData service and `/health` (no Swagger UI, mock token endpoint, admin routes,
  outbound proxy, UI endpoints or static files), and it leaves the database as it finds it: no table setup or Lookup
  seeding at start, since a production database is set up separately and the server can then use a login that cannot
  write.
- Without these settings nothing changes.

### The reference server pages in a fixed order, and keeps local lookup values local

- **Paging is stable.** The resource key is always the last sort column, and the only one when no `$orderby` is given, on SQLite, PostgreSQL and MongoDB. Before, rows tied on the sort column could come back in a different order on each page, so a record could appear on two pages or on none, and Web API Core's paging checks could fail on a correct server.
- **A local lookup value stays local.** A value with no `StandardName` annotation now gets no `StandardLookupValue`, and its OData name comes from its `LegacyODataValue` annotation when the metadata gives one, as a provider's local Lookup Resource row reads. Before, the Lookup seeder gave every value a `StandardLookupValue`.

### The reference server applies query options inside `$expand`

- `$filter`, `$orderby`, `$skip`, `$top`, `$count` and `$select` inside an expansion now apply to the expanded collection, as OData 4.01 URL Conventions, Section 5.1.3 allows. Before, every option but `$select` and a nested `$expand` was ignored, so `$expand=Media($top=3)` returned every related record and `$expand=Media($filter=…)` returned them unfiltered.
- `$filter` is applied where each backend fetches the children, through the same translator as a top-level `$filter`, so it means the same thing inside an expansion. It narrows a collection; on a single-valued expansion it is a 400.
- Ordering follows the field's type, puts nulls first in ascending order and last in descending order (OData 4.01 Protocol), and breaks ties by key, so a page is the same page every time.
- `$count=true` adds `<NavigationProperty>@odata.count`, the size of the filtered collection before paging.
- The same options apply on a navigation path: `/Property('k')/Media?$filter=Order lt 5&$orderby=Order&$top=10&$count=true`.
- **Behavior change:** `$levels` inside an expansion answers **501 Not Implemented**, naming it (OData 4.01 Protocol, Section 9.3.1). A malformed `$expand`, or a `$filter` inside one that names an unknown field, answers 400 on every route, not 500.

### The reference server supports `$search`

- `$search` narrows a collection to the records that match it (OData 4.01 URL Conventions, Section 5.1.7). Before, it was ignored: `/Media?$search=roadmap` returned every record.
- A record matches a word or phrase when one of its plain text fields contains it, ignoring case. Plain text means every `Edm.String` field that is not the key, a collection or a lookup; lookup fields are matched exactly with `$filter`.
- Words and double-quoted phrases combine with `NOT`, `AND` (or a space) and `OR`, grouped with parentheses. A single-quoted expression is read as one phrase, for type-ahead.
- It applies at the top level, inside `$expand` and on a navigation path. With `$filter`, a record has to match both. `$count` counts what matches, and the next link carries the search.
- SQLite, PostgreSQL and MongoDB answer a search the same way, with plain containment rather than each engine's full-text search, whose word stemming differs. Case folding beyond ASCII follows the engine.
- A malformed expression, or `$search` given twice, answers 400.

### The expression parser reads an option's value strictly

- **Behavior change:** inside `$expand`, `$top`, `$skip` and `$levels` take digits only, `$count` takes `true` or `false`, and an option with no value is refused. Before, `$top=` read as `$top=0`, `$top=1e2` as 100, and `$count=yes` as false.
- `$search` inside an expansion is read, so a server can apply it instead of rejecting it as unknown.
- **`parseSearch`** reads a `$search` expression (the OData 4.01 ABNF `searchExpr` rule): words, double-quoted phrases, `NOT`, `AND` (or a space) and `OR`, grouped with parentheses and evaluated in the order grouping, `NOT`, `AND`, `OR`. `AND`, `OR` and `NOT` are operators only where the grammar puts them, and in capitals. A malformed expression throws an error `isSearchParseError` recognizes.

### The reference server's proxy forwards only to service roots it allows

**Behavior change:** `/api/proxy` now forwards nothing until it is told where it may.

- **Standalone:** `ALLOWED_SERVICE_ROOTS` lists the service roots it may forward to. A request is forwarded when its
  origin matches a root and its path is under the root's path.
- **Embedded:** a host such as the desktop allows each server it connects to while it runs (`allowServiceRoot`,
  `forgetServiceRoot`).
- **Credentials and redirects:** the caller's credentials go only to the server asked for. A redirect is checked like a
  new request, and never carries the credentials to another origin. Link-local and cloud-metadata addresses are never
  forwarded to.
- **Keeping the earlier behavior:** `ALLOW_ANY_SERVICE_ROOT=true` forwards to any http(s) URL as before, with a warning
  at every start.

### Web API Core: full type coverage is one rule, across every resource

Full type coverage is always required: every data type the server has, on any resource, is met and its required tests
pass. A type the server has nowhere is not required.

- **One rule.** The strict mode is gone. `--full-coverage` and `coreOptions.fullCoverage` still run, change nothing and
  say so. Before, they also failed a type the server does not have, which certification does not require.
- **Naming fewer resources does not narrow it.** When the resources a run tests cannot meet a type the server declares
  on another resource, the run says so right after reading the metadata, before it tests any records, and names a
  resource that declares every type, or the resources to add. Before, it reached the same failure only after testing.
  The check never fails a run the end of the run would pass.
- **The words match the verdict.** "Full type coverage achieved" and `typeCoverage.achieved` in `report-detailed.json`
  now follow the rule, so a passing server with no date field no longer reads as "Missing coverage: date".
  `typeCoverage` adds `notDeclared`, the missing types the server has nowhere. The summary names a missing type apart
  from a met type whose required tests did not pass.
- **Verdicts.** Unchanged on every stored Core run checked, on the production Core results and on RESO's own Web API.

---

## Certification 0.13.0 – 2026-11-13

### Compare a run with the one before it (RESO Analytics)

- **`reso-cert analytics compare <run> [previous]`** compares a Data Dictionary run with the run before it: field and
  lookup standardization, fields with data, standard field availability, records sampled, response times, response
  size, throughput and schema validation results, across all resources and for each one. The counts and availability
  are the ones the certification site shows for the same runs. Without a second run it compares with the previous run
  of the same connection, from `…/archived`. Both runs are read from disk; nothing is sent.
- Rates change in points, performance and size in percent, and a timing within 5% of the previous run's counts as the
  same. Each line ends with its verdict: better, worse, changed, same, new or gone.
- `--json` prints the whole comparison (`schemaVersion` 1) for scripts and AI agents; `--all` shows every metric of every
  resource. Exit codes: 0 compared, 1 no earlier run, 2 anything else.
- **SDK:** `readRunMetrics`, `compareRunMetrics`, `compareRuns`, `findPreviousRun` and `renderComparisonText`, so another
  tool can show the same comparison. The RESO desktop app's Compare page uses them.

### Ask RESO's Assistant from the command line

- **`reso-cert ask`** sends a question to RESO's Assistant with the credential in your `credentials.env`, shows the
  Assistant's progress while it works, and prints the answer, any statements a reviewer could not confirm, and the
  sources. `--json` prints one object for scripts.
- The Assistant is in a closed beta. Its address comes with access: `--origin`, or `RESO_ASSISTANT_ORIGIN`.
- `reso-cert ask` never follows a redirect: the request carries the credential, so a 3xx is reported as a failure
  rather than followed to another host, as the token exchange and `restore` already do.

### A bundled engine loads again

- From 0.12.0, the engine failed to load when bundled into one file, as the RESO desktop app bundles it. Three modules
  loaded the carried CommonJS through a path computed at run time, which a bundler cannot follow, so in a bundle the
  path pointed beside the bundle file. They now load it by static import, which gives the same modules, and a test
  fails if any module loads a file that way again. Run from `node_modules`, as the CLI runs, nothing changes.

---

## Certification 0.12.3 – 2026-11-12

### Web API Core tests every Data Dictionary resource, and requires the types the server has

- **Every RESO resource by default:** a run that names no resources tests every resource the server declares that the
  Data Dictionary defines. Before, it tested six listing resources (Property, Member, Office, Media, OpenHouse, Showing),
  so resources such as PropertyRooms, Teams or Lookup went untested, and a server serving none of the six was asked for
  nothing. `--resources` still narrows the run, and a local resource is tested only when named.
- **All data types are required when the server has them, in standard or local fields:** a type the metadata declares
  must be met and its required tests must pass. When the run cannot sample a field for a declared type, it fails and
  lists the most populated fields of that type to name with `--field-overrides`. A type the metadata never declares is
  not required. Before, a missing type failed the run only with `--full-coverage`. `report-detailed.json` lists them
  in `typeCoverage.declaredNotMet` and `typeCoverage.testsNotPassed`.
- **`--full-coverage` is the strict mode:** every type must be met, none excused. With one resource named, it tests as
  Core 2.0.0 did.
- **Section 3.2 is checked:** a server must expose at least one Property, Member, Office, Media or InternetTracking
  resource to be certified. A server with none is still tested on every RESO resource it declares, and the run says
  why it cannot be certified. Before, the six-resource default stopped such a server only by testing nothing.
- **A run with nothing to request says why:** "No resource returned any records" now names the cause when the metadata
  declares none of the resources the run asks for, and coverage reads "not measured" when no record was tested.

### RESO staff can apply review answers from a sheet, as a merge

- **`reso-cert apply-variation-decisions`** applies a sheet of actions and comments (the one
  `list-variation-reviews --csv` writes) to a variations report that is already under review. Only the items the sheet
  names change; every other item, comment and decision on the review stays as it was.
- Every row must name an item on the review, or nothing is sent. `--dry-run` lists each item that would change, the
  decision it replaces and whether a comment goes with it.
- Running it twice is safe: an item already as the sheet says is left alone, and a comment already on its thread is not
  sent again. After the save the review is read back and each item checked.
- It reads the review pool as well as the report. When an item's report shows the sheet's decision but its pool row does
  not (a comment-only save elsewhere can clear the pool row), the item is sent again to put the pool row right, and the
  plan says so.

### Dependencies

- **`fast-xml-parser` 5.12.0** (from 5.11.2), which fixes
  [GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4), a low-severity advisory: quadratic CPU use
  while scanning unterminated stop-node tags.

---

## Documentation release – odata-expression-parser 0.1.2 · reso-validation 0.1.2

Documentation only. The JavaScript in both packages is the same as in 0.1.0.

### The npm pages for these two packages are still 0.1.0

The documentation patch of 2026-10-14 bumped both packages to 0.1.1, but neither version reached npm:
their publish was refused because neither package had a trusted publisher yet. Both npm pages still
show the 0.1.0 README from July, which says the package is not on npm, tells the reader to link it
locally and links to sibling folders and a guide that do not resolve on npm.

0.1.2 carries the current README for each. It installs from npm and links to the package and guide
pages on tools.reso.org. 0.1.1 is skipped on npm.

---

## Certification 0.12.2 – 2026-11-11

### Data Dictionary: a larger sample certifies

- **Certification samples up to 100,000 records per resource, and a provider may raise that for a more accurate
  sample.** A run with `--limit` or a config entry's `ddOptions.limit` of 100,000 or more is now eligible for
  certification, and a cloud run started from it samples the same number. Before this, any limit, larger ones
  included, made the run ineligible.
- **A limit below 100,000 is unchanged:** it is for local testing, its verdict says the run is not eligible, and it
  starts no cloud run. A server with fewer than 100,000 records in a resource still gives all it has, which
  certifies as before.
- A limit that is not a whole number counts as below 100,000.

### `restore` publishes a run's stored results, and sends `CLIENT_SECRET` only to the token endpoint

- **`reso-cert restore --path <dir>` restores a run's stored results** as well as a certification server backup,
  chosen by what the directory holds. A stored run is published as the run would have published it: the metadata
  report, then the availability report against the report id that post returned. Whose run it is comes from the
  stored layout, `<endorsement>-<version>/<providerUoi>-<providerUsi>/<recipientUoi>/<run>/`.
- **Only a Data Dictionary run that passed and is certifiable is published.** A failed run is refused: posted over a
  provider's standing passed report, it would replace it.
- **`--notify-provider`** emails each provider the passed notice once both of its reports are on file. `--url` is
  now optional and taken from `TOKEN_URI` when absent, as `archive-report` already did.
- **`restore` and `archive-report` no longer present `CLIENT_SECRET` as a credential.** They exchange `CLIENT_ID`
  and `CLIENT_SECRET` at the token endpoint of the Cert API they call and present the token it returns, and refuse a
  `TOKEN_URI` on any other host before a request. `CERT_API_TOKEN` gives a bearer token directly instead.
- **A token request never follows a redirect.** The client credentials exchange, used by every command that mints a
  token, and `restore`'s posts now refuse an HTTP redirect and report it, so `CLIENT_SECRET` and the credential go only
  to the host named. `archive-report` already did.

---

## Certification 0.12.1 – 2026-11-09

### No certification on zero records

- **A run that tests no records cannot be certified, for any endorsement.** Its certification verdict says so in plain
  words: "No records were tested, so this system could not be certified." A run that never reports how many records it
  tested is refused too, rather than assumed fine.
- **Data Dictionary:** "Replicate and validate" fails when the server returned no records for any resource. Before
  this, a run that received nothing could pass every step.
- **Web API Core:** the scenarios step fails when no resource returned any records. An empty required resource already
  failed, but a run on optional resources alone, each Not Applicable, could pass having tested nothing.
- **Add/Edit** fails when no record was created, updated or deleted, and **EntityEvent** fails when no event was
  validated. **RESO Common Format** already failed a run that read no records.
- **Every record-testing step reports `recordsTested`** in its counts, whether it passed or failed. The Data
  Dictionary's count comes from the records replication received across every strategy. Its step no longer reports
  the last strategy's progress statistics, which nothing read.

### Every report names the software that wrote it

- **`metadata-report.json` and `data-availability-report.json` carry `softwareVersion`,** as `report.json` and
  `report-detailed.json` already did. These two are what a Data Dictionary or RESO Common Format result sends to the
  Cert API, so every stored result now says which release of the tools produced it. `metadata-report.raw.json`,
  `reso-cert metadata --report` and `reso-cert replicate` carry it too.

### Following cloud runs live

- **`reso-cert cloud watch`** follows your cloud runs as RESO's service pushes each change, instead of polling. It is
  the way to follow many runs: one line per update and a running tally (scheduled, running, passed, failed, error),
  rewritten in place on a terminal and printed at the start and the end on a pipe, so logs stay clean.
  `--request <id>` (repeatable) and `--endorsement <name>` narrow it, `--env <name>` names the environment your
  credentials are for (read from your runs when left out) and `--json` prints each update as the service sent it.
- **`--until-done`** exits once every watched request has finished, `0` when all passed and `1` when any failed or
  errored, so a script can start many runs and wait on all of them with one command. Ctrl-C before then exits `130`.
- **The status is read once at the start,** so runs that finished before the watch began are counted, and once more
  after a dropped connection, for what changed while it was down. If the connection cannot be restored, the watch
  says so, suggests `reso-cert cloud status` and exits `2`. It never falls back to polling.
- **`RESO_CLOUD_UPDATES_URL`** is the address of RESO's live updates, set beside `RESO_SERVICES_URL` in the
  credentials file or the environment. It is made `wss` unless it is on your own machine. `cloud watch` signs in as
  `cloud status` does and mints a fresh token each time it connects.
- **For apps, `subscribeToCloudUpdates`** in the SDK is the same stream. It carries the token in the WebSocket
  subprotocol, never in the address, and asks for it again on every connect so a refreshed token is used. It reconnects
  with capped exponential backoff and jitter, sends a heartbeat inside the service's idle limit, replaces the
  connection before the service's two-hour limit without a gap, and stops on `close()`. Every message is checked
  against the update contract, `parseCloudUpdate` and `isCloudUpdateEvent`, which are exported too, and anything else
  is dropped and counted rather than thrown. `sessionTokenProvider`, `cliCredentialsTokenProvider` and
  `bearerTokenProvider` supply the token for a signed-in session, the CLI's credentials and a bearer the caller holds.
- **The user guide's cloud section names every endorsement.** It still said cloud runs covered Web API Core only.

### Documentation

- **README links go to tools.reso.org.** npm shows a package's README as it is written, so its relative links
  opened the raw files on GitHub. Every published package's README now links the HTML pages directly: the user
  guides, the package and CLI references, and their sections. Code examples and sample configs still link GitHub.
- **The Cloud Runs examples include RESO Common Format:** `reso-cert rcf --input <files> --provider-uoi <UOI>
  --provider-usi <USI> --recipient-uoi <UOI> --start-cloud-run`, in the README and the CLI reference.
- **The Docker example pulls `:latest`** and shows a pinned release as `:v<version>`, instead of naming an old
  release.
- **The user guide explains the variations report:** what an entry carries, each kind of variation with an example,
  where a suggestion comes from, must-fix and warning, and how to resolve an entry or ask RESO to review it.
- **Dead links on tools.reso.org are fixed,** in the certification guide, its CLI and Web API Core pages, the client
  guide and two package READMEs. A link to a section of another page stayed relative and led nowhere. The site's build
  now carries the section through when it rewrites a link.

---

## Certification 0.12.0 – 2026-11-04

### Cloud runs for every endorsement

- **`--start-cloud-run` on `dd`, `add-edit` and `entity-event`,** as on `core` and `rcf`: at the end of a config-file
  run, the entries that passed and can be certified are reserved with RESO's service and run in its cloud. The same
  checks run before the run starts, so a long run is not wasted: `--config`, a named `providerUoi`, the service's
  address and credentials, and nothing that makes the run uncertifiable (`--no-strict`, `--skip-variations`,
  `--auto-payloads`, `--mock`, and for `rcf` `--skip-schema-validation` and `--skip-variations`).
- **Each config entry is read before the run too.** An entry a cloud run could never start from is refused before
  any entry runs, named with every reason: no provider, system or recipient, a version RESO does not certify, a `dd`
  entry with `strictMode` off, an `add-edit` entry with `autoPayloads` or no payloads, an `entity-event` entry that
  only observes or reads its canaries from a folder. What only the run can tell is still decided at the end.
- **An Add/Edit cloud run is the same run.** The pipeline records the payloads it read, from its folder or its
  configuration, and the entry carries that record inline: only the payloads of the actions the run tested, as a
  folder run reads only those files, so a stray payload for an action not tested is not sent and not refused by the
  cloud after the local pass. A folder is never read again at submit time, so a file that changed after the local
  pass does not reach the cloud; a run that recorded nothing is refused, as is a run that wrote its own payloads. A
  result is refused when it is not the run of the configuration it is paired with.
- **One path for the CLI and the desktop.** `startCloudRun` takes the local runs of one endorsement and version for
  one provider, each with the reservation made when it passed, checks each (a pass that can be certified, the
  endorsement, version and provider asked for), packs and uploads a RESO Common Format run's files, and submits
  one request per reservation. It takes an explicit `servicesAuthToken` and otherwise resolves the CLI's own.
  `reserveForLocalRun` reserves at the end of a passing run. `cloudEntryOf(config, result)` and
  `localRunRecordOf(result, config)` now build the entry and the record for any of the five endorsements, in the
  shape the service reads. All of these, with `reserveCloudRun`, `requestUploadSlot`, `uploadToSlot`,
  `packRcfInput` and `isSuccessfulRun`, are exported from the package root.
- **A Data Dictionary sample limit is for local testing, and no public tool sends one to the cloud.** A `dd` run
  with `--limit` or an entry's `ddOptions.limit` still runs, and its verdict now says it used a sample limit and
  is not eligible for certification. `--start-cloud-run` refuses the flag before the config file is read and a
  limited entry before any entry runs, and `cloudEntryOf` and `reserveForLocalRun` refuse a limited run in the
  same words, so nothing with a limit is reserved or sent. The CLI no longer fills in the default limit itself, which
  had made every entry carry one; with neither set the SDK reads its default, as before.
- **The packed RESO Common Format zip is removed however the start ends,** the pack refused, the upload failed or
  the start refused (the 0.12.0 audit's informational item).
- **Two more 0.12.0 audit items:** the provider-token mint sends the API key only over https, upgrading a bare or
  `http` `CERT_AUTH_API_BASE_URL` as every other service address is; and the line that reports an entry that stopped
  before producing a result is masked like every other line the CLI prints.


### Archiving a report from the CLI

- **`reso-cert archive-report <reportId>`** archives a certification report the way the certification site does, with
  the same API call and the same warning. Without `--confirm` it reads the report, prints the site's warning with the
  report's values filled in and archives nothing. With `--confirm` it archives. `--json` prints one object for scripts.
- **The credentials file downloaded from the certification site is all it needs.** `CLIENT_SECRET` is the credential
  (`CERTIFICATION_API_KEY` is accepted for older setups), and the Cert API's address comes from `TOKEN_URI`, or from
  `--url`. Files downloaded between 2025-04-03 and 2026-10-20 name the token endpoint `undefined/api/v1/oauth/token`.
  The command refuses that host by name, so download a fresh file or pass `--url`.
- **It never claims an archive it cannot see.** Only a `201 success` counts. On any other answer it reads the report
  again and says whether it is still listed or gone, so nobody reruns blindly. It never follows a redirect, refuses a
  report id it could not send intact, and never prints the credential. `restore` now shares its credential resolver.

### Web API Core records full type coverage

- **Every Core run records whether it met every data type,** in its detailed report as `typeCoverage`: whether full
  type coverage was achieved, the types met and the types missed. Each type counts when it is met on some field of
  some resource tested. A server that cannot meet every type is recorded as not having achieved it, and can still be
  certified.
- **A multi-valued lookup is met with two values,** as the specification gives it, and its `has` with `and`, `any()`
  and `all()` tests run on both. A field without two values to test is no longer chosen for them, however standard,
  and the run goes to the next field. Before, a standard field holding one value could be chosen, and those tests ran
  on that one value and passed. With no multi-valued field holding two values, the type is not met and those tests are
  not tested.
- **`--full-coverage` is unchanged:** with it, a missing type also fails the run.
- **To test as Core 2.0.0 did,** which needed every type on one resource, run with `--resources Property
  --full-coverage`, and name the fields from your 2.0.0 report with `--field-overrides`. The User Guide explains what
  stays the run's own.
- **The timestamp field can be named,** like the integer, decimal, date and lookup fields. It is still
  `ModificationTimestamp` unless you name another, and a named one serves every timestamp test. Before, naming one was
  reported as unmatched, so a 2.0.0 report's `TimestampField` could not be reused.
- **A Core `report.json` names what was tested,** as Commander reports did: the OData version the server declared,
  the authentication method (`bearer token` or `client credentials`, never the credential) and the eleven parameters,
  from `Resource` to `Timestamp Field`. Each parameter is the field a test actually queried, read from its request,
  so a field the run moved past is never named. Property is named when it was tested, otherwise the first resource
  tested. A type no test ran on is left out.

### Add/Edit tests the actions and formats you support

RCP-010 lets a provider implement as many or as few actions as its business needs. `add-edit` now tests the ones you choose, and passing those is a pass:

```
reso-cert add-edit --url <url> --auth-token <token> --payloads ./payloads --actions create,update --create-formats minimal --update-formats minimal
```

- **Breaking: nothing is tested unless it is chosen.** 0.11.5 ran all eight scenarios every time. Now `--actions` (or `addEditOptions.actions` in a config) is required, and so are the formats of each create or update tested: `--create-formats` and `--update-formats` take `representation` and `minimal`. A run told nothing is refused before it writes anything, so it never creates, changes or deletes a record nobody chose. A delete has no format. In a config file they are `addEditOptions.actions` and `addEditOptions.formats`.
- **The report says what was tested,** for example `Tested create (minimal), update (representation, minimal)`.
- **Each action tested needs your two payloads,** one that should succeed and one that should fail, as RCP-010 asks. A folder needs only those files. A run given none is refused before it writes anything. Before, it sampled two of your records, changed one and deleted the other.
- **An update or a delete that names no record uses one the run created,** so a run that tests every action leaves your own records alone. Without a create to use, each one has to name its record. A write without a key is never sent, because it would reach the whole collection.
- **`--auto-payloads` has the tool write the payloads,** for Property, as on the reference server. It counts like any other run.
- **The SDK exports `addEditRunProblems`.** It says why a run would be refused before it writes anything, as far as that can be told without the server: the selection, the payloads given and each one the selection needs. A service that starts runs for others, such as RESO's cloud, can refuse a request in the run's own words before it is queued. It also loads on its own, from `@reso-standards/reso-certification/add-edit-run-checks`, in about 2 ms where the whole package takes about 120 ms.
- **The mock works out of the box.** `reso-cert add-edit --mock --actions create --create-formats minimal` writes its own payloads, and the package now ships the metadata the mock serves, which now validates.
- **The MCP server's `run-compliance`** takes `actions`, `formats`, `payloads` and `autoPayloads` for Add/Edit.

### Only the latest minor certifies

- **RESO certifies on the latest minor version within a major, for every endorsement.** A Data Dictionary or RCF run is eligible only on 2.1, and a Web API Core run only on 2.1.0.
- **Web API Core 2.0.0 still runs, as a retest,** and its verdict says it is not eligible and names 2.1.0.
- **Add/Edit has one version, 2.0.0.** `add-edit --spec-version` refuses any other, because the suite is 2.0.0's whatever the label says, and an SDK run labeled with another version is not eligible.
- **2.0 still runs, as a retest.** `dd --dd-version 2.0` and RCF files that declare 2.0 run as before, and the verdict says the run is not eligible and names 2.1. 1.7 is not certified.
- **`rcf` falls back to 2.1** when neither `--dd-version` nor the files' `@reso.context` names a version. It fell back to 2.0.

### `rcf` can start a cloud run

```
reso-cert rcf -i ./rcf-export/ --provider-uoi <UOI> --provider-usi <USI> --recipient-uoi <UOI> --start-cloud-run
```

- **At the end of a run that passed and can be certified,** the files it read are packed into one zip, uploaded and run in RESO's cloud. Without `--start-cloud-run` nothing is sent, and a run that could go says how.
- **One zip, even from a single `.json`,** at a low compression level. Each file keeps the path it had, and a zip inside a folder becomes a folder named for it.
- **The cloud run checks the upload against the local run.** The packed zip must carry the fingerprint the run recorded of what it read, so a file changed since the run stops it before anything is sent.
- **At most 5 GB packed.** Over that, nothing is uploaded, the reservation made at the pass expires unused, and the CLI says the size and the limit.
- **The upload goes straight to storage** with its own signed fields: no RESO credential goes with it, and the local zip is removed afterwards whatever happened.
- **RESO's service switches RESO Common Format cloud runs on separately.** Until then it refuses the reservation, and the CLI prints its reason.
- **An RCF run can be told the fingerprint its input must have** (`expectedFingerprint`). RESO's cloud job passes the local run's, and a run of other files stops once it has read them, before it infers anything.
- **The package exports `runRcfCompliance` and `fingerprintRcfInput` from its root,** so a program that installs it can run an RCF certification, as RESO's cloud job does, and fingerprint its input as the CLI does. Before, they were exported only inside the SDK module.

### `rcf` infers from every record

RESO Common Format has no `$metadata`, so the metadata report that certification checks is inferred from the records. It is now inferred from every record, not the first 5,000 of each resource.

- **A lookup value that first appears late in a large sample is now checked by variations.** Before, a value first seen after the 5,000th record was never in the inferred report.
- **More records give a more accurate report.** A local field's type, length and precision cover every value, and a local field is read as an enumeration or as free text on all of its values.
- **No ceiling.** No number of records, distinct values or fields stops or shortens a run. Memory grows with the distinct values in the data, not with the number of records. A million distinct values in one lookup field takes about 1.2 GB.
- **The reports change only for samples over 5,000 records in a resource,** and then only by what the later records add.

### `rcf` reads a file of any size

- **A file is read a record at a time.** Before, each file was read whole, and one over about 512 MB failed with `Cannot create a string longer than 0x1fffffe8 characters`, however much memory the machine had. A 707 MB file of 1.5 million records now runs in about 12 seconds with a peak of about 400 MB.
- **Records are type-checked in batches of 1,000,** so no file is held whole for the check either.
- **The type check and availability still cover every record.**
- **Reading is slower.** A 31 MB file takes about 3 seconds, where it took about 1. A file whose `@reso.context` comes after its records is read twice, once to find the context and once for the records, and takes about twice as long.
- **A file must be valid JSON, as before,** and the error now names the file. A file that gives `value`, `@reso.context` or `@odata.context` more than once is refused. Before, it was read as its last.

### Security updates

- **Dependencies are updated for 17 of the 18 advisories `npm audit` reported,** among them `fast-xml-parser`, which reads `$metadata`, the `express` request stack and the MCP SDK. No update was published after 2026-10-23, so none is newer than 11 days.
- **Vitest now needs 4.1.12 or later,** and Vite is held on 6.
- **`zod` is not updated yet.** Its fix needs zod 4 in the MCP server, which is a change of its own.
- **`rcf` refuses a file whose name holds a control character,** such as a newline. The fingerprint names each file on
  its own line, so such a name could have given two different deliveries the same fingerprint. Every other delivery
  keeps the fingerprint it had.
- **A cloud run's upload goes only over https, and never follows a redirect,** so the files reach only the address
  RESO's service gave.
- **`rcf` refuses one record, or one other top-level member, larger than 64 MiB.** Each is held whole while it is
  read. The number of records is still unbounded.
- **An Add/Edit run that stops early still removes the records it created** when delete is tested, and says what
  became of them with the reason it stopped. A key header it cannot decode no longer stops the run.
- **`addEditRunProblems` answers a selection of the wrong shape with reasons,** such as actions given as a string,
  where it threw before.

### `rcf` writes `report.json`, and the SDK runs RESO Common Format

- **`rcf` writes `report.json` and `report-detailed.json`,** like every other run, even when it fails. The summary names RESO Common Format and the data's Data Dictionary version.
- **A run is eligible for certification only when it checked every record against the Data Dictionary and checked variations.** Both run by default. `--skip-schema-validation` and `--skip-variations` turn one off for other testing, and the run is then not eligible: no record or no name was checked against the Data Dictionary, and the summary says so. `--schema-validate` is still accepted and changes nothing.
- **The detailed report holds a fingerprint of the files read,** so a later run can confirm it scored the same data. The same files give the same fingerprint as a `.json`, a folder or a `.zip`.
- **The SDK exports `runRcfCompliance`.** `rcf` runs it, so a run from the SDK and one from the command are the same run. Its messages, exit codes and other files are unchanged.

---

## Certification 0.11.5 – 2026-10-28

`reso-certification 0.11.5`

`rcf` can write a variations report that goes straight to review, and it reads machine-friendly lookup values the way RESO Common Format allows them: accepted until Data Dictionary 3.0, and listed as deprecated there. EntityEvent's incremental-sync check now looks only at events written during the run. The CLI's default versions are exported for other hosts.

### `rcf` writes a report you can submit for review

```
reso-cert rcf --input <payloads> --provider-uoi <uoi> --provider-usi <usi> --recipient-uoi <uoi>
```

With the three identity options, `rcf` also writes `variations-report.json`, the file `submit-variations-report` takes, so RCF variations go to review the way Data Dictionary variations do.

- **The three go together,** because a review is filed under a provider, a system and a recipient. A partial set stops the command and names what is missing.
- **Without them `rcf` runs as before,** and says which options would write the file.

### Machine-friendly lookup values are accepted until DD 3.0

RESO Common Format allows a lookup value in its machine-friendly form (`ComingSoon`) as well as its human-friendly form (`Coming Soon`). Until now `rcf` reported every machine-friendly value as a variation to fix.

- **`rcf` asks the variations service for the RCF reading.** A value that is exactly a standard value's machine-friendly form is that standard value, not a variation.
- **Each one is listed as a deprecation**, because Data Dictionary 3.0 stops accepting them. The run prints how many it found with a few examples, and `data-dictionary-variations.json` lists every one under `deprecations` with the standard value it stands for. SDK callers get the count as `stats.deprecationsTotal`.
- **Every other variation is unchanged.** On one provider's sample, 337 variations became 166, plus 171 deprecations, and the 171 that left were exactly the 171 deprecations.

### EntityEvent's incremental-sync check can fail again

- **The baseline is the newest event on the server**, read just before the canary writes (full mode) or the poll (observe mode). It used to be the highest sequence among the first `--max-events` events, which are read oldest first. On any longer log every later event counted as new, so the check passed whether or not anything had been written.
- **Observe mode on a quiet server now waits out its poll window** (`--poll-timeout`, 30 seconds by default) and warns that no new events arrived.
- **A server that refuses the baseline read fails the scenario.**
- Certification verdicts do not change. Observe mode certifies nothing, and full mode's three write scenarios already checked the canary's own events.

### The CLI's default versions, for other hosts

`CURRENT_CORE_VERSION` (`2.1.0`) and `CURRENT_DD_VERSION` (`2.1`) are exported, so a host that names no version can default to what the CLI does.

### The MCP server

The MCP server is not published to npm. These changes are in the repository.

- **`run-compliance` writes its reports under the system temp directory**, not the server's working directory, which the MCP host chooses and which is often not writable. Its answer says where the reports are, carries the certification verdict beside the status, and Web API Core defaults to 2.1.0.
- **`validate` says it is a stub.** Its answer carries `checked: false`, and its description no longer promises failures.
- **`metadata-report` takes a `version`** (default 2.1) and no longer claims to compare a server with the Data Dictionary.

### Housekeeping

- `rcf --help` says `--dd-version` wins and that the payload's `@reso.context` decides only without it. It used to say the reverse, and to call the report DD-2.0 whatever the version.
- `package-lock.json` records the current versions of three workspace packages that had fallen behind.

---

## Certification 0.11.4 – 2026-10-27

`reso-certification 0.11.4`

The CLI reads the credentials file the certification site hands out, a new `restore` command puts a certification server backup back on a Cert API, and a host can compute variations with a module of its own. The published package carries no organization identifiers, and publishing now checks the packed artifact before it leaves.

### The CLI reads the downloaded `credentials.env`

The certification site hands out a file named `credentials.env`, but the CLI never looked for it. Someone who put the downloaded file beside the CLI got an authentication error. At startup the CLI now reads the first of these that exists, and no other:

1. `credentials.env` in the working directory
2. `.env` in the working directory
3. `.env` in the `reso-certification` package root
4. `.env` in the `reso-tools` monorepo root

Only the first is new. The other three are where the CLI already looked, in the same order.

- **The environment always wins.** A variable already set in the shell, in CI or inline is never overwritten by the file.
- **The CLI says what it read.** Before a command runs, it prints the file and the names of the variables it set, never their values.
- **Credentials are masked as they load.** A value whose name ends in `SECRET`, `PASSWORD` or `API_KEY` is masked in everything the CLI prints.
- **A file that exists but cannot be read stops the command** with exit code 2, rather than being skipped for the next one.

### `reso-cert restore` puts a certification server backup back

```
reso-cert restore --path <backup root> --url <cert api> [--execute] [--limit n] [--derive-missing-type]
```

It walks the backup, decompresses each report and posts it to the Cert API's restore endpoint, then prints what it found and what it sent.

- **A dry run is the default.** Nothing is sent without `--execute`, and `--limit` sends only the first few.
- **A rerun resumes.** A ledger beside the backup records each report that landed, and a later run skips them. `--ledger` puts it elsewhere.
- **Whether a report was archived comes from where it sits in the backup,** under its own `archived/` tree, never from a flag.
- **A missing report type is supplied only when two sources agree.** With `--derive-missing-type`, a report written before the type field existed takes its type from its directory, and only when the directory's version matches the report's own.
- **It reads `CLIENT_SECRET`,** the value the downloaded credentials file carries, or `CERTIFICATION_API_KEY`.

### A host can compute variations with its own module

A host that runs the SDK can name a module that computes variations in place of the HTTP variations service:

```
RESO_VARIATIONS_HANDLER=/path/to/module.js
```

The module exports `computeVariations(request)`. It takes the body the service's compute route takes (`metadataReportJson`, `version` and an optional `fuzziness`) and answers what that route answers. On that path no service address or token is needed.

- **It is an explicit setting.** Nothing infers where the SDK is running. Without the variable the HTTP service is called exactly as before, so the CLI and the desktop, which never set it, are unaffected.
- **A failure names the variable.** A module that cannot be loaded, exports no `computeVariations`, throws or answers without a variations report fails the variations step.
- `VARIATIONS_HANDLER_ENV` and the `ComputeVariationsRequest` type are exported for hosts writing the module.

### Publishing checks the packed artifact for organization identifiers

- **The README's example configuration uses synthetic identifiers** for the recipient and the provider system.
- **Publishing scans what `npm pack` produces before it publishes.** `scripts/scan-pack.mjs` fails the release on an organization UOI, or on a bare number beside a USI key, that is not a sanctioned example. RESO's own identifier and a small set of synthetic values are sanctioned. It reads the tarball rather than a diff, because a diff cannot see content that was committed before the check existed.
- **Run it locally with `npm run scan:pack:certification`.**
- A source comment no longer names a provider.

### Documentation and housekeeping

- The tools site publishes every document a guide links to, so the certification run reference and the MCP server's architecture open on the site rather than on GitHub.
- The package README and the guide say where the CLI reads its credentials from, and the CLI reference documents `restore` and `RESO_VARIATIONS_HANDLER`.
- The README says which endorsements need production data and which may be tested against a development environment.
- `.gitignore` covers the output directories a comparison run writes, which carry provider payloads.

---

## Certification 0.11.3 – 2026-10-21

`reso-certification 0.11.3` · `reso-reference-server 0.8.5`

A collection field outside the Data Dictionary no longer fails schema validation when its values are correct, a refused token request now says why, and the reference server says why it could not reach a server it proxies to.

### Collection fields are always read as collections of their element type

A metadata report records a field's **element** type, such as `Edm.String`, and marks a list with `isCollection`. Releases of `reso-metadata-utils` before 0.1.4 kept the CSDL form `Collection(Edm.String)` in the type instead. The schema generator does not recognize that form, so it typed each item of the list as an object. Every value then failed:

```
Schema validation (Property): 2,779 errors, 1 type here (2,779 run total) · MUST be object but found string 2,779 on 1 field (<field>)
```

Most fields escaped this by accident, because the Lookup Resource merge rewrites the type of any field with a lookup. A collection field with no lookup, typically a vendor extension, did not. A list of plain strings that matched the metadata exactly produced thousands of errors and failed the run.

`reso-metadata-utils` 0.1.4 already writes the element type. 0.11.2 accepted any 0.1.x, though, so an install that resolved an older release brought the problem back. This release:

- **Requires `reso-metadata-utils` 0.1.4 or later.**
- **Normalizes every metadata report as it enters the engine,** whether it is generated from a server's metadata or read from a file. A report has the same shape whichever version wrote it.
- **Normalizes again where every JSON Schema is built,** so the `replicate` and `schema` commands are covered when they are given a report file written by an older tool.

If a run failed on a collection field with "MUST be object but found string" and the values are plain strings, rerun with this release.

### A refused token request says why

When the token endpoint refuses `CLIENT_ID` and `CLIENT_SECRET`, the CLI now prints the endpoint's address and the server's reason:

```
OAuth2 token mint failed: HTTP 400 Bad Request from https://cert-api.reso.org (access_denied: Unauthorized).
  The token endpoint refused CLIENT_ID and CLIENT_SECRET. Download a fresh Certification Environment File from your account on the certification site and try again.
  CLIENT_ID, CLIENT_SECRET or TOKEN_URI set in your shell take precedence over the .env file, so check those if a new file changes nothing.
```

Before, only the status was printed, and the variations check then suggested setting a different set of variables. The service messages now name `TOKEN_URI`, `CLIENT_ID` and `CLIENT_SECRET` first, and point back to this line when it was printed. Only the two standard OAuth2 error fields are printed, never the rest of a response, and the client secret is masked wherever it appears.

### The reference server says why it could not reach an upstream server

The reference server's `/api/proxy` forwards requests to another server, such as a certification API. When that server could not be reached at all, the proxy answered `502` with a bare "fetch failed" and logged nothing, so a network that blocks the call looked the same as a server that is down.

The `502` body now carries the reason, and the proxy logs it with the origin and path only, never the query string:

```json
{ "error": "unable to get local issuer certificate", "code": "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "kind": "tls" }
```

`kind` is one of `tls`, `dns`, `connect`, `timeout` or `other`, so a client can tell a corporate network that inspects HTTPS from a server that is down.

---

## Certification 0.11.2 – 2026-10-17

`reso-certification 0.11.2`

A schema finding inside an expanded record now names the field that failed.

### An expanded child's failure names the child's field, not the parent expansion

When a key inside an expanded record is not advertised, the validator checks it against the
child's own definition but files the finding under the parent's expansion field, carrying the
real location alongside it. The report summarizer read only the key it was filed under, so a
provider whose `Property` type declares `Media` correctly was told:

```
$expand Listings: 20/20 item(s) schema-invalid against Property
  – item 0: Fields MUST be advertised in the metadata (field: Media)
```

`Media` is advertised. The field that was not advertised sat one level down, on the `Media`
records themselves. The message pointed at correct metadata and omitted the only name that
would have resolved it, which is worse than saying less: a reader checks the named field, finds
it declared, and concludes the tool is wrong. It takes a reading of the error cache to discover
that the answer was recorded the whole time.

The same finding now reads:

```
  – item 0: Fields MUST be advertised in the metadata (field: Media.MimeType)
```

A finding with no nested location recorded renders exactly as before, so existing messages are
byte-identical and anything matching on the rule text still matches. The rule constants are
untouched.

---

## Certification 0.11.1 – 2026-10-16

`reso-certification 0.11.1` · `reso-metadata-utils 0.1.4`

A metadata report stops carrying the CSDL collection wrapper, an exempt enumeration stops
predicting a failure that cannot arrive, and both specifications default to their latest minor.

### A collection reports its element type, not the wrapper

A metadata report has always carried a collection's element type in `type`, with the
collection-ness in `isCollection`. The CSDL parser preserved the `Collection(<inner>)` wrapper,
which is correct for a parser and wrong once it reaches a report. Collection-ness ended up
encoded twice, and every consumer written against a bare `Edm.*` silently misread the wrapped
form: the JSON Schema generator fell through to `object` and typed the array's items as objects,
so every served string failed with "MUST be object but found string", and the maxLength and
integer-range facets were skipped because they test the bare type names.

Most fields escaped by accident, because the Lookup Resource merge rewrites `type` for anything
carrying a LookupName annotation. A vendor extension carries no such annotation and nothing
normalized it, so a single extension field typed `Collection(Edm.String)` produced 1,109,350 of
those errors against a payload that was a plain array of strings. Reports from the Java commander
carry the unwrapped form, which is why results certified under it were unaffected.

### An exempt enumeration no longer predicts a 2.1 failure

A value carved out by `schema-validation-settings.json` was reported as a warning reading "The
following enumerations in the `<Field>` Field were not advertised. This will fail in Data
Dictionary 2.1". The settings grant the identical exemption under both 2.0 and 2.1, so the
sentence was false wherever it appeared: on a 2.1 run it told a provider they would fail the
version they were being tested on. In one run it accounted for all 2,259,945 warnings, burying
the findings that did matter. An exempt value is now accepted outright and reports nothing.

### Both specifications default to their latest minor

The tooling targets the latest minor of each specification, which is Data Dictionary 2.1 and Web
API Core 2.1.0. Three defaults had drifted from that: the Data Dictionary default named 2.0 in two
places and the Web API Core default named 2.0.0, while the matching current-version constants
already named 2.1 and 2.1.0.

The cause was a supported-versions list that did not include 2.1. Everything derived from it, so
`isValidDataDictionaryVersion('2.1')` returned false and the legacy Data Dictionary runner
rejected a 2.1 run outright. Live runs were unaffected, because the current runner passes the
version explicitly rather than relying on a default. Each default now derives from its matching
current-version constant instead of restating a number, so a future version bump is one edit.

### Field selection can be overridden, and an override now decides the outcome

Core testing samples live data and picks, per type, the field most likely to produce a meaningful
query. A provider who knows their own data can name a field instead. That already existed, as
`--prefer-fields` and `coreOptions.preferFields`, but it only moved the named field to the front of
a ranked list. The runner walks that list and falls through when a field is not queryable, so a
named field the service would not filter on quietly handed the test to an automatic choice. The
report then read the same as an unsteered run.

It is now `--field-overrides` and `coreOptions.fieldOverrides`, and the named field is the field
that gets tested. Nothing automatic sits behind it, so a field the service will not filter on fails
its test. That is the point of naming it: if you steer, you own the outcome.

Three limits keep that from being a trap. An override still cannot invent a candidate, so naming a
field that is absent, of the wrong type, or holding one distinct value across the sample leaves that
selection automatic and is reported as unmatched; a typo costs that one override and nothing else.
An override is sparse, replacing selection for one data type on one resource, and for an enumeration
for one representation, so a provider serving `Collection(Edm.String)` and `Collection(Edm.EnumType)`
fields side by side keeps both certified by their own scenarios. And every override is recorded in
the report as `fieldOverrides`, carrying what was requested, what took effect, what matched nothing
and what was not well formed, because a run whose verdict was decided by a named field has to say so.

Each entry is `Resource.Field`. A bare field name is no longer accepted: an override is binding, and
a bare name applies to every resource carrying that field, so one entry could decide several
resources at once.

`--prefer-fields` and `coreOptions.preferFields` are removed. Both are still recognized and print an
explanation naming the replacement, and neither value is carried over, because applying the new
binding behavior to a list written for the old one would change what a run certifies.

### A schema validation failure says what failed, on every page

A replication that failed JSON Schema validation logged one line per page reading only "Schema
validation errors found in the <Resource> payload!" with no count, no field and no error class. A full
replication is thousands of pages, so a run whose first page had a problem produced thousands of
identical copies of a sentence that was impossible to ignore and told the operator nothing. One run
reached roughly 885,000 records that way.

Every page that has errors now prints one line carrying the running totals and the per-class
breakdown. The line is not printed less often: a page with errors that printed nothing would read as
a page that passed, and silence is not a safe default when the subject is a failure. A page with no
errors prints nothing, which is the one case where silence is correct, so total silence across a run
means nothing was found anywhere rather than nothing was reported.

```
Schema validation (Property): 17,715 errors, 3 types here (23,705 run total) · MUST be advertised in
the metadata 17,311 on 6 fields (Rooms, City, CountyOrParish, MlsStatus, StreetSuffix, +1 more) · …
```

Three properties of that line are deliberate. The lead number is **this resource's own** count, so it
reconciles against its own breakdown, and the cumulative figure is shown separately and labeled;
leading with the cumulative figure meant a resource with none of its own printed a five figure count
and no breakdown at all, which read as catastrophe on a clean resource. Error classes and their
fields are both ordered **largest first**, because a cap that hides by insertion order reliably hides
the field that matters: on a live run the largest contributor was collapsed into "+1 more" while a
field with a hundredth of its count kept a visible slot. And the whole state stays on one line, so a
long run is still greppable and a page count is still a line count.

A type mismatch also records **which value** failed, not only how many did. The value was computed to
build the message ("MUST be number or null but found string") and then discarded, so a report could
say "56 strings in CeilingHeight" and leave an operator unable to act, since an empty string, "8.5"
and "N/A" are three different conversations with a provider. Those values now appear on the field in
the errors report, bounded at 25 distinct values with a count of what was omitted, because a type
error can be on free text and its distinct set is unbounded.

Every number here was already in the accumulator at the time, so this reports what the run already
knew. The strict mode failure carries the totals in its message as well, since a caller that surfaces
only the message was reporting a failure with no magnitude.

### Smaller changes

- The OData client reports the version its package publishes. The constant said 0.2.3 while the
  package was 0.2.4, so the client identified itself as the previous version in its User-Agent.
- The standalone `metadata` command takes the Data Dictionary version as `-v, --version` instead
  of stamping one version into every report it produces.
- The certification documentation leads with Data Dictionary 2.1 and Web API Core 2.1.0. Earlier
  minors remain supported and are named as such rather than shown as the default.
- The Core run summary names the field overrides that took effect, so the record of what was tested
  survives in a continuous-integration log rather than only in a live terminal.

---

## Certification 0.11.0 – 2026-10-15

`reso-certification 0.11.0`

Strict mode becomes the default for Data Dictionary runs, and two corrections change which
providers pass.

### A run now enforces what it validates

A Data Dictionary run that did not pass `--strict` validated every payload and then enforced
nothing. The errors were written to the report and the run was reported as passed, so a provider
could hold a passing Data Dictionary result with thousands of schema validation errors recorded
beside it.

Two defaults had drifted apart inside the SDK. Enforcement defaulted to off while validation
defaulted to on, so the work was done and the result was not acted on. The legacy replication module
and the legacy command line had documented strict as the default throughout; only the newer path had
moved away from it.

Strict is now the default. `--no-strict` turns it off, and the run keeps going so that a single pass
collects everything a feed needs fixed. Validation is no longer tied to enforcement: previously an
explicit `strictMode: false` switched validation off altogether, which meant the one mode that
exists to produce a full error list produced none.

A run made with `--no-strict` is **not eligible for certification**, and says so. The reason travels
with the verdict, and `report.json` carries it as well, so a consumer reading only the summary file
cannot mistake the outcome for a certifiable result. That field is present only when a run is
ineligible, so a certifiable run's summary is unchanged.

A relaxed run also produces its full set of reports. Previously a run that found errors wrote the
error file and nothing else, with no warnings file and no availability analytics, so the run with
the most to report produced the least.

### A failed run no longer reads as a crash

Stopping on schema validation printed a stack trace with the entire validation result inspected
beneath it, twenty-five lines of it, for what is an expected outcome of a certification run. With
strict on by default that would have become what every provider with schema errors sees.

The replication step now reports the failure the way the variations step already did, by returning a
failed status rather than throwing, and the replicator's top-level handler follows the rule its own
inner handlers state: log only when swallowing, because a caller that receives the error reports it.
The failure line carries the counts and names the file holding the detail:

```
Failures (1):
  ✗ Replicate and validate: Schema validation errors found in the Property payload – 6,728 errors
    and 3,411 warnings recorded in data-availability-schema-validation-errors.json.
```

### A decimal without a stated scale is no longer typed as an integer

Any numeric field with no `Scale` facet was typed as an integer, including `Edm.Double`. Scale is a
`Edm.Decimal` facet and means nothing on a double, and both RESO specifications name `Edm.Double` as
a sanctioned way to express a decimal value, so this failed providers for declaring what the
specification permits. It was found on a live run against metadata carrying 71 `Edm.Double`
properties, every one of which was typed as an integer.

A field is now typed as an integer only when it is an `Edm.Decimal` whose scale is explicitly zero.
An omitted scale is no longer read as a statement about the value, which matches the Data Dictionary:
decimals may carry precision and scale attributes, and those attributes may also be omitted.

### Variations review

A mapping's strategy now travels through the suggestion sheet, so an exported review states whether
a mapping came from Fast Track or from the matcher rather than losing that on the way out. A review
exports to a sheet that can be filled in and submitted back, and the desktop client's sheet is read
back in the same shape.

### Smaller changes

- A Web API Core run can save what the server returned, not only what was asked for, which makes a
  failed assertion reproducible from the captured payload.
- Assertion text is written with an en dash, the dash RESO style allows.
- Stale test counts in the documentation were corrected.

---

## Documentation patch – 2026-10-14

`odata-expression-parser 0.1.1` · `reso-validation 0.1.1` · `reso-client 0.2.4` ·
`reso-reference-server 0.8.4` · `reso-certification 0.10.9`

Documentation only. No code changed in any of the five packages.

### Every package page on npm said the package was not on npm

Five README files carried the line "This package is not on npm yet. Install from the `reso-tools`
monorepo on GitHub," followed by a `git clone`. All five packages have been published for some time,
so the first thing a reader saw on the package page was an instruction not to install the package
they were looking at.

The same line was in four of the user guides, which is where a reader who follows the guide link
lands: `reso-certification`, `reso-client`, `reso-validation` and `odata-expression-parser`. The
first sweep covered README files only and missed them. The guides are not in any package's `files`
list, so they never shipped to npm; they reach the documentation site from `main`, and those
corrections go live on merge rather than on a publish.

The install sections now lead with `npm install @reso-standards/<package>` and keep the monorepo
build as the secondary path, matching the shape `reso-metadata-utils` already used. The
`reso-certification` page also documents `npx @reso-standards/reso-certification`, which resolves to
the `reso-cert` binary; that was verified against the published package rather than assumed.

Two statements that only made sense while the packages were unpublished are gone with it: the advice
to consume the SDK through `npm link` or a `file:` dependency.

### The certification docs no longer position the toolkit against Java

"No Java required", "does not depend on running a Java toolchain" and "with no Java toolchain" are
out of the `reso-certification` guide and README. The toolkit is described by what it is, pure
TypeScript on Node.js 22+, rather than by what it is not. `MIGRATION.md` still names the Java tools,
because migrating off them is its subject.

`reso-mcp-server` keeps its own wording. It is `private: true` and deliberately unpublished, so
"not published to npm" is correct there.

### It also repairs the provenance link

npm showed a "commit not found" warning against `reso-certification 0.10.8`, because the commit its
provenance attestation names was squashed away when v1.0.0 was cut. Provenance records the commit of
the publishing run, so publishing from the new `main` replaces the dangling reference. Nothing had to
be done for this beyond republishing.

---

## v1.0.0 – "Luna" – 2026-10-13

The first stable release. RESO Tools splits into a **public, npm-published core** and a private application tier, so any project can consume the RESO libraries and the certification runner without the monorepo.

> Everything below shipped in v1.0.0. The package versions listed under "Package
> releases rolled into v1.0.0" were published during its development, so they are part of
> this release rather than successors to it.


Two changes in it alter behavior for everyone, and both are about which environment a run talks
to.

### The desktop client authenticates against production

The login default was `certqa.reso.org`. Because the certification environment also selects which
variations store a run reads, every released client put its users on QA's store. The default is now
`certification.reso.org`.

Flipping the default alone would not have been enough. Four places named the QA host independently
and three of them would have become false: the login modal, the login page and the live-data badge
each printed `certqa.reso.org` as literal text, so a production build would have told a user it was
connecting to QA while authenticating against production. All three now derive the host from the
configured origin.

The fourth was not cosmetic. Cloud submission defaulted its target to QA, so a production build
would have logged a user into production and then offered to submit their results to QA. It now
follows the configured environment. QA remains available as an explicit choice in that dropdown, and
local development still runs against QA – `npm run dev` targets QA and `npm run dev -- --env prod`
targets production.

### Windows builds are signed

Windows installers were unsigned. electron-builder skips code signing and still exits 0 when it
cannot find an identity, so the builds looked green. They are now Authenticode signed through Azure
Trusted Signing, and CI fails the release unless every shipped executable carries a valid signature
with the expected publisher **and a timestamp**. The timestamp is not a formality: the signing
profile issues three-day certificates and rotates them daily, so an untimestamped installer would
stop validating within 72 hours of being built.

macOS builds remain Developer ID signed, notarized and stapled.

### Downloads resolve without a version in the URL

Release assets no longer carry the version in their filename, so the README's per-platform links
always point at the newest build. Rollbacks and specific builds come from the releases list.

### Documentation

The per-package test counts in the root README summed to 1,963 against a badge claiming 2,785. Every
count is now taken from the run that produced the badge. Four package READMEs carried stale counts
as well, the largest understating `reso-certification` by 648 tests.

---

### Public/private split + npm publishing

- **Seven public packages now publish to npm** via per-package Trusted-Publishing (OIDC) CI: `reso-common`, `reso-metadata-utils`, `reso-client`, `odata-expression-parser`, `reso-validation`, `reso-certification`, and `reso-reference-server`. Consumers install them from the registry with `^` version ranges – no monorepo required.
- **The application tier moved to `reso-tools-private`:** the browser UI, the Electron desktop client, the CORS proxy, and the test-data generator. The public reference server switches to committed static seeds; the desktop app is built in `reso-tools-private` and published here as a downloadable release.
- **npm workspaces** replace the bootstrap script – `npm install` links every package once and `npm run build` builds in dependency order (#230).
- Pre-publish package audit plus LICENSE / `publishConfig` / `files` readiness across the public set (#220).

### New shared metadata packages (the metadata split, #221)

- **`reso-common`** – the universal, zero-dependency RESO metadata model, projections and EDMX generator, and the single source of truth for the metadata shape: `buildMetadataMap`, the variations-matching helpers, and the DD reference metadata are all consolidated here. Runs unchanged in the browser and on the server.
- **`reso-metadata-utils`** – the dependency-requiring side: CSDL parsing and validation (CSDL/XSD), EDMX → metadata-report serialization, and live metadata fetching, migrated out of `reso-client`.
- Cut the legacy `@reso/reso-certification-etl` tarball dependency – the in-package v2 ETL now supplies the DD reference and stats engine.

### `reso-cert` – per-step certification CLI (#251)

Each certification step is now a standalone `reso-cert` command, so vendors can run any step in CI:

- **`schema`** – validate a payload against DD JSON Schema, or generate the schema from a metadata report.
- **`metadata`** – validate CSDL metadata (now requiring an `EntityContainer`) and convert it to a RESO metadata report.
- **`replicate`** – sample a resource via all four replication strategies (TopSkip, Timestamp Asc/Desc, NextLink), with `--strict`.
- **`find-variations`** – run DD value variations over the v2 Variations Service, from a `--metadata` file or `--from-server`.

These join the existing `add-edit`, `entity-event`, `core`, and `dd` commands.

### Certification correctness

- **Web API Core enum handling (IsFlags):** a shared enum-value decoder, the `resolveEnum` / `EnumField` abstraction, and correct IsFlags / collection / string-enum value selection, with adversarial fixes.
- **Fail-closed schema validation** for enum values a server serves but does not advertise.
- **DD metadata gate** wired into the pipeline – disallowed synonyms, closed-enum membership, field-type mapping, Lookup Resource sentinels, and finding severity + SHOULD warnings.
- CSDL semantic validation now requires an `EntityContainer`.

### Security

- Cleared npm vulnerabilities across all packages; removed the unused legacy cert-utils and the `xlsx` dependency; bumped Vitest to 4.
- Recorded the v1.0.0 pre-publish security audit.

### Package releases rolled into v1.0.0

Published while v1.0.0 was in development, newest first.

### reso-common 0.4.1 · reso-certification 0.10.8 – 2026-10-06

**The `reso-cert` CLI has not been runnable from npm since 0.10.2.** Five consecutive releases
shipped it non-executable. This release fixes that, and it is the reason to upgrade.

Publish `reso-common` first. `reso-certification` calls `parseReplicationProgress` and
`summarizeReplicationProgress` at runtime, and those arrive in 0.4.1. The manifest requires
`^0.4.1` rather than `^0.4.0`, because a range is the only place that constraint can be stated.
Publishing bottom-up would have hidden it – `^0.4.0` resolves to 0.4.1 once it exists – while anyone
with a lockfile pinning 0.4.0 would get a package whose progress renderer calls two functions that
are not there.

These publish as stable versions, as part of v1.0.0 rather than a beta.15 round. An earlier draft
of this entry planned `-beta.1` prereleases so that the version string itself would disclose that
the vendor replay for this engine delta had not yet run. That is no longer how it is disclosed:
consumers on a caret range pick `0.10.8` up on their next install, so **the replay has to run
before the release rather than be signalled by the version**.

#### A skipped scenario was reported as passed

A scenario that could not run was recorded with `passed: true`, so a report could not distinguish a
check that succeeded from one that never executed. Skipped scenarios now carry `passed: false` and a
`skipReason` naming why, and both tallies guard on the skipped flag.

This is the most important line in the release. A report produced before this change may show a pass
for a check that did not run.

#### A run could pass having verified nothing

`deriveStatus` ignored `skipped` entirely, so a Data Dictionary run whose reference metadata failed
to load reported an outcome of `passed` having validated no metadata at all. `getReferenceMetadata`
returns null rather than throwing when its JSON cannot be read, which makes the validation step
return skipped, and nothing downstream objected.

Every endorsement now states its own rule as `validForCertification`, a required positional
parameter of `createPipeline`. Required rather than optional, because an optional rule would have to
mean something when absent, and the only available meanings are certifiable by omission or refusing
every run of a correctly written endorsement.

#### report.json states its own verdict

`report.json` carried five keys and no verdict field, so the run's outcome existed only inside the
English remarks sentence and a consumer had to pattern-match prose to learn whether a run passed.
That is how the outcome defect above went unnoticed in this file: `report-detailed.json` at least
carried a contradictory steps array that a careful reader could catch it on, while `report.json`
offered nothing to catch it with.

#### The bearer token reached stdout

`--output json` was a bare serialization of the pipeline result. The result carries the accumulated
context, the context carries the bearer token every step uses after authentication resolves, so the
live credential went to standard output – in the output the guide recommends archiving. Measured
with a sentinel, it came back at `context.authToken`.

Two layers now cover it, because each catches what the other cannot. The credential is dropped from
the serialized context, which removes the path we knew about. And a value-keyed mask catches it
wherever else it surfaces, because a denylist of field names only ever protects the fields someone
remembered, and this leak happened precisely because nobody enumerated what the context held.

#### Two silent wrong answers in the Lookup replication walk

A 200 response whose `value` is present but is not an array was read as an empty page, which ended
the walk and reported that the resource exists and has no rows. That is now refused. An absent or
null `value` is still treated as an empty page, deliberately, so this cannot newly fail a provider
that answers an empty collection that way.

And a server that ignores `$skip` serves the same rows at every cursor position. Those pages are
never empty, so the walk's only termination condition never fired. The walk now stops when the
cursor does not move.

#### The executable bit

`tsc` emits a **newly created** file in `dist/` as 0644, and leaves the mode alone when it overwrites
an existing one. `prepublishOnly` runs the build and `npm pack` preserves whatever mode is on disk,
so every tarball from 0.10.2 onward carried `package/dist/cli/index.js` as `-rw-r--r--`.

Two corrections to how this was first described, both measured rather than assumed. **npm does
restore the bit on install** – its `bin-links` step chmods the bin target – so a consumer installing
from the registry was not affected. Verified by packing a tarball with the bit deliberately cleared,
installing it, and finding the installed target at `-rwxr-xr-x`.

Where it bit was **local development**. Nothing chmods anything after a bare `npm run build`, and the
workspace bin link then points at a file that is no longer executable, so `./dist/cli/index.js` and
`npx reso-cert` both answer `Permission denied` inside the repository. Verified by removing the chmod
from the build, deleting `dist/`, and rebuilding: the fresh file comes out `-rw-r--r--` and both
invocations fail. That the mode survives an overwrite is also why this went unnoticed for five
releases – once any developer's copy had the bit, their rebuilds kept it.

It misdirected as well as failed. `npx` treats a non-executable local bin as unusable and falls
through to the registry copy, which had the same defect, so the error named a path inside the npx
cache and pointed away from both the cause and the local build the user meant to run.

The build now sets the bit, and a test in each package asserts it by reading the path out of the
`bin` field, so renaming an entry point cannot leave the test passing against a file nobody ships.

#### Plain http on loopback

`ensureHttps` normalizes `TOKEN_URI` and `RESO_SERVICES_URL`, upgrading a plain `http` address to
`https` because a credential travels on both. It was doing that on loopback too, which is wrong: the
only way to satisfy it is to generate and trust a local certificate to run a service on your own
machine, and the rewrite was silent, so the failure arrived later as a connection error naming
neither the rewrite nor the variable.

`localhost`, the whole 127.0.0.0/8 block and `[::1]` now keep plain http. They are matched by exact
equality on the parsed hostname, so a lookalike such as a host ending in `localhost` is still
upgraded. `host.docker.internal` is deliberately not exempt, because it resolves off the container
and Docker can reach a loopback address directly. Everything else still upgrades, and an empty
value, an unparseable address and a non-http scheme are all still refused.

**Worth knowing if you rely on the old behavior:** an http address that is *not* loopback is still
rewritten to https silently rather than refused. That is deliberate, since no operator means to send
a credential unencrypted, but it does mean a non-loopback http endpoint will fail to connect rather
than report a scheme problem.

#### Packaging

Two tarballs carried files nobody needs. `reso-certification` shipped seven test fixtures inside
`dist/etl/test`, swept in because the build copies `src/etl` wholesale. `reso-mcp-server` declared no
`files` field, the only package that did not, so its tarball carried its own source, its four test
files and its `tsconfig.json`.

#### Refreshed Data Dictionary reference metadata

`reso-common` carries the DD reference metadata that the certification pipeline validates against,
and the copy it has been publishing is wrong. Every version published so far ships a DD 2.1 with
`FeedTypes` on the EntityEvent Resource.

`FeedTypes` annotates a data element with the feed types it is available in: BBO, IDX, PDAP and VOW.
EntityEvent is the change-notification envelope rather than a data resource, so the annotation does
not describe anything a consumer can act on. A client does not subscribe to EntityEvent per feed
type.

Corrected upstream in the authoritative sheet, since these files are a pure projection of it and
hand-editing them is not a repair. DD 2.1 goes from 2,140 fields to 2,139 and `FeedTypes` from 41
resources to 40. `Property` and the Field Resource keep it, which is where it belongs. The 1.7 and
2.0 files are unchanged apart from their generation stamp, because `FeedTypes` is a DD 2.1 element
and those sheets carry no `FeedTypes` rows at all.

Two consumers do not pick this up from a `reso-common` publish and need their own step. The
certification backend's DD reference Lambda layer holds an independent copy, so server-side batch
validation keeps answering from the old data until that layer is republished. The desktop client
packages these files from the published `reso-common`, so it needs this release and then a rebuild.

### reso-common 0.4.0 – shared lock identifiers for certification variations – 2026-09-29

Additive. Two builders and a stem constant, no behavior change to anything existing.

A variations lock is coordinated by string equality on an identifier and nothing else. There is no requirement on what a lock may be taken on, and the table holding them is shared with other resource kinds, so the identifier is the entire contract. It was being built independently by the certification service, to find a lock, and by the review client, to take one – in two repositories that share no package.

Drift between two such copies is silent. A lock exists that nobody else can address, its holder believes they hold the resource, everyone else sees it free, and both proceed. Nothing errors. A test on each side spelling out the format catches an accidental edit but not a deliberate one-sided change, which is how the two came to disagree while both suites stayed green.

Now exported from the package root:

- `variationsReportUrn(environmentName, ddVersion, providerUoi, providerUsi, recipientUoi)`
- `variationsCanonicalStoreUrn(environmentName)`
- `VARIATIONS_URN_STEM`

They name the thing rather than the mechanism acting on it. Locking is the first consumer and the one that forced the shape, but the same identifier is what any other use would want – a notification about a report, an audit entry, a permission attached to one. A lock stores it as its `resourceId`: the id of the resource being locked, not an id of the lock.

The form follows the ARN discipline rather than any existing `urn:reso:` precedent – every scoping dimension is a named position, and the resource type precedes the identity so it selects which rules apply. Past the `urn:reso` stem each sub-branch is owned by different functionality and governs its own grammar, so this subtree owes its shape to neither `metadata` nor `upi`.

Two dimensions the previous path-shaped keys were missing. The **environment**, without which the same report in QA and in production produced the identical key and a reviewer in one environment locked out a reviewer in the other – there is one locks table and the row carries no environment. And the **resource type**, without which a report lock and the canonical-store lock shared a prefix and were told apart by counting segments; a validation check that inferred the type that way would have rejected the canonical lock and broken the decisions endpoint.

The builders refuse an empty coordinate or one carrying the `:` separator. Both produce a well-formed-looking identifier that silently means the wrong thing: an empty position collides with any other identifier missing the same one, and an embedded separator shifts every position after it, so `('A:B', 'C')` and `('A', 'B:C')` are the same string. This validates construction, which is a different thing from validating an identifier handed in – the latter imposes a shape the system does not require.

Safe to re-format at any time: every lock expires on its TTL, so no identifier minted under an earlier grammar is ever read back.

---

### reso-reference-server 0.8.2 – exported metadata utilities for embedding hosts – 2026-09-28

A published-package patch – no monorepo release. Additive: four symbols exported from the package root, no behavior change.

`createApp` returns `{ app, dal, cleanup }`, so a host embedding the server can already mount its own routes on the Express app before listening. But anything it mounts needs the same metadata and data access the built-in routes use, and the package's `exports` map is `.` only, which blocks deep imports into `dist/`. So an embedding host could reach the `dal` and then do nothing useful with it.

Now exported from the root:

- `TARGET_RESOURCES` and `reconcileLookups`
- the `DataAccessLayer` and `ResourceContext` types

The other metadata helpers a caller is likely to want – `getFieldsForResource`, `getKeyFieldForResource`, `getLookupsForType`, `isEnumType` – are already public from `@reso-standards/reso-common`, as are the `ResoMetadata`, `ResoField` and `ResoLookup` types. So this closes the gap rather than opening a new surface.

Prompted by the desktop client, which mounts a data generator of its own and had been reaching the server's internals through a patched build rather than a supported entry point.

---

### reso-certification 0.10.7 + reso-reference-server 0.8.1 – 2026-09-28

A published-package patch to two packages – no monorepo release. Both already declared `@reso-standards/reso-common ^0.3.0` in source, but neither had been republished since, so the versions on npm still carried `^0.2.0`. Every consumer therefore resolved reso-common to 0.2.x and nothing could reach 0.3.0, however recently it had been installed.

#### What that cost

- **Pre-rollback DD 2.1.** reso-common 0.2.1 ships the DD 2.1 reference metadata from before the 2026-09-18 sheet rollback – 44 resources and 2,167 fields, still carrying the `Model` resource. 0.3.0 ships the corrected 43 / 2,140.
- **No element level.** The variations record model landed in reso-common 0.3.0. Consumers pinned to 0.2.x have no element-level surface, so code written to read the level falls back to inferring it – which is how expansions came to be reported as fields with no suggestion.

#### The change

Version numbers only. Both dependency ranges were already correct; npm simply rejects a republish at an unchanged version, so `reso-certification` goes 0.10.6 → 0.10.7 and `reso-reference-server` 0.8.0 → 0.8.1. Consumers on `^0.10.0` and `^0.8.0` pick these up automatically, and reso-common then resolves to 0.3.0.

No behavior change in either package beyond what the newer reso-common brings.

---

### Web API Core 2.1.0 – `$expand` data-validation + version normalization (desktop v1.0.0-beta.12) – 2026-09-11

A coordinated patch across `reso-metadata-utils` (0.1.1 → 0.1.2) and `reso-certification` (0.10.5 → 0.10.6), shipped in desktop **v1.0.0-beta.12**. Consumers on `^0.1.0` / `^0.10.0` pick these up automatically. Three separate bugs let Web API Core 2.1.0 `$expand` per-item schema validation silently skip in real (desktop / config-mode) runs; this closes all three and tightens the `$expand` gate.

#### `reso-metadata-utils` 0.1.2 – declared EntityTypes in the metadata report

- **Contained / expansion-only types are no longer dropped.** `getAllFields` keyed the report off the entity container's EntitySets, so a declared EntityType with no EntitySet – an OData containment-navigation target (`ContainsTarget="true"`, e.g. a contained `Media` collection) – was omitted. Downstream JSON-Schema generation then emitted a `$ref` to a definition that was never built, ajv failed to compile, and the whole `$expand` validator degraded to a 200-only gate, so schema-invalid expanded data went uncaught (a false-pass). Every declared EntityType is now emitted, keyed by type name so a `Collection(Ns.Type)` reference always resolves; deduped against the served entry keys so a contained type can never clobber a served resource. No-op for conformant RESO metadata (EntitySet name == type name).

#### `reso-certification` 0.10.6 – `$expand` gating + Core version normalization

- **Config-mode version normalization.** Config sources supply the Core version as `"2.1"` (two-part) while the gates compared against the literal `"2.1.0"`; a bare cast let `"2.1"` through, so the `$expand` schema-validator gate read false in config-file mode – the data-validation half never ran on desktop / config-mode runs (a false-pass). Versions are normalized once at the SDK boundary (`coerceCoreVersion`), and an unknown/newer version clamps **up** to the current minor rather than down to the oldest baseline.
- **The `$expand` gate enforces the data.** A present expansion must be a Collection of the target EntityType (a JSON array of entity objects; a malformed 200 envelope fails). Non-2xx (403/501) skips – expansion is optional, and not-accessible ≠ non-conformant. A collection navigation-property-path returning 204 fails: a collection returns 200 with an empty result set, never 204 (OData §11.2.7 / web-api-core §2.5.10.2, §2.6.1).
- **`$expand` and the navigation-property-path form must be data-consistent (OData §11.2.7).** Both resolve the same relationship on the same entity, so they must agree on whether related entities exist; a records↔empty disagreement is a determinate fail. Both legs treat an empty page + `@odata.nextLink` as has-records, so server-driven paging never false-fails.
- **`$select` may return additional fields** (OData 4.01 §11.2.5.1 – a service may return more than requested): the prior extra-field warning is dropped.

**Tests:** Full monorepo suite now 2,181 passing across 8 packages.

---

### reso-certification 0.10.5 – 2026-09-02

A published-package patch to `reso-certification` – no monorepo release. Consumers on `^0.10.0` pick it up automatically; behavior-preserving for the CLI and cert-backend (no test-count change), and no other package changed.

#### `reso-certification` 0.10.5 – bundle-static legacy-schema + DD-reference loads (reso-tools-private #102)

- **Desktop cert-worker fix.** The legacy JSON-schema module and the DD reference JSON were loaded via a computed `createRequire` path and a template-literal `require()`, which esbuild could not statically follow – so in the packaged desktop app they did not load, and Web API Core 2.1.0 `$expand` per-item schema validation silently degraded to "unavailable" (the nav gated on the HTTP 200 alone). Both loads are now bundle-static: a lazy dynamic `import()` with a literal specifier for the legacy module, and a per-version `switch` for the DD reference JSON, so esbuild inlines them into the cert-worker bundle.
- **Behavior-preserving** for the CLI and cert-backend (they run from `dist`, where the old paths resolved); full cert suite green (1,064 passed / 2 expected-fail). The desktop bundle now inlines the legacy schema and all three DD JSONs, verified by a new runtime load smoke in the bundler (reso-tools-private).
- Unsupported-version metadata lookups now **fail loud** (log) instead of silently returning empty.

---

### reso-certification 0.10.4 – 2026-09-02

A published-package patch to `reso-certification` – no monorepo release. Consumers on `^0.10.0` pick it up automatically; no other package changed (`reso-client` stays 0.2.2, `reso-common` 0.2.1).

#### `reso-certification` 0.10.4 – Web API Core 2.1.0 Lookup Resource certification

- **Exhaustive `/Lookup` fetch by `LookupName`.** The served Lookup Resource is paged all the way through for each queried `LookupName` (`@odata.nextLink` followed with no page cap), so value presence reflects the provider's entire catalog rather than the first page – there is no server-side value filter on `/Lookup` yet. A per-run cache keyed by `LookupName` dedupes the fetch across fields that share an enumeration.
- **Value presence across all three wire forms.** A served value is matched against the union of `LookupValue`, `StandardLookupValue`, and `LegacyODataValue`, so a provider serving any legal form of a cataloged value is not false-failed.
- **Gating StandardLookupValue validity.** Each declared `StandardLookupValue` is validated against the Data Dictionary standard set for the field's DD type – never the provider's arbitrary `LookupName` – with an any-DD-enum fallback for open enumerations that carry no standard set. A non-standard declared value fails Core.
- **Both gates honor `ignoreEnumerations`.** The committee-approved `schema-validation-settings.json` exemption (keyed by DD major.minor version) is threaded into both the presence and validity checks, so an exempt open or local field is never false-failed.
- **Tests:** new coverage for exhaustive paging, the tri-form presence union, the field-type DD-standard join, and the ignore-list exemption. Full monorepo suite now 1,963 passing across 8 packages.

---

### reso-certification 0.10.3 – 2026-09-01

A published-package patch to `reso-certification` – no monorepo release. Consumers on `^0.10.0` pick it up automatically; no other package changed (`reso-client` stays 0.2.2, `reso-common` 0.2.1).

#### `reso-certification` 0.10.3 – Web API Core 2.1.0 `$expand` + served-resource gating

- **Declared-but-not-served carve-out for top-level resources.** A required 2.1.0 resource (Property, Member, Office plus Field, Lookup) that is declared in the metadata but absent from the service document now resolves to Not Applicable under the 2.1.0 carve-out instead of hard-failing as in 2.0.0. Backed by a new service-document parser and a run/fail/na serving decision, masking only on positive determinate agreement across both authoritative surfaces.
- **`$expand` per-item schema-validation gate.** Each expanded child item is validated against its target entity type in DD/Core mode (strict: unadvertised field, wrong type, over-length value, and null collection all fail), and a declared collection navigation is gated on that validation – a schema-invalid expanded item fails Core. New `expand-schema` SDK module; the validator degrades conservatively (gates on the 200 alone) if it cannot be built.
- **Non-gating related-record-key warning.** When an expanded item's `ResourceRecordKey` does not match the parent key, the run emits a non-gating warning – instrumenting the pain point per the cert-warnings convention rather than gating on it.
- **CLI:** shared option builders (auth, server URL, output, report directory) centralized in `shared-options.ts` – an internal refactor standardizing universal flags across commands, no behavior change.
- **Tests:** 8 new or expanded test files covering serving decisions, `$expand` gating, the RRK warning, and `$expand` sampling. Full monorepo suite now 1,944 passing across 8 packages.

---

### reso-client 0.2.2 · reso-certification 0.10.2 – 2026-08-30

A targeted post-Luna patch to two published packages – no monorepo release. Consumers on `^` ranges pick these up automatically (`reso-certification` resolves the new `reso-client` through its `^0.2.0` range).

#### `reso-client` 0.2.2 – resilient HTTP client (#273)

- **Retry with capped backoff** on transient `429` / `503` responses, so a certification run survives provider rate-limiting instead of failing on the first throttle. A shared `createResilienceSession` wraps the client with this behavior.
- **Graceful deadline stop:** when a run's time budget is spent, remaining checks report NOT TESTED (the run is `incomplete`) rather than failing. `isDeadlineError` lets callers propagate the stop cleanly without discarding already-collected results.

#### `reso-certification` 0.10.2 – `reso-cert rcf` + hardening

- **New `reso-cert rcf` command** – RESO Common Format certification. It infers a DD-2.0 metadata report from RCF payload data, then runs DD schema validation and variations against the inferred report.
- **Inference correctness:** detect payload-local collection enums, keep leading-zero codes (`01`, `007`) as string values rather than numbers, and reject impossible calendar datetimes (`2023-02-30T…`) instead of mis-typing them as `Edm.DateTimeOffset`.
- **Recover mis-named expansions by shape,** including depth-≥2 nested renames (kind matching).
- **Canonical RESO Data Availability Report** shape from the `rcf` command, and a fail-closed non-zero exit on a zero-record submission so an empty or unreadable payload never reads as a clean pass.
- Adopts the `reso-client` resilience layer for graceful deadline handling.

---

---

Releases before v1.0.0 are not listed here. The full history is retained in RESO's internal
archive. Most earlier versions also carry a git tag in this repository, though not all of them do:
tagging began at v0.2, and v0.1, v0.3, v0.11 and the v0.0.x series were never tagged.
