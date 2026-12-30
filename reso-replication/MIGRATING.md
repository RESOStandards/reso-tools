# Moving from reso-cert to reso-replicate

`reso-replicate` takes over replication and schema validation from two commands of the RESO Certification CLI: `reso-cert replicate` and the validation part of `reso-cert rcf`. This guide maps each option and lists what changes in the results.

## What Moves and What Stays

| Task | `reso-cert` | `reso-replicate` |
|---|---|---|
| Replicate a Web API | `replicate` | `replicate --url` |
| Validate Web API records | `replicate --json-schema-validation` | `validate --url`, or `replicate --url --validate` |
| Validate RESO Common Format (RCF) payloads | `rcf` | `validate --rcf` |
| Read RCF payloads without validating | `rcf --skip-schema-validation` | `replicate --rcf` |
| Infer a metadata report from RCF payloads | `rcf` | Not available; use `reso-cert rcf` |
| Check variations | `rcf` | Not available; use `reso-cert rcf` |
| Start a certification run | `rcf --start-cloud-run` | Not available |

New in `reso-replicate`:

- **Resume.** With `--state`, a stopped run continues from the last page it holds.
- **The merge audit.** `audit` reconciles the records held with what the server serves now.
- **Change events.** `events` reads what changed since a consumer last read.
- **Progress for programs.** `--json` writes each event as a line of JSON.

## Replicating a Web API

Before:

```bash
reso-cert replicate --url https://api.example.com/odata --strategy NextLink --resource Property \
  --json-schema-validation --metadata metadata-report.json --output-dir ./out
```

After, with the bearer token in the environment variable `RESO_TOKEN`:

```bash
reso-replicate validate --url https://api.example.com/odata --models Property \
  --strategies next-link --expand none --state ./state --out ./out
```

| `reso-cert replicate` | `reso-replicate` | Notes |
|---|---|---|
| `--url` | `--url` | |
| `--strategy NextLink` | `--strategies next-link` | Several may be given; the default is all three |
| `--strategy TimestampDesc` | `--strategies timestamp-desc` | Newest first. A model without `ModificationTimestamp`, or with a key of more than one field, is read by next link instead |
| `--strategy TimestampAsc` | `--strategies next-link-modified-since` | The nearest match: oldest first, following `@odata.nextLink`, over records modified since the start of the year three years back |
| `--strategy TopAndSkip` | None | Paging with `$skip` is not offered |
| `--resource` | `--models` | A list |
| `--metadata` (a metadata report) | `--metadata` (CSDL) | The default is the service's `$metadata`. A metadata report is not accepted |
| `--expansions` | `--expand each`, `together` or `none` | Every navigation property the metadata declares, one at a time or all at once. A chosen list is not offered |
| `--filter` | `--filter` | |
| `--originating-system-name`, `--originating-system-id` | `--filter` | For example `--filter "OriginatingSystemName eq 'Example'"` |
| `--top`, `--max-page-size` | `--page-size` | Sent as `$top` or as `Prefer: odata.maxpagesize`, as the strategy needs |
| `--orderby` | None | Each strategy sets its own order |
| `--limit` (total records) | `--limit` (per walk) | Top-level records per walk. **The default is 100,000**; `reso-cert` had no default limit |
| `--output-dir` | `--out` | |
| `--save-results` | `--state` | Response pages are not saved. Each record is held in the state folder as served, and an expanded record as a record of its own. `events` lists what changed; the library reads the records (`getRecord`, `recordsIn`) |
| `--json-schema-validation` | `--validate`, or the `validate` command | |
| `--strict` (the default with validation) | `--strict` (off by default) | Stops at the end of the first page with a schema error |
| `--no-strict` | The default | |
| `--auth-token` | `RESO_TOKEN`, or the variable `--token-env` names | A token is never given on the command line |
| `--client-id`, `--client-secret`, `--token-url` | None | Get a token first and put it in the environment |

## Validating RCF Payloads

Before:

```bash
reso-cert rcf --input ./payloads --skip-variations --output-dir ./out
```

After:

```bash
reso-replicate validate --rcf ./payloads --out ./out
```

