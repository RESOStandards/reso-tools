/**
 * OData entity read (GET by key) helper.
 */

import type { ODataClient, ODataResponse } from '../types.js';
import { buildUri } from '../uri/builder.js';
import type { KeyValue } from '../uri/key.js';

/** Options for reading one entity. */
export interface ReadOptions {
  /** The key property's Edm type in the server's `$metadata`. Decides how the key is written in the URL. */
  readonly keyType?: string;
}

/**
 * Read a single entity by its key value.
 *
 * @param client - OData client instance
 * @param resource - Resource name (e.g. "Property")
 * @param key - Entity key value
 * @param options - The key's Edm type, so a numeric key is written without quotes
 * @returns OData response (200 with entity or 404)
 */
export const readEntity = async (client: ODataClient, resource: string, key: KeyValue, options?: ReadOptions): Promise<ODataResponse> => {
  const url = buildUri(client.baseUrl, resource).key(key, options?.keyType).build();
  return client.request('GET', url);
};
