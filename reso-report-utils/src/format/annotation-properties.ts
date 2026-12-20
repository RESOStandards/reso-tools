/**
 * Annotations become plain properties.
 *
 * A term the Model, Field or Lookup resource already has an element for maps to that element. Any other term becomes a
 * property named for the term's last segment, so `RESO.DDWikiUrl` becomes `DDWikiUrl`. When two terms on one element
 * would land on the same name, or the name is one the record already uses, the full term is kept as the name instead,
 * so nothing is overwritten and nothing is lost.
 */

export const ANNOTATION_TERMS = {
  lookupName: 'RESO.OData.Metadata.LookupName',
  standardName: 'RESO.OData.Metadata.StandardName',
  legacyODataValue: 'RESO.OData.Metadata.LegacyODataValue',
  description: 'Core.Description'
} as const;

/** Terms with an element of their own, per element kind. */
const MAPPED: Readonly<Record<'model' | 'field' | 'lookup', Readonly<Record<string, string>>>> = {
  model: {
    [ANNOTATION_TERMS.description]: 'Definition',
    [ANNOTATION_TERMS.standardName]: 'StandardName'
  },
  field: {
    [ANNOTATION_TERMS.description]: 'Definition',
    [ANNOTATION_TERMS.lookupName]: 'LookupName',
    [ANNOTATION_TERMS.standardName]: 'StandardName'
  },
  lookup: {
    [ANNOTATION_TERMS.description]: 'Definition',
    [ANNOTATION_TERMS.standardName]: 'StandardLookupValue',
    [ANNOTATION_TERMS.legacyODataValue]: 'LegacyODataValue'
  }
};

const lastSegment = (term: string): string => term.split('.').pop() ?? term;

/**
 * Turn a record's annotations into properties.
 *
 * @param kind which resource the record belongs to
 * @param annotations term → value, as the server declared them
 * @param taken property names the record already uses
 */
export const annotationsToProperties = (
  kind: 'model' | 'field' | 'lookup',
  annotations: Readonly<Record<string, string>> | undefined,
  taken: ReadonlySet<string>
): Readonly<Record<string, string>> => {
  const entries = Object.entries(annotations ?? {});
  const proposed = entries.map(([term, value]) => ({ term, value, name: MAPPED[kind][term] ?? lastSegment(term) }));
  const counts = proposed.reduce((acc, { name }) => acc.set(name, (acc.get(name) ?? 0) + 1), new Map<string, number>());
  return Object.fromEntries(proposed.map(({ term, value, name }) => [(counts.get(name) ?? 0) > 1 || taken.has(name) ? term : name, value]));
};
