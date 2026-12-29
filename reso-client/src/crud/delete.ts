/**
 * OData entity delete (DELETE) helper.
 */

import type { ODataClient, ODataResponse } from '../types.js';
import { buildUri } from '../uri/builder.js';
import type { KeyValue } from '../uri/key.js';
import { resolveKeyType } from './key-type.js';

/** Options for delete operations. */
export interface DeleteOptions {
  /** If-Match header for optimistic concurrency (ETag value). Use "*" to match any. */
  readonly ifMatch?: string;
  /**
   * The key property's Edm type. Without it the type is read from the server's `$metadata`, and
   * the call is refused, without sending its request, if `$metadata` does not settle it.
   */
  readonly keyType?: string;
}

/**
 * Delete an entity by its key value.
 *
 * @param client - OData client instance
 * @param resource - Resource name (e.g. "Property")
 * @param key - Entity key value
 * @param options - Optional ETag settings
 * @returns OData response (204 on success, 404 if not found)
 */
export const deleteEntity = async (
  client: ODataClient,
  resource: string,
  key: KeyValue,
  options?: DeleteOptions
): Promise<ODataResponse> => {
  const keyType = await resolveKeyType(client, resource, options?.keyType);
  const url = buildUri(client.baseUrl, resource).key(key, keyType).build();
  const headers: Record<string, string> = {};

  if (options?.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }

  return client.request('DELETE', url, headers && Object.keys(headers).length > 0 ? { headers } : undefined);
};
