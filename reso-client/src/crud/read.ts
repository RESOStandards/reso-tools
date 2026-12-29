/**
 * OData entity read (GET by key) helper.
 */

import type { ODataClient, ODataResponse } from '../types.js';
import { buildUri } from '../uri/builder.js';
import type { KeyValue } from '../uri/key.js';
import { resolveKeyType } from './key-type.js';

/** Options for reading one entity. */
export interface ReadOptions {
  /**
   * The key property's Edm type. Without it the type is read from the server's `$metadata`, and
   * the call is refused, without sending its request, if `$metadata` does not settle it.
   */
  readonly keyType?: string;
}

/**
 * Read a single entity by its key value.
 *
 * @param client - OData client instance
 * @param resource - Resource name (e.g. "Property")
 * @param key - Entity key value
 * @param options - The key's Edm type, when the caller knows it better than `$metadata`
 * @returns OData response (200 with entity or 404)
 */
export const readEntity = async (client: ODataClient, resource: string, key: KeyValue, options?: ReadOptions): Promise<ODataResponse> => {
  const keyType = await resolveKeyType(client, resource, options?.keyType);
  const url = buildUri(client.baseUrl, resource).key(key, keyType).build();
  return client.request('GET', url);
};
