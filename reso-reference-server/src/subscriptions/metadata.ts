/**
 * The metadata RCP-49 adds to what the server's metadata file defines: the `EventTypes` field of the EntityEvent
 * Resource with its `EntityEventTypes` lookup, and the EntityEventSubscription Resource.
 *
 * `EventTypes` is a Data Dictionary element that the Data Dictionary 2.0 and 2.1 reference metadata does not carry,
 * and EntityEventSubscription is proposed by RCP-49, so neither is in `server-metadata.json`. They are added here,
 * in memory, when subscriptions are turned on, and the rest of the server (schema, `$metadata`, routes, the Lookup
 * Resource) treats them as it treats any other field. A metadata file that already defines them is left as it is.
 */

import type { ResoAnnotation, ResoField, ResoLookup, ResoMetadata } from '../metadata/types.js';

export const ENTITY_EVENT = 'EntityEvent';
export const SUBSCRIPTION_RESOURCE = 'EntityEventSubscription';
export const SUBSCRIPTION_KEY = 'EntityEventSubscriptionKey';
export const EVENT_TYPES_FIELD = 'EventTypes';
export const EVENT_TYPES_LOOKUP = 'org.reso.metadata.enums.EntityEventTypes';
/** The navigation property a subscription's events are read through (RCP-49, Section 2.7). */
export const SUBSCRIPTION_EVENTS_NAVIGATION = 'EntityEvents';

/** The standard values of `EntityEventTypes`, as [OData name, display name]. */
export const EVENT_TYPE_VALUES: ReadonlyArray<readonly [string, string]> = [
  ['Canceled', 'Canceled'],
  ['DeleteCompliance', 'Delete Compliance'],
  ['DeleteFraud', 'Delete Fraud']
];

const annotations = (standardName: string, description: string): ReadonlyArray<ResoAnnotation> => [
  { term: 'RESO.OData.Metadata.StandardName', value: standardName },
  { term: 'Core.Description', value: description }
];

const eventTypesField: ResoField = {
  resourceName: ENTITY_EVENT,
  fieldName: EVENT_TYPES_FIELD,
  type: EVENT_TYPES_LOOKUP,
  nullable: false,
  isEnumeration: true,
  isCollection: true,
  annotations: annotations(
    'Event Types',
    'A list of the kinds of event that occurred to the record identified by ResourceName and ResourceRecordKey.'
  )
};

const eventTypeLookups: ReadonlyArray<ResoLookup> = EVENT_TYPE_VALUES.map(([lookupValue, standardName]) => ({
  lookupName: EVENT_TYPES_LOOKUP,
  lookupValue,
  type: 'Edm.Int32',
  annotations: [{ term: 'RESO.OData.Metadata.StandardName', value: standardName }]
}));

const field = (
  fieldName: string,
  type: string,
  nullable: boolean,
  standardName: string,
  description: string,
  maxLength?: number
): ResoField => ({
  resourceName: SUBSCRIPTION_RESOURCE,
  fieldName,
  type,
  nullable,
  isEnumeration: false,
  ...(maxLength !== undefined && { maxLength }),
  annotations: annotations(standardName, description)
});

/** The fields of the EntityEventSubscription Resource a client sees (RCP-49, Section 2.4). */
export const SUBSCRIPTION_PUBLIC_FIELDS: ReadonlyArray<ResoField> = [
  {
    ...field(
      SUBSCRIPTION_KEY,
      'Edm.String',
      false,
      'Entity Event Subscription Key',
      "The unique identifier of the subscription in the producer's system.",
      255
    ),
    isPrimaryKey: true
  },
  field(
    'EntityEventFilter',
    'Edm.String',
    true,
    'Entity Event Filter',
    'The filter that selects the events of the subscription, in the OData $filter format over the EntityEvent Resource.',
    8000
  ),
  field(
    'EntityEventSequence',
    'Edm.Int64',
    false,
    'Entity Event Sequence',
    'The EntityEventSequence of the last event the consumer received through the subscription.'
  ),
  field(
    'CallbackUrl',
    'Edm.String',
    true,
    'Callback URL',
    'The Uniform Resource Locator (URL) that the producer sends the events of the subscription to.',
    8000
  ),
  field(
    'EntityEventSource',
    'Edm.String',
    true,
    'Entity Event Source',
    "The consumer's label for the subscription, which the producer sends with each delivery.",
    255
  ),
  field('ActiveYN', 'Edm.Boolean', false, 'Active Yes/No', 'Indicates whether or not the subscription is started.'),
  field(
    'SigningSecret',
    'Edm.String',
    true,
    'Signing Secret',
    'The secret that signs the deliveries of the subscription, present only in the response that creates or replaces it.'
  ),
  {
    ...field(
      'ModificationTimestamp',
      'Edm.DateTimeOffset',
      false,
      'Modification Timestamp',
      'The date/time the subscription was last modified.'
    ),
    precision: 27
  },
  {
    resourceName: SUBSCRIPTION_RESOURCE,
    fieldName: SUBSCRIPTION_EVENTS_NAVIGATION,
    type: `org.reso.metadata.${ENTITY_EVENT}`,
    typeName: ENTITY_EVENT,
    isExpansion: true,
    isCollection: true,
    annotations: annotations('Entity Events', 'The events of the subscription that follow its EntityEventSequence.')
  }
];

