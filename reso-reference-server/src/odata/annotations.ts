import { keyedPath } from '../metadata/keys.js';

/** Generates a weak ETag from the current timestamp, base64-encoded. */
export const generateEtag = (): string => `W/"${Buffer.from(new Date().toISOString()).toString('base64')}"`;

/**
 * Builds OData annotation properties to spread into a JSON response body. The key in `@odata.id` and
 * `@odata.editLink` is a literal of the key property's Edm type: a numeric key is bare, a string key is quoted.
 */
export const buildAnnotations = (baseUrl: string, resource: string, key: string, keyType = 'Edm.String'): Record<string, string> => ({
  '@odata.context': `${baseUrl}/$metadata#${resource}/$entity`,
  '@odata.id': `${baseUrl}/${keyedPath(resource, key, keyType)}`,
  '@odata.editLink': `${baseUrl}/${keyedPath(resource, key, keyType)}`,
  '@odata.etag': generateEtag()
});
