/**
 * OData HTTP client — delegates to @reso-standards/reso-client.
 *
 * Preserves the same exported interface (odataRequest, buildResourceUrl)
 * so that certification test scenarios require no changes.
 */

import { type KeyValue, type ResilienceSession, buildUri, createClient } from '@reso-standards/reso-client';
import type { ODataResponse } from './types.js';

/** Options for making an OData HTTP request. */
export interface RequestOptions {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly authToken: string;
}

/**
 * Sends an HTTP request with OData-standard headers and returns a normalized response.
 *
 * Uses @reso-standards/reso-client's createClient under the hood. Creates a lightweight
 * client per call since the auth token may vary between requests.
 */
/**
 * The headers this module adds on a caller's behalf, as opposed to the ones a caller passes.
 *
 * Exported because a second reader needs them: payload capture sits ABOVE this function and would
 * otherwise record only `options.headers`, omitting `OData-Version` — the one request header a
 * Core run most needs to show, since version negotiation is what it is testing. Reconstructing it
 * there would be a second copy of this rule, one release away from disagreeing with this one.
 */
export const odataDefaultHeaders = (odataVersion?: string): Readonly<Record<string, string>> =>
  odataVersion ? { 'OData-Version': odataVersion } : {};

export const odataRequest = async (
  options: RequestOptions & { readonly odataVersion?: string; readonly session?: ResilienceSession }
): Promise<ODataResponse> => {
  const defaultHeaders: Record<string, string> = { ...odataDefaultHeaders(options.odataVersion) };

  // A shared session (created once per run) makes pacing + the circuit breaker persist across
  // the run's requests; omitted → a per-call default, i.e. today's behavior.
  const client = await createClient({
    baseUrl: '',
    auth: { mode: 'token', authToken: options.authToken },
    defaultHeaders,
    session: options.session
  });

  return client.request(options.method, options.url, {
    body: options.body,
    headers: options.headers
  });
};

/**
 * Builds an OData resource URL with optional key syntax.
 *
 * The key is written from `keyType`, the Edm type its property has in the server's metadata: a
 * numeric key without quotes, a string key in single quotes with any quote inside it doubled. The
 * value is percent-encoded. With no type the key is written in quotes.
 *
 * Without a key:        `https://api.reso.org/Property`
 * With a string key:    `https://api.reso.org/Property('12345')`
 * With a numeric key:   `https://api.reso.org/EntityEvent(12345)`
 */
export const buildResourceUrl = (serverUrl: string, resource: string, key?: KeyValue, keyType?: string): string => {
  const builder = buildUri(serverUrl.replace(/\/$/, ''), resource);
  return key !== undefined && key !== '' ? builder.key(key, keyType).build() : builder.build();
};
