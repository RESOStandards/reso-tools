/**
 * The one way the server sends a request to a subscriber's endpoint: a delivery or an endpoint verification request.
 *
 * Every request goes through the address check of `address-check.ts`, and the connection is made to the address that
 * passed the check, not to whatever the name resolves to a moment later (RCP-49, Section 2.11: "the producer MUST
 * make the same check on the address it connects to"). Redirects are never followed: a `3xx` is returned to the
 * caller as the response it is.
 *
 * `node:http` and `node:https` are used rather than `fetch`, because `fetch` gives no way to choose the address a
 * connection is made to.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { type AddressPolicy, checkCallbackUrl } from './address-check.js';

export interface OutboundRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** How long the endpoint is given to answer. */
  readonly timeoutMs: number;
}

export interface OutboundResponse {
  readonly status: number;
  /** Response headers, with lower-case names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Sends a POST to a subscriber. Rejects when the address is refused, the connection fails or the time runs out. */
export type Poster = (request: OutboundRequest) => Promise<OutboundResponse>;

/** The request was not sent because the address did not pass the check. */
export const addressRefused = (reason: string): Error => Object.assign(new Error(reason), { name: 'AddressRefusedError' });

export const createPoster =
  (policy: AddressPolicy): Poster =>
  async request => {
    const decision = await checkCallbackUrl(request.url, policy);
    if (!decision.ok) throw addressRefused(decision.reason);
    const { url } = decision;
    const address = decision.addresses[0];
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<OutboundResponse>((resolvePromise, reject) => {
      const outgoing = send(
        url,
        {
          method: 'POST',
          headers: { ...request.headers, 'Content-Length': String(Buffer.byteLength(request.body)) },
          signal: AbortSignal.timeout(request.timeoutMs),
          // Connect to the address that was checked. The Host header and the TLS server name stay the URL's host.
          lookup: (_hostname, options, callback) => {
            const family = isIP(address);
            if (typeof options === 'object' && options.all) callback(null, [{ address, family }]);
            else callback(null, address, family);
          }
        },
        response => {
          // The body of the answer is not used; read it to the end so the connection is released.
          response.resume();
          response.once('end', () =>
            resolvePromise({
              status: response.statusCode ?? 0,
              headers: Object.fromEntries(
                Object.entries(response.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])
              )
            })
          );
          response.once('error', reject);
        }
      );
      outgoing.once('error', reject);
      outgoing.end(request.body);
    });
  };
