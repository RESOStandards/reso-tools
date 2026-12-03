/**
 * The rules of the EntityEventSubscription Resource (RCP-49, Sections 2.4 to 2.7 and 2.9 to 2.11), independent of
 * HTTP: create, read, update and delete, start and stop, replacing the signing secret, verifying the endpoint and
 * reading a subscription's events.
 *
 * Every operation returns a result and none throws for a client's mistake: a refusal carries the status code and the
 * field at fault, which the router turns into the error response of RCP-10. A request that is refused changes
 * nothing, because the changes are worked out first and written once at the end.
 */

import { randomUUID } from 'node:crypto';
import type { EntityRecord } from '../db/data-access.js';
import { type AddressPolicy, checkCallbackUrl } from './address-check.js';
import type { EventReader } from './events.js';
import type { Poster } from './http-poster.js';
import { SUBSCRIPTION_KEY } from './metadata.js';
import {
  HEADER_CHALLENGE,
  HEADER_CHALLENGE_RESPONSE,
  HEADER_ID,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  challengeResponseMatches,
  generateChallenge,
  generateSecret,
  signatureHeader
} from './signing.js';
import type { Subscription, SubscriptionChanges, SubscriptionStore } from './store.js';

/** Who is asking. A subscription is visible only to its owner, or to a client that administers subscriptions. */
export interface Caller {
  readonly id: string;
  readonly admin: boolean;
}

export interface Refusal {
  readonly ok: false;
  readonly status: 400 | 404 | 409;
  /** The field at fault, for the `target` of the error detail. */
  readonly target: string;
  readonly message: string;
}

export interface Accepted<T> {
  readonly ok: true;
  readonly value: T;
}

export type Outcome<T> = Accepted<T> | Refusal;

/** A subscription, and the signing secret when this request created or replaced it. */
export interface Changed {
  readonly subscription: Subscription;
  readonly issuedSecret?: string;
}

export interface SubscriptionServiceOptions {
  readonly store: SubscriptionStore;
  readonly events: EventReader;
  readonly addressPolicy: AddressPolicy;
  readonly post: Poster;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  /** Credentials established with this server outside the resource, by identifier. The value is the bearer token. */
  readonly callbackCredentials: Readonly<Record<string, string>>;
  /** How long deliveries are signed with both secrets after one is replaced. */
  readonly secretOverlapSeconds: number;
  /** How long an endpoint is given to answer the verification request. */
  readonly requestTimeoutMs: number;
  /** The `@reso.context` of a delivery, also used for the empty batch of a verification request. */
  readonly resoContext: string;
}

export interface SubscriptionService {
  readonly create: (caller: Caller, body: unknown) => Promise<Outcome<Changed>>;
  readonly read: (caller: Caller, key: string) => Promise<Outcome<Subscription>>;
  readonly list: (caller: Caller) => Promise<ReadonlyArray<Subscription>>;
  readonly update: (caller: Caller, key: string, body: unknown) => Promise<Outcome<Changed>>;
  readonly remove: (caller: Caller, key: string) => Promise<Outcome<true>>;
  /** The events of a subscription, without moving its position. */
  readonly pull: (caller: Caller, key: string, top: number, skip: number) => Promise<Outcome<ReadonlyArray<EntityRecord>>>;
}

const refuse = (target: string, message: string, status: Refusal['status'] = 400): Refusal => ({ ok: false, status, target, message });

const notFound = (key: string): Refusal => refuse(SUBSCRIPTION_KEY, `No EntityEventSubscription record found with key '${key}'.`, 404);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Fields a client may send. The key and the timestamp are the server's and are ignored when sent, as OData has it. */
const WRITABLE = new Set([
  'EntityEventFilter',
  'EntityEventSequence',
  'CallbackUrl',
  'CallbackCredentialId',
  'EntityEventSource',
  'ActiveYN',
  'SigningSecret'
]);
const IGNORED = new Set([SUBSCRIPTION_KEY, 'ModificationTimestamp']);

const MAX_LABEL = 255;