/**
 * What the server keeps for a subscription and never serves: who owns it, its secrets, which URL passed
 * verification, the message that is on its way, its version and a time the endpoint asked the server to wait until. `SigningSecret` is not stored under that name: it is null in every
 * read, and present only in the response that creates or replaces the secret.
 */
export const SUBSCRIPTION_INTERNAL_FIELDS: ReadonlyArray<ResoField> = [
  field('SubscriptionOwner', 'Edm.String', false, 'Subscription Owner', 'Internal: the client the subscription belongs to.'),
  field('SubscriptionSecret', 'Edm.String', true, 'Subscription Secret', 'Internal: the current signing secret.'),
  field(
    'SubscriptionPreviousSecret',
    'Edm.String',
    true,
    'Subscription Previous Secret',
    'Internal: the secret that was replaced, during the overlap period.'
  ),
  field(
    'SubscriptionPreviousSecretExpires',
    'Edm.String',
    true,
    'Subscription Previous Secret Expires',
    'Internal: when the overlap period ends.'
  ),
  field(
    'SubscriptionVerifiedUrl',
    'Edm.String',
    true,
    'Subscription Verified URL',
    'Internal: the CallbackUrl that last passed endpoint verification.'
  ),
  field(
    'SubscriptionPendingMessage',
    'Edm.String',
    true,
    'Subscription Pending Message',
    'Internal: the identifier of the message that is being delivered.'
  ),
  field(
    'SubscriptionVersion',
    'Edm.Int64',
    false,
    'Subscription Version',
    'Internal: a number that goes up with every change, from which the ETag is made.'
  ),
  field(
    'SubscriptionRetryNotBefore',
    'Edm.String',
    true,
    'Subscription Retry Not Before',
    'Internal: the time a Retry-After from the endpoint asks the server to wait until.'
  )
];

/** The fields stored for a subscription: the public ones except `SigningSecret` and the navigation, plus the internal ones. */
export const SUBSCRIPTION_STORED_FIELDS: ReadonlyArray<ResoField> = [
  ...SUBSCRIPTION_PUBLIC_FIELDS.filter(f => f.fieldName !== 'SigningSecret' && !f.isExpansion),
  ...SUBSCRIPTION_INTERNAL_FIELDS
];

const has = (metadata: ResoMetadata, resource: string, fieldName?: string): boolean =>
  metadata.fields.some(f => f.resourceName === resource && (fieldName === undefined || f.fieldName === fieldName));

/** The display names of the standard `EntityEventTypes` values, which a classifier names. */
export const STANDARD_EVENT_TYPES: ReadonlyArray<string> = EVENT_TYPE_VALUES.map(([, displayName]) => displayName);

/**
 * The metadata with `EventTypes` and its lookup added to the EntityEvent Resource, unless the file defines it, and
 * with a deployment's local values added to the lookup. A local value carries no StandardName, so the Lookup Resource
 * serves it as a local value: its display name, with no StandardLookupValue.
 */
export const withEventTypes = (metadata: ResoMetadata, localValues: ReadonlyArray<string> = []): ResoMetadata => {
  if (!has(metadata, ENTITY_EVENT)) return metadata;
  const base: ResoMetadata = has(metadata, ENTITY_EVENT, EVENT_TYPES_FIELD)
    ? metadata
    : {
        ...metadata,
        fields: [...metadata.fields, eventTypesField],
        lookups: metadata.lookups.some(l => l.lookupName === EVENT_TYPES_LOOKUP)
          ? metadata.lookups
          : [...metadata.lookups, ...eventTypeLookups]
      };
  const missing = [...new Set(localValues)].filter(
    value =>
      !base.lookups.some(
        l => l.lookupName === EVENT_TYPES_LOOKUP && (l.lookupValue === value || l.annotations?.some(a => a.value === value))
      )
  );
  return missing.length === 0 ? base : { ...base, lookups: [...base.lookups, ...missing.map(localEventTypeLookup)] };
};

/**
 * A local value of `EntityEventTypes`, shaped as the Lookup Resource shapes any local value: the display name as the
 * lookupValue, its OData name as the LegacyODataValue, and no StandardName.
 */
const localEventTypeLookup = (value: string): ResoLookup => {
  const odataName = value.replace(/[^A-Za-z0-9_]/g, '');
  return {
    lookupName: EVENT_TYPES_LOOKUP,
    lookupValue: value,
    type: 'Edm.Int32',
    annotations: /^[A-Za-z_]/.test(odataName) ? [{ term: 'RESO.OData.Metadata.LegacyODataValue', value: odataName }] : []
  };
};

/** The metadata with the EntityEventSubscription Resource added: the served fields, or the stored ones. */
export const withSubscriptionResource = (metadata: ResoMetadata, view: 'served' | 'stored'): ResoMetadata =>
  has(metadata, SUBSCRIPTION_RESOURCE)
    ? metadata
    : { ...metadata, fields: [...metadata.fields, ...(view === 'served' ? SUBSCRIPTION_PUBLIC_FIELDS : SUBSCRIPTION_STORED_FIELDS)] };