| `reso-cert rcf` | `reso-replicate` | Notes |
|---|---|---|
| `--input` | `--rcf` | A `.json` file, a `.zip` or a directory of either |
| `--dd-version` | `--dd-version` | Without it, the first payload's `@reso.context` decides. When no payload names a version, `reso-replicate` asks for `--dd-version` or `--metadata` rather than assuming one |
| | `--metadata` | New: validate against your own CSDL in place of the Data Dictionary reference |
| `--output-dir` | `--out` | |
| `--strict` | `--strict` | Stops before reading any record when a payload's `@reso.context` has an error, and otherwise at the end of the first page with a schema error |
| `--skip-schema-validation` | `replicate --rcf` | |
| `--schema-validate`, `--additional-properties` | Not needed | Both have no effect in `reso-cert` either |
| `--fuzziness`, `--skip-variations`, `--provider-uoi`, `--provider-usi`, `--recipient-uoi`, `--start-cloud-run` | None | Variations and certification runs stay in `reso-cert` |

## Report Files

| `reso-cert replicate` | `reso-replicate` |
|---|---|
| `data-availability-report.json` | `Availability.json`, keyed by model, field and lookup |
| `data-availability-responses.json` | `RequestSummary.json` |
| `data-availability-schema-validation-errors.json` | `schema-validation-errors.json` |
| `data-availability-schema-validation-warnings.json` | `schema-validation-warnings.json` |
| | `replication-summary.json`: the run's status and totals |

Each finding names one model, one field and one rule, and counts the distinct records that broke it, with a few sample values and keys. A payload's `@reso.context` finding is counted per payload, apart from the records.

## Exit Codes

Scripts that read the exit code need updating.

| | `reso-cert replicate` | `reso-cert rcf` | `reso-replicate validate` |
|---|---|---|---|
| Clean | 0 | 0 | 0 |
| A schema error | 2 (strict, the default), or 0 with `--no-strict` | 1 | 5, or 3 with `--strict` |
| No record read | 0 | 2 | 5 |
| The run failed | 2 | 2 | 1 |
| The command was not called correctly | 1 | 1 | 2 |

## What Changes in the Results

`reso-replicate` reports some values that `reso-cert` accepted:

- **Dates and date-times.** A value that is not a valid date or date-time, such as `2024-13-45` or `yesterday`, is an error on both paths. `reso-cert` declared these formats but never checked them.
- **Keys.** A record without its key is an error.
- **Integer ranges.** Integer types use their signed OData ranges: `Edm.Int16` is -32768 to 32767. `reso-cert` used 0 to 2^n - 1 with no minimum.
- **Decimals of scale 0.** They are bounded below as well as above.
- **More types.** `Edm.TimeOfDay`, `Edm.Guid`, `Edm.Byte` and `Edm.SByte` values are checked against their types, and a complex type's properties are validated.

Some checks are the same as before:

- RCF payloads may carry local fields and values outside an enumeration's members, and a length or precision past the declared one is a warning.
- Annotations, any property with `@` in its name, are never findings.
- The `@reso.context` messages for RCF payloads are unchanged.
- Neither checks the scale of a decimal whose scale is not 0.

Two things `reso-cert` does are not done by `reso-replicate`:

- **Enumeration exemptions.** Certification exempts some fields' enumerations from the advertised-values rule, by Data Dictionary version, in `schema-validation-settings.json`. `reso-replicate` does not apply those exemptions, so on the Web API path an exempted field's values can be errors. The library applies them when given (`ignoreEnumerations`).
- **`@reso.context` on Web API pages.** `reso-cert` checks the context a Web API page carries: before Data Dictionary 3.0, a context that is present and wrong is a warning, and an absent one is not reported. `reso-replicate` checks the context of RCF payloads only, so on the Web API path a wrong context is not reported.

Enumerations are found from the CSDL metadata alone: a declared `EnumType`, or an `Edm.String` field with a `RESO.OData.Metadata.LookupName` annotation. For RCF payloads without `--metadata`, the CSDL is written from the Data Dictionary reference for the payloads' version.