/** What a request body asks for, once its shape has been checked. `undefined` means the field was not sent. */
interface Requested {
  readonly filter?: string | null;
  readonly sequence?: number;
  readonly callbackUrl?: string | null;
  readonly credentialId?: string | null;
  readonly source?: string | null;
  readonly active?: boolean;
  readonly replaceSecret: boolean;
}

const nullableString = (body: Readonly<Record<string, unknown>>, name: string): Outcome<string | null | undefined> => {
  const value = body[name];
  if (value === undefined || value === null || typeof value === 'string') return { ok: true, value };
  return refuse(name, `${name} must be a string or null.`);
};

/** Checks the shape of a request body: known fields, of the right types. */
const parseBody = (body: unknown): Outcome<Requested> => {
  if (!isRecord(body)) return refuse('body', 'The request body must be a JSON object.');
  const unknown = Object.keys(body).find(name => !WRITABLE.has(name) && !IGNORED.has(name) && !name.startsWith('@'));
  if (unknown !== undefined) return refuse(unknown, `${unknown} is not a field of the EntityEventSubscription Resource.`);

  // The consumer never chooses the secret. Null asks for a new one; anything else is refused (Sections 2.5 and 2.9).
  if (body.SigningSecret !== undefined && body.SigningSecret !== null) {
    return refuse('SigningSecret', 'SigningSecret is created by the server. Send null to ask for a new one.');
  }
  const sequence = body.EntityEventSequence;
  if (sequence !== undefined && (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0)) {
    return refuse('EntityEventSequence', 'EntityEventSequence must be a non-negative integer.');
  }
  if (body.ActiveYN !== undefined && typeof body.ActiveYN !== 'boolean') return refuse('ActiveYN', 'ActiveYN must be true or false.');

  const filter = nullableString(body, 'EntityEventFilter');
  if (!filter.ok) return filter;
  const callbackUrl = nullableString(body, 'CallbackUrl');
  if (!callbackUrl.ok) return callbackUrl;
  const credentialId = nullableString(body, 'CallbackCredentialId');
  if (!credentialId.ok) return credentialId;
  const source = nullableString(body, 'EntityEventSource');
  if (!source.ok) return source;
  if (typeof source.value === 'string' && source.value.length > MAX_LABEL) {
    return refuse('EntityEventSource', `EntityEventSource is at most ${MAX_LABEL} characters.`);
  }

  return {
    ok: true,
    value: {
      ...(filter.value !== undefined && { filter: filter.value }),
      ...(typeof sequence === 'number' && { sequence }),
      ...(callbackUrl.value !== undefined && { callbackUrl: callbackUrl.value }),
      ...(credentialId.value !== undefined && { credentialId: credentialId.value }),
      ...(source.value !== undefined && { source: source.value }),
      ...(typeof body.ActiveYN === 'boolean' && { active: body.ActiveYN }),
      replaceSecret: body.SigningSecret === null
    }
  };
};

/** The secrets a subscription's deliveries are signed with now: the current one, and the replaced one during the overlap. */
export const activeSecrets = (subscription: Subscription, nowMs: number): ReadonlyArray<string> => [
  ...(subscription.secret !== null ? [subscription.secret] : []),
  ...(subscription.previousSecret !== null &&
  subscription.previousSecretExpires !== null &&
  Date.parse(subscription.previousSecretExpires) > nowMs
    ? [subscription.previousSecret]
    : [])
];

