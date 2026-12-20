# @reso-standards/reso-report-utils

The certification report format, the converter from earlier run files, and the report and market rollups.

Status: first pass for Data Dictionary 2.2. The format is a proposal under review; names marked "proposed" below may
change.

## The run files

A run is one directory. Each file answers one question and refers to the others by key, never by copy.

| File | Holds | Access |
|---|---|---|
| `Run.json` | What the run is: endorsement, version, provider, recipient, outcome; every file with its size, hash and access; for a converted run, what the converter checked | Public |
| `Models.json`, `Fields.json`, `Lookups.json` | The server's metadata as RESO Common Format records of the Model, Field and Lookup resources | Public |
| `Availability.json` | Counts only: the records sampled per model and origin, the records with a value per field, the records per served value | Public |
| `PostalCodes.json` | The postal codes seen in sampled records | Parties |
| `RequestSummary.json` | Request timings per model | Parties |
| `metadata.xml` | `$metadata` as served | Parties |
| `report.json` | The outcome | Public |
| `report-detailed.json`, validation and schema findings | The steps and findings | Parties |

"Parties" means the provider that owns the run, the recipient and RESO. Every file of a run that did not pass is
Parties only.

### Metadata

- Records use Data Dictionary element names. A server's annotations become plain properties: a term the Model, Field or
  Lookup resource has an element for maps to that element (`Core.Description` → `Definition`,
  `RESO.OData.Metadata.StandardName` → `StandardLookupValue` on a lookup value), and any other term becomes a property
  named for its last segment, or for the whole term when that name is taken.
- Nothing is copied from a reference. The files say what the server served.
- Keys are coordinates: `ModelKey` `Property`, `FieldKey` `Property.ListPrice`, `LookupKey` `StandardStatus:Active`.
- `Field.Type` is the declared type with its namespace, without a `Collection()` wrapper (`CollectionYN` says that).
- A field is an enumeration when it has a `LookupName`. Lookups are listed once, however many fields share them, and
  join fields by `LookupName`. An EnumType names its lookup by its qualified type name.
- `PrimaryKeyYN` is true on every field of a model's key, so a compound key has several (RCP-42).
- Complex types are models with `ModelType` `Shape`.

### Availability

- `Populations`: distinct records sampled per model and origin. This is the denominator for every count with the same
  origin. `ServerCount` is the total the server reported for the resource, beside it, never instead of it.
- `Fields`: one row per declared field of every sampled model and origin. A zero is a real zero; a missing row means
  the field was not sampled. A field the server sent but did not declare has a row with `DeclaredYN` false.
- `Values`: on an enumeration's row, records per served value, including values outside the declared lookup.
- Origin: `ParentFieldKey` names the navigation field records were expanded through. Runs before DD 2.2 counted
  expanded records by parent model only, so their rows carry `ParentModelKey` and leave `ParentFieldKey` out unless the
  parent has exactly one navigation to that model.
- `CountRule` says what counted as a value: `truthy` for runs before DD 2.2 (so `false`, `0` and `""` counted as
  absent), `non-null` from DD 2.2.

## Converting earlier runs

```bash
npm run build
node bin/convert-runs.mjs <copy-of-results-bucket> <out-dir>
```

A run directory is `{env}/{endorsement}-{version}/{providerUoi}-{providerUsi}/{recipientUoi}/{runId}`. Models and Fields
come from `metadata.xml`, which keeps each field's declared type; Lookup Resource values come from the final
`metadata-report.json`. When the XML does not parse, everything comes from the report and the run's notes say so.

Every converted run records the checks it passed in `Run.json`:

- every EnumType value in the XML is in the report;
- repeated lookup rows agree (repeats are merged property by property, so a property one copy lacks is kept);
- every field count is within its population;
- every counted field has a population;
- every legacy row was carried over.

Per-request telemetry (`data-availability-responses.json`) is not read yet: it needs a credential scan first.

## Rollups

Computed once, at ingest, never when a page is read.

- `rollupReport`: a run's summary (standard and local counts of models, fields and lookup values, IDX fields against
  the reference total, fields with data), plus one field row per sampled field and origin and one value row per served
  value, each classified against the reference and stamped with the reference and ETL versions.
- `rollupMarket`: across the current reports of one endorsement version, exact percentile distributions of the summary
  counts, per-field availability and per-value share. A figure from fewer than `MINIMUM_COHORT` reports (proposed: 5)
  is withheld.

Classification serves the analytics only; certification keeps its own rules. A lookup value is standard when a
standard field that uses its `LookupName` has a reference lookup that accepts it, so a server's own lookup names do not
matter.

## The reference

`referenceFromLegacy` reads a `dd-{version}.json` reference into the same three files, with the reference's own
attributes (definitions, payloads, statuses, synonyms, documentation links) as properties. It stands in until the Data
Dictionary sheet is emitted in this format directly.
