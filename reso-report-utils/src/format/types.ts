/**
 * The certification report format.
 *
 * A run's metadata is three RESO Common Format files named for the Data Dictionary resources that describe metadata:
 * `Models.json`, `Fields.json` and `Lookups.json`. Records use Data Dictionary element names. A server's annotations
 * become plain properties. Nothing is copied in from a reference: the files say what the server served.
 *
 * Availability is its own file, `Availability.json`, and holds counts only. It refers to the metadata by FieldKey and
 * repeats nothing from it.
 */

/** The RESO Common Format envelope. */
export interface RcfDocument<T> {
  readonly '@reso.context': string;
  readonly value: ReadonlyArray<T>;
}

/** Model types, from the Model resource's ModelTypes lookup. */
export const MODEL_TYPES = { resource: 'Resource', shape: 'Shape' } as const;
export type ModelType = (typeof MODEL_TYPES)[keyof typeof MODEL_TYPES];

/** A Model record: one per resource (entity type) or shape (complex type) the server declares. */
export interface ModelRecord {
  /** The model's coordinate: its resource name, or the shape's type name. */
  readonly ModelKey: string;
  readonly ModelName: string;
  readonly ModelType: ModelType;
  /** The fully qualified type the server declared, for example `org.reso.metadata.Property`. */
  readonly TypeName: string;
  readonly HasStreamYN?: boolean;
  /** Further properties from the server's annotations, named for the term (see `annotation-properties.ts`). */
  readonly [annotationProperty: string]: unknown;
}

/** A Field record: one per property or navigation property of a model. */
export interface FieldRecord {
  /** `ModelKey.FieldName`, for example `Property.ListPrice`. */
  readonly FieldKey: string;
  readonly ModelKey: string;
  readonly ResourceName: string;
  readonly FieldName: string;
  /** The declared type with its namespace (RCP-42), without any `Collection()` wrapper. */
  readonly Type: string;
  /**
   * The field holds several values: a `Collection()` type, or an EnumType that declares `IsFlags="true"`. The served form
   * stays in metadata.xml.
   */
  readonly CollectionYN: boolean;
  readonly ExpandableYN: boolean;
  /** True on each field of the model's key; a compound key has several (RCP-42). */
  readonly PrimaryKeyYN: boolean;
  readonly NullableYN?: boolean;
  readonly Length?: number;
  readonly Precision?: number;
  readonly Scale?: number;
  /** Present only on enumerations. A field is an enumeration when it has a LookupName. */
  readonly LookupName?: string;
  /** Further properties from the server's annotations, named for the term. */
  readonly [annotationProperty: string]: unknown;
}

/** A Lookup record: one per value of a lookup, however many fields share it. */
export interface LookupRecord {
  /** `LookupName:LookupValue`, for example `StandardStatus:Active`. */
  readonly LookupKey: string;
  readonly LookupName: string;
  /** The value as it appears in a payload. */
  readonly LookupValue: string;
  readonly StandardLookupValue?: string;
  readonly LegacyODataValue?: string;
  /** Further properties from the server's annotations or Lookup Resource rows. */
  readonly [annotationProperty: string]: unknown;
}

/** The three metadata files of one run. */
export interface MetadataFiles {
  readonly models: RcfDocument<ModelRecord>;
  readonly fields: RcfDocument<FieldRecord>;
  readonly lookups: RcfDocument<LookupRecord>;
}

/**
 * Where a sampled record came from: a top-level request, or an expansion of a parent.
 *
 * `ParentFieldKey` names the navigation field the records were expanded through. Runs before DD 2.2 counted expanded
 * records by parent model only, so two navigations from one parent to one model (ListAgent and BuyerAgent to Member)
 * were merged; their converted rows carry `ParentModelKey` and leave `ParentFieldKey` out unless the parent has exactly
 * one navigation to that model.
 */
export interface SampleOrigin {
  readonly ParentModelKey?: string;
  readonly ParentFieldKey?: string;
}

/** How many sampled records a model has, for one origin. */
export interface PopulationRecord extends SampleOrigin {
  readonly ModelKey: string;
  /** Distinct records sampled: the denominator for every field count with the same origin. */
  readonly Records: number;
  /** The total the server reported for the resource, when it reported one. Top-level only. */
  readonly ServerCount?: number;
  readonly DateField?: string;
  readonly DateLow?: string;
  readonly DateHigh?: string;
}