export const createSubscriptionService = (options: SubscriptionServiceOptions): SubscriptionService => {
  const { store, events } = options;
  const timestamp = (): string => new Date(options.now()).toISOString();

  const owned = async (caller: Caller, key: string): Promise<Subscription | undefined> => {
    const subscription = await store.get(key);
    // To any other client the subscription does not exist (Section 2.4).
    return subscription !== undefined && (caller.admin || subscription.owner === caller.id) ? subscription : undefined;
  };

  /** The checks on values that need the server: the filter, the address and the credentials. */
  const checkValues = async (requested: Requested): Promise<Refusal | undefined> => {
    if (typeof requested.filter === 'string') {
      const problem = await events.filterProblem(requested.filter);
      if (problem !== undefined) return refuse('EntityEventFilter', problem);
    }
    if (typeof requested.callbackUrl === 'string') {
      const decision = await checkCallbackUrl(requested.callbackUrl, options.addressPolicy);
      if (!decision.ok) return refuse('CallbackUrl', decision.reason);
    }
    if (typeof requested.credentialId === 'string' && !Object.hasOwn(options.callbackCredentials, requested.credentialId)) {
      return refuse('CallbackCredentialId', 'CallbackCredentialId does not identify credentials established with this server.');
    }
    return undefined;
  };

  /**
   * Endpoint verification (Section 2.11): a signed POST with a `webhook-challenge` header and a batch with no events.
   * The endpoint passes when it answers 2xx with the response any of the subscription's active secrets produces.
   */
  const verifyEndpoint = async (subscription: Subscription): Promise<string | undefined> => {
    if (subscription.callbackUrl === null) return undefined;
    const secrets = activeSecrets(subscription, options.now());
    const challenge = generateChallenge();
    const body = JSON.stringify({ '@reso.context': options.resoContext, value: [] });
    const messageId = `msg_${subscription.key}_verify_${randomUUID()}`;
    const seconds = Math.floor(options.now() / 1000);
    try {
      const response = await options.post({
        url: subscription.callbackUrl,
        timeoutMs: options.requestTimeoutMs,
        body,
        headers: {
          'Content-Type': 'application/json',
          [HEADER_ID]: messageId,
          [HEADER_TIMESTAMP]: String(seconds),
          [HEADER_SIGNATURE]: signatureHeader(secrets, messageId, seconds, body),
          [HEADER_CHALLENGE]: challenge
        }
      });
      if (response.status < 200 || response.status > 299) return `the endpoint answered the verification request with ${response.status}`;
      return challengeResponseMatches(secrets, challenge, response.headers[HEADER_CHALLENGE_RESPONSE])
        ? undefined
        : `the endpoint did not answer the challenge with the ${HEADER_CHALLENGE_RESPONSE} this subscription's secret produces`;
    } catch (err) {
      return `the verification request failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const create = async (caller: Caller, body: unknown): Promise<Outcome<Changed>> => {
    const parsed = parseBody(body);
    if (!parsed.ok) return parsed;
    const requested = parsed.value;
    if (requested.replaceSecret && typeof requested.callbackUrl !== 'string') {
      return refuse('SigningSecret', 'A subscription without a CallbackUrl has no signing secret.');
    }
    const push = typeof requested.callbackUrl === 'string';
    // A push subscription is always created stopped: the consumer cannot answer for its endpoint until it holds the
    // secret this response carries (Section 2.5).
    if (push && requested.active === true) {
      return refuse(
        'ActiveYN',
        'A subscription with a CallbackUrl is created stopped. Start it with an update once the endpoint holds the signing secret.'
      );
    }
    const problem = await checkValues(requested);
    if (problem !== undefined) return problem;

    const secret = push ? generateSecret() : null;
    const subscription = await store.insert({
      key: randomUUID(),
      filter: requested.filter ?? null,
      // Omitted: begin with the next event (Section 2.5).
      sequence: requested.sequence ?? (await events.latestSequence()),
      callbackUrl: requested.callbackUrl ?? null,
      credentialId: requested.credentialId ?? null,
      source: requested.source ?? null,
      active: push ? false : (requested.active ?? true),
      modified: timestamp(),
      owner: caller.id,
      secret,
      previousSecret: null,
      previousSecretExpires: null,
      verifiedUrl: null,
      pendingMessage: null
    });
    return { ok: true, value: { subscription, ...(secret !== null && { issuedSecret: secret }) } };
  };

  const update = async (caller: Caller, key: string, body: unknown): Promise<Outcome<Changed>> => {
    const current = await owned(caller, key);
    if (current === undefined) return notFound(key);
    const parsed = parseBody(body);
    if (!parsed.ok) return parsed;
    const requested = parsed.value;
    const problem = await checkValues(requested);
    if (problem !== undefined) return problem;

    const urlChanged = requested.callbackUrl !== undefined && requested.callbackUrl !== current.callbackUrl;
    const callbackUrl = requested.callbackUrl !== undefined ? requested.callbackUrl : current.callbackUrl;
    if (requested.replaceSecret && callbackUrl === null) {
      return refuse('SigningSecret', 'A subscription without a CallbackUrl has no signing secret.');
    }

    // The secret: created when the subscription first has a CallbackUrl, replaced on request, discarded with the URL.
    const firstSecret = callbackUrl !== null && current.secret === null;
    const issuedSecret = firstSecret || requested.replaceSecret ? generateSecret() : undefined;
    const secrets: SubscriptionChanges =
      callbackUrl === null
        ? { secret: null, previousSecret: null, previousSecretExpires: null }
        : issuedSecret === undefined
          ? {}
          : requested.replaceSecret && current.secret !== null
            ? {
                secret: issuedSecret,
                previousSecret: current.secret,
                previousSecretExpires: new Date(options.now() + options.secretOverlapSeconds * 1000).toISOString()
              }
            : { secret: issuedSecret };

    // Setting a CallbackUrl stops the subscription until the new URL is verified (Section 2.11).
    const stoppedByUrl = urlChanged && callbackUrl !== null;
    if (stoppedByUrl && requested.active === true && firstSecret) {
      return refuse(
        'ActiveYN',
        'The subscription cannot be started in the request that first sets its CallbackUrl: the endpoint does not hold the signing secret yet.'
      );
    }
    const active = requested.active ?? (stoppedByUrl ? false : current.active);
    const positionMoved = requested.sequence !== undefined && requested.sequence !== current.sequence;

    const next: Subscription = {
      ...current,
      ...secrets,
      ...(requested.filter !== undefined && { filter: requested.filter }),
      ...(requested.sequence !== undefined && { sequence: requested.sequence }),
      ...(requested.credentialId !== undefined && { credentialId: requested.credentialId }),
      ...(requested.source !== undefined && { source: requested.source }),
      callbackUrl,
      active,
      verifiedUrl: urlChanged ? null : current.verifiedUrl,
      // A message built for the old filter, position or URL is no longer the next one; the worker drops it.
      pendingMessage: positionMoved || urlChanged || requested.filter !== undefined || !active ? null : current.pendingMessage,
      modified: timestamp()
    };

    // Starting a push subscription: the endpoint has to pass verification first, or the update is refused.
    const mustVerify = next.active && next.callbackUrl !== null && next.verifiedUrl !== next.callbackUrl;
    const failure = mustVerify ? await verifyEndpoint(next) : undefined;
    if (failure !== undefined) return refuse('CallbackUrl', `The subscription was not started: ${failure}.`);
    const verified: Subscription = mustVerify ? { ...next, verifiedUrl: next.callbackUrl } : next;

    const { key: _key, owner: _owner, ...changes } = verified;
    const saved = await store.update(key, changes);
    if (saved === undefined) return notFound(key);
    return { ok: true, value: { subscription: saved, ...(issuedSecret !== undefined && { issuedSecret }) } };
  };

  return {
    create,
    update,
    read: async (caller, key) => {
      const subscription = await owned(caller, key);
      return subscription === undefined ? notFound(key) : { ok: true, value: subscription };
    },
    list: async caller => (await store.list()).filter(subscription => caller.admin || subscription.owner === caller.id),
    remove: async (caller, key) => {
      const subscription = await owned(caller, key);
      if (subscription === undefined) return notFound(key);
      await store.remove(key);
      return { ok: true, value: true };
    },
    pull: async (caller, key, top, skip) => {
      const subscription = await owned(caller, key);
      if (subscription === undefined) return notFound(key);
      // A stopped subscription delivers nothing, by push or by pull (Sections 2.6 and 2.7).
      if (!subscription.active) return refuse('ActiveYN', 'The subscription is stopped. Start it to read its events.', 409);
      return { ok: true, value: await events.eventsAfter(subscription.filter, subscription.sequence, top, skip) };
    }
  };
};
