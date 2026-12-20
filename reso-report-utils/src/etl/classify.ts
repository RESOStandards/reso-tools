/**
 * Classify a run's metadata against a reference: which models, fields and lookup values are standard, and which
 * fields are in the IDX payload.
 *
 * The rules, all exact matches:
 * - A model is standard when the reference has a model of the same name.
 * - A field is standard when the reference has the same field on the same model.
 * - A field is IDX when it is standard and the reference lists IDX among its payloads.
 * - A lookup value is standard when some standard field that uses its LookupName has a reference lookup containing it:
 *   its LookupValue or StandardLookupValue equals the reference value, or its LookupValue or LegacyODataValue equals
 *   the reference's LegacyODataValue. The server's LookupName itself does not matter, since a server may name its
 *   lookups as it likes.
 *
 * These rules serve the analytics. Certification keeps its own rules, which this does not change.
 */

import type { FieldRecord, LookupRecord, MetadataFiles } from '../format/types.js';
import type { Reference } from '../reference/from-legacy-reference.js';

export const IDX_PAYLOAD = 'IDX';

export interface Classification {
  readonly isStandardModel: (modelKey: string) => boolean;
  readonly isStandardField: (fieldKey: string) => boolean;
  readonly isIdxField: (fieldKey: string) => boolean;
  readonly isStandardLookup: (lookupKey: string) => boolean;
  /** Is a served value of this field standard? For values outside the server's own lookup too. */
  readonly isStandardValue: (fieldKey: string, value: string) => boolean;
  /** The number of IDX fields the reference has. */
  readonly idxFieldTotal: number;
}

const asStringArray = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The values a reference lookup accepts: its display values and its OData values. */
const acceptedValues = (lookups: ReadonlyArray<LookupRecord>): ReadonlyMap<string, ReadonlySet<string>> =>
  lookups.reduce((acc, l) => {
    const set = acc.get(l.LookupName) ?? new Set<string>();
    set.add(l.LookupValue);
    const standard = asString(l.StandardLookupValue);
    if (standard) set.add(standard);
    const legacy = asString(l.LegacyODataValue);
    if (legacy) set.add(legacy);
    return acc.set(l.LookupName, set);
  }, new Map<string, Set<string>>());

export const classify = (run: MetadataFiles, reference: Reference): Classification => {
  const referenceModels = new Set(reference.models.value.map(m => m.ModelKey));
  const referenceFields = new Map(reference.fields.value.map(f => [f.FieldKey, f]));
  const referenceAccepted = acceptedValues(reference.lookups.value);

  const isStandardField = (key: string): boolean => referenceFields.has(key);
  const isIdxField = (key: string): boolean => asStringArray(referenceFields.get(key)?.Payloads).includes(IDX_PAYLOAD);

  // For each of the run's LookupNames, the reference lookups of the standard fields that use it.
  const referenceLookupsByRunLookupName = run.fields.value
    .filter((f): f is FieldRecord & { readonly LookupName: string } => typeof f.LookupName === 'string')
    .reduce((acc, f) => {
      const referenceLookupName = asString(referenceFields.get(f.FieldKey)?.LookupName);
      if (!referenceLookupName) return acc;
      const set = acc.get(f.LookupName) ?? new Set<string>();
      set.add(referenceLookupName);
      return acc.set(f.LookupName, set);
    }, new Map<string, Set<string>>());

  const acceptedBy = (referenceLookupNames: Iterable<string>, candidates: ReadonlyArray<string | undefined>): boolean =>
    [...referenceLookupNames].some(name => {
      const accepted = referenceAccepted.get(name);
      return accepted !== undefined && candidates.some(c => c !== undefined && accepted.has(c));
    });

  const standardLookups = new Set(
    run.lookups.value
      .filter(l =>
        acceptedBy(referenceLookupsByRunLookupName.get(l.LookupName) ?? [], [
          l.LookupValue,
          asString(l.StandardLookupValue),
          asString(l.LegacyODataValue)
        ])
      )
      .map(l => l.LookupKey)
  );

  const isStandardValue = (key: string, value: string): boolean => {
    const referenceLookupName = asString(referenceFields.get(key)?.LookupName);
    return referenceLookupName !== undefined && acceptedBy([referenceLookupName], [value]);
  };

  return {
    isStandardModel: key => referenceModels.has(key),
    isStandardField,
    isIdxField: key => isStandardField(key) && isIdxField(key),
    isStandardLookup: key => standardLookups.has(key),
    isStandardValue,
    idxFieldTotal: reference.fields.value.filter(f => asStringArray(f.Payloads).includes(IDX_PAYLOAD)).length
  };
};