/** How many sampled records had a value in a field, and, for enumerations, each served value. */
export interface FieldCountRecord extends SampleOrigin {
  readonly FieldKey: string;
  readonly Records: number;
  /** Records per served value, including values outside the declared lookup. Enumerations only. */
  readonly Values?: Readonly<Record<string, number>>;
  /** False when the server sent the field in its records but did not declare it in its metadata. */
  readonly DeclaredYN?: boolean;
}

/** What counted as "having a value" when the run was sampled. */
export const COUNT_RULES = {
  /** Earlier runs: a value counted when it was truthy, so `false`, `0` and `""` counted as absent. */
  truthy: 'truthy',
  /** A value counts when it is present and not null. */
  nonNull: 'non-null'
} as const;
export type CountRule = (typeof COUNT_RULES)[keyof typeof COUNT_RULES];

/** `Availability.json`: counts only. */
export interface AvailabilityFile {
  readonly CountRule: CountRule;
  readonly Populations: ReadonlyArray<PopulationRecord>;
  /**
   * One row per declared field of every sampled model and origin. A zero is a real zero; a missing row means the
   * field was not sampled.
   */
  readonly Fields: ReadonlyArray<FieldCountRecord>;
}

/** `PostalCodes.json`: private. The postal codes seen in sampled records, per model and origin. */
export interface PostalCodeRecord extends SampleOrigin {
  readonly ModelKey: string;
  readonly PostalCodes: ReadonlyArray<string>;
}

/** Request timing per model and origin, from the run's own summary. Private unless the provider opts in. */
export interface RequestSummaryRecord extends SampleOrigin {
  readonly ModelKey: string;
  readonly Requests: number;
  readonly PageSize?: number;
  readonly RecordsFetched: number;
  readonly MeanResponseMs?: number;
  readonly MedianResponseMs?: number;
  readonly StdDevResponseMs?: number;
  readonly MeanResponseBytes?: number;
  readonly MedianResponseBytes?: number;
}

/** Who may read a run file. */
export const FILE_ACCESS = {
  /** Anyone. */
  public: 'Public',
  /** The provider that owns the run, the recipient and RESO. */
  parties: 'Parties'
} as const;
export type FileAccess = (typeof FILE_ACCESS)[keyof typeof FILE_ACCESS];

/** One file of a run. */
export interface RunFile {
  readonly Name: string;
  readonly Bytes: number;
  readonly Sha256: string;
  readonly Access: FileAccess;
}

/** The endorsements a run can be for, as the Endorsement resource names them. */
export const ENDORSEMENTS = {
  dataDictionary: 'Data Dictionary',
  webApiCore: 'Web API Core'
} as const;
export type EndorsementName = (typeof ENDORSEMENTS)[keyof typeof ENDORSEMENTS];

/** `Run.json`: what a run is, who it is for and which files it has. */
export interface RunManifest {
  /** `{Environment}/{EndorsementPath}/{ProviderUoi}-{ProviderUsi}/{RecipientUoi}/{RunId}`. */
  readonly RunKey: string;
  readonly Environment: string;
  readonly Endorsement: EndorsementName;
  readonly Version: string;
  readonly ProviderUoi: string;
  readonly ProviderUsi: string;
  readonly RecipientUoi: string;
  readonly RunId: string;
  readonly GeneratedOn?: string;
  readonly Outcome?: string;
  readonly SoftwareVersion?: string;
  readonly DurationMs?: number;
  readonly Files: ReadonlyArray<RunFile>;
  /** Present on converted runs: what the converter read, what it checked and what it could not carry over. */
  readonly Conversion?: ConversionRecord;
}

/** A check the converter ran, with what it observed. */
export interface ConversionCheck {
  readonly Name: string;
  readonly Passed: boolean;
  readonly Detail: string;
}

export interface ConversionRecord {
  readonly ConverterVersion: string;
  readonly SourceFiles: ReadonlyArray<string>;
  readonly Checks: ReadonlyArray<ConversionCheck>;
  readonly Notes: ReadonlyArray<string>;
}
