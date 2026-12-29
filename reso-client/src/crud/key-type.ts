/**
 * The type of a resource's key, read from the server's `$metadata`.
 *
 * This is where the SDK decides how an entity function writes a key, so no caller has to: a
 * numeric key is written bare and a string key in quotes because `$metadata` says which it is, not
 * because of what the value looks like. When the type cannot be decided, the function refuses
 * before anything is sent, rather than guessing a form the server may read as another record.
 */

import { type CsdlSchema, parseCsdlXml, resourceKey } from '@reso-standards/reso-metadata-utils';
import { isResilienceError } from '../http/resilience/errors.js';
import type { ODataClient } from '../types.js';

/**
 * Why a key's type could not be decided: `$metadata` could not be read, has no key for the
 * resource, gives it a compound key, or gives the key a type no literal can be written for.
 */
export type KeyTypeProblem = 'metadata' | 'resource' | 'compound' | 'type';

/** What the entity functions throw, before sending anything, when they cannot decide how to write a key. */
export interface KeyTypeError extends Error {
  readonly keyTypeProblem: KeyTypeProblem;
  readonly resource: string;
}

/** True when `err` is an entity function refusing to write a key whose type it could not decide. */
export const isKeyTypeError = (err: unknown): err is KeyTypeError =>
  err instanceof Error && typeof (err as { keyTypeProblem?: unknown }).keyTypeProblem === 'string';

const keyTypeError = (keyTypeProblem: KeyTypeProblem, resource: string, message: string, cause?: unknown): KeyTypeError =>
  Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { name: 'KeyTypeError', keyTypeProblem, resource });

const HTTP_OK = 200;
const PASS_THE_TYPE = "Pass the key property's Edm type as keyType to write the key with it.";

/**
 * Fetch and parse the server's `$metadata` through the client, so the request carries the
 * client's credential and goes through its resilience.
 */
export const fetchSchema = async (client: ODataClient): Promise<CsdlSchema> => {
  const response = await client.request('GET', `${client.baseUrl.replace(/\/$/, '')}/$metadata`, {
    headers: { Accept: 'application/xml' }
  });
  if (response.status !== HTTP_OK) throw new Error(`$metadata returned HTTP ${response.status}`);
  return parseCsdlXml(response.rawBody);
};

const schemaFor = async (client: ODataClient, resource: string): Promise<CsdlSchema> => {
  try {
    return await (client.metadata?.() ?? fetchSchema(client));
  } catch (err) {
    // A timeout, an open breaker or a spent deadline stays what it is, so a caller can still tell it apart.
    if (isResilienceError(err)) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw keyTypeError(
      'metadata',
      resource,
      `The key of ${resource} cannot be written: $metadata could not be read (${reason}). ${PASS_THE_TYPE}`,
      err
    );
  }
};

/**
 * The Edm type to write a resource's key with: `keyType` when the caller gives one, and otherwise
 * the type the server's `$metadata` declares for the resource's single key property.
 *
 * Throws a {@link KeyTypeError}, and sends nothing but the `$metadata` request, when `$metadata`
 * cannot be read, has no key for the resource, gives it a compound key, or gives the key a type
 * that is not an Edm primitive type or a declared enumeration.
 */
export const resolveKeyType = async (client: ODataClient, resource: string, keyType?: string): Promise<string> => {
  if (keyType !== undefined) return keyType;
  const key = resourceKey(await schemaFor(client, resource), resource);
  if (key === undefined) {
    throw keyTypeError(
      'resource',
      resource,
      `The key of ${resource} cannot be written: $metadata declares no key for it. ${PASS_THE_TYPE}`
    );
  }
  const [property, ...more] = key.properties;
  if (more.length > 0) {
    const names = key.properties.map(p => p.name).join(', ');
    throw keyTypeError('compound', resource, `${resource} has a compound key (${names}); write it with buildUri(...).compoundKey(...).`);
  }
  if (property.type === undefined) {
    throw keyTypeError(
      'type',
      resource,
      `The key of ${resource} cannot be written: $metadata gives ${property.name} a type that is not an Edm primitive type or a declared enumeration. ${PASS_THE_TYPE}`
    );
  }
  return property.type;
};
