/**
 * The rules of the EntityEventSubscription Resource (RCP-49, Sections 2.4 to 2.7 and 2.9 to 2.11), independent of
 * HTTP: create, read, update and delete, start and stop, replacing the signing secret, verifying the endpoint and
 * reading a subscription's events.
 *
 * Every operation returns a result and none throws for a client's mistake: a refusal carries the status code and the
 * field at fault, which the router turns into the error response of RCP-10. A request that is refused changes
 * nothing: the change is worked out first and written once, and only if the subscription is still the version the
 * change was worked out from.
 */

import { randomUUID } from 'node:crypto';
import { validateHeaderValue } from 'node:http';
import type { EntityRecord } from '../db/data-access.js';
import { type AddressPolicy, checkCallbackUrl } from './address-check.js';
import type { EventReader } from './events.js';
import type { Poster } from './http-poster.js';
import { SUBSCRIPTION_KEY } from './metadata.js';
import type { SecretCipher } from './secret-cipher.js';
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
  readonly status: 400 | 404 | 409 | 412;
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
  /**
   * Encrypts signing secrets for storage. Without one the server has no key to protect a secret with, and it accepts
   * no subscription with a CallbackUrl: pull still works, push is refused.
   */
  readonly cipher: SecretCipher | undefined;
  /** How long deliveries are signed with both secrets after one is replaced. */
  readonly secretOverlapSeconds: number;
  /** How long an endpoint is given to answer the verification request. */
  readonly requestTimeoutMs: number;
  /** The `@reso.context` of a delivery, also used for the empty batch of a verification request. */
  readonly resoContext: string;
  /** Called after a subscription is created, changed or removed, so the delivery loop looks again. */
  readonly onChange?: () => void;
}

export interface SubscriptionService {
  readonly create: (caller: Caller, body: unknown) => Promise<Outcome<Changed>>;
  readonly read: (caller: Caller, key: string) => Promise<Outcome<Subscription>>;
  readonly list: (caller: Caller) => Promise<ReadonlyArray<Subscription>>;
  /** `ifMatch` is the request's If-Match header: the change is made only to the version it names. */
  readonly update: (caller: Caller, key: string, body: unknown, ifMatch?: string) => Promise<Outcome<Changed>>;
  readonly remove: (caller: Caller, key: string, ifMatch?: string) => Promise<Outcome<true>>;
  /** The events of a subscription, without moving its position. */
  readonly pull: (caller: Caller, key: string, top: number, skip: number) => Promise<Outcome<ReadonlyArray<EntityRecord>>>;
}

const refuse = (target: string, message: string, status: Refusal['status'] = 400): Refusal => ({ ok: false, status, target, message });

const notFound = (key: string): Refusal => refuse(SUBSCRIPTION_KEY, `No EntityEventSubscription record found with key '${key}'.`, 404);

const NO_SECRET_WITHOUT_URL = 'A subscription without a CallbackUrl has no signing secret.';
const NO_KEY =
  'This server has no key configured to protect a signing secret, so it accepts no subscription with a CallbackUrl. A subscription without one can still be read.';
const SECRET_UNREADABLE =
  'The stored signing secret of this subscription cannot be opened with the keys this server has. Ask for a new one by updating SigningSecret to null.';

/**
 * The ETag of a subscription: a weak ETag of its version, which goes up with every change, the producer's included.
 * It is the same in every response for the same state, so a client can send it back in If-Match.
 */
export const etagOf = (subscription: Subscription): string => `W/"${subscription.version}"`;

/** Whether an If-Match header names the subscription's current version. Weak comparison, as OData asks; `*` matches. */
const ifMatchHolds = (ifMatch: string | undefined, subscription: Subscription): boolean => {
  if (ifMatch === undefined) return true;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
  return ifMatch
    .split(',')
    .map(tag => tag.trim())
    .some(tag => tag === '*' || opaque(tag) === opaque(etagOf(subscription)));
};

const preconditionFailed = (): Refusal =>
  refuse('If-Match', 'The subscription has changed since the ETag in If-Match was read. Read it again and repeat the request.', 412);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Fields a client may send. The key and the timestamp are the server's and are ignored when sent, as OData has it. */
const WRITABLE = new Set(['EntityEventFilter', 'EntityEventSequence', 'CallbackUrl', 'EntityEventSource', 'ActiveYN', 'SigningSecret']);
const IGNORED = new Set([SUBSCRIPTION_KEY, 'ModificationTimestamp']);

const MAX_LABEL = 255;

/** What a request body asks for, once its shape has been checked. `undefined` means the field was not sent. */
interface Requested {
  readonly filter?: string | null;
  readonly sequence?: number;
  readonly callbackUrl?: string | null;
  readonly source?: string | null;
  readonly active?: boolean;
  readonly replaceSecret: boolean;
}

const nullableString = (body: Readonly<Record<string, unknown>>, name: string): Outcome<string | null | undefined> => {
  const value = body[name];
  if (value === undefined || value === null || typeof value === 'string') return { ok: true, value };
  return refuse(name, `${name} must be a string or null.`);
};

/** Whether a label can be sent as the value of an HTTP header: it is sent in `EntityEventSource` with every delivery. */
const isHeaderValue = (value: string): boolean => {
  try {
    validateHeaderValue('EntityEventSource', value);
    return true;
  } catch {
    return false;
  }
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
  const source = nullableString(body, 'EntityEventSource');
  if (!source.ok) return source;
  if (typeof source.value === 'string' && source.value.length > MAX_LABEL) {
    return refuse('EntityEventSource', `EntityEventSource is at most ${MAX_LABEL} characters.`);
  }
  if (typeof source.value === 'string' && !isHeaderValue(source.value)) {
    return refuse('EntityEventSource', 'EntityEventSource is sent as an HTTP header and has a character a header value cannot carry.');
  }

  return {
    ok: true,
    value: {
      ...(filter.value !== undefined && { filter: filter.value }),
      ...(typeof sequence === 'number' && { sequence }),
      ...(callbackUrl.value !== undefined && { callbackUrl: callbackUrl.value }),
      ...(source.value !== undefined && { source: source.value }),
      ...(typeof body.ActiveYN === 'boolean' && { active: body.ActiveYN }),
      replaceSecret: body.SigningSecret === null
    }
  };
};

/**
 * The secrets a subscription's deliveries are signed with now, decrypted: the current one, and the replaced one
 * during the overlap. This and endpoint verification are the only places a stored secret is opened. Rejects when a
 * stored secret cannot be opened: one stored before encryption, or sealed with a key this server no longer has.
 */
export const openSecrets = async (
  subscription: Subscription,
  nowMs: number,
  cipher: SecretCipher | undefined
): Promise<ReadonlyArray<string>> => {
  if (cipher === undefined) throw new Error(NO_KEY);
  const inOverlap =
    subscription.previousSecret !== null &&
    subscription.previousSecretExpires !== null &&
    Date.parse(subscription.previousSecretExpires) > nowMs;
  const stored = [
    ...(subscription.secret !== null ? [subscription.secret] : []),
    ...(inOverlap && subscription.previousSecret ? [subscription.previousSecret] : [])
  ];
  return Promise.all(stored.map(sealed => cipher.open(sealed, subscription.key)));
};

/** How often an update is worked out again when the subscription changed while it was being worked out. */
const UPDATE_ATTEMPTS = 3;

export const createSubscriptionService = (options: SubscriptionServiceOptions): SubscriptionService => {
  const { store, events, cipher } = options;
  const timestamp = (): string => new Date(options.now()).toISOString();

  const mayUse = (caller: Caller, subscription: Subscription | undefined): subscription is Subscription =>
    // To any other client the subscription does not exist (Section 2.4).
    subscription !== undefined && (caller.admin || subscription.owner === caller.id);

  const owned = async (caller: Caller, key: string): Promise<Subscription | undefined> => {
    const subscription = await store.get(key);
    return mayUse(caller, subscription) ? subscription : undefined;
  };

  /** The checks on values that need the server: the filter and the address. */
  const checkValues = async (requested: Requested): Promise<Refusal | undefined> => {
    if (typeof requested.filter === 'string') {
      const problem = await events.filterProblem(requested.filter);
      if (problem !== undefined) return refuse('EntityEventFilter', problem);
    }
    if (typeof requested.callbackUrl === 'string') {
      // Strictest by default: with no key to protect a secret, there is no push subscription.
      if (cipher === undefined) return refuse('CallbackUrl', NO_KEY);
      const decision = await checkCallbackUrl(requested.callbackUrl, options.addressPolicy);
      if (!decision.ok) return refuse('CallbackUrl', decision.reason);
    }
    return undefined;
  };

  /**
   * Endpoint verification (Section 2.11): a signed POST with a `webhook-challenge` header and a batch with no events.
   * The endpoint passes when it answers 2xx with the response any of the given secrets produces.
   */
  const verifyEndpoint = async (key: string, callbackUrl: string, secrets: ReadonlyArray<string>): Promise<string | undefined> => {
    const challenge = generateChallenge();
    const body = JSON.stringify({ '@reso.context': options.resoContext, value: [] });
    const messageId = `msg_${key}_verify_${randomUUID()}`;
    const seconds = Math.floor(options.now() / 1000);
    try {
      const response = await options.post({
        url: callbackUrl,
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
    if (requested.replaceSecret && typeof requested.callbackUrl !== 'string') return refuse('SigningSecret', NO_SECRET_WITHOUT_URL);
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

    const key = randomUUID();
    const issuedSecret = push ? generateSecret() : undefined;
    const subscription = await store.insert({
      key,
      filter: requested.filter ?? null,
      // Omitted: begin with the next event (Section 2.5).
      sequence: requested.sequence ?? (await events.latestSequence()),
      callbackUrl: requested.callbackUrl ?? null,
      source: requested.source ?? null,
      active: push ? false : (requested.active ?? true),
      modified: timestamp(),
      owner: caller.id,
      secret: issuedSecret !== undefined && cipher !== undefined ? await cipher.seal(issuedSecret, key) : null,
      previousSecret: null,
      previousSecretExpires: null,
      verifiedUrl: null,
      pendingMessage: null,
      retryNotBefore: null
    });
    options.onChange?.();
    return { ok: true, value: { subscription, ...(issuedSecret !== undefined && { issuedSecret }) } };
  };

  /** One attempt at an update, from the subscription as it is now. A conflict is a change made meanwhile by someone else. */
  const updateOnce = async (
    caller: Caller,
    key: string,
    requested: Requested,
    ifMatch: string | undefined
  ): Promise<Outcome<Changed> | 'conflict'> => {
    const current = await owned(caller, key);
    if (current === undefined) return notFound(key);
    if (!ifMatchHolds(ifMatch, current)) return preconditionFailed();

    const urlChanged = requested.callbackUrl !== undefined && requested.callbackUrl !== current.callbackUrl;
    const callbackUrl = requested.callbackUrl !== undefined ? requested.callbackUrl : current.callbackUrl;
    if (requested.replaceSecret && callbackUrl === null) return refuse('SigningSecret', NO_SECRET_WITHOUT_URL);
    if (requested.replaceSecret && cipher === undefined) return refuse('SigningSecret', NO_KEY);

    // The secret: created when the subscription first has a CallbackUrl, replaced on request, discarded with the URL.
    const firstSecret = callbackUrl !== null && current.secret === null;
    const issuedSecret = (firstSecret || requested.replaceSecret) && cipher !== undefined ? generateSecret() : undefined;
    const sealed = issuedSecret !== undefined && cipher !== undefined ? await cipher.seal(issuedSecret, key) : undefined;
    // The replaced secret is kept for the overlap only if it can still be opened; one that cannot is simply dropped,
    // which is how a subscription with an unreadable secret is put right.
    const currentOpens =
      current.secret !== null && cipher !== undefined
        ? await cipher.open(current.secret, key).then(
            () => true,
            () => false
          )
        : false;
    const replaced = sealed !== undefined && requested.replaceSecret && currentOpens;
    const secretChanges: SubscriptionChanges =
      callbackUrl === null
        ? { secret: null, previousSecret: null, previousSecretExpires: null }
        : sealed === undefined
          ? {}
          : replaced
            ? {
                secret: sealed,
                previousSecret: current.secret,
                previousSecretExpires: new Date(options.now() + options.secretOverlapSeconds * 1000).toISOString()
              }
            : { secret: sealed, previousSecret: null, previousSecretExpires: null };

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
    const verifiedUrl = urlChanged ? null : current.verifiedUrl;

    // Starting a push subscription: the endpoint has to pass verification first, or the update is refused.
    const mustVerify = active && callbackUrl !== null && verifiedUrl !== callbackUrl;
    if (mustVerify) {
      const planned: Subscription = { ...current, ...secretChanges };
      const secrets = await openSecrets(planned, options.now(), cipher).catch(() => undefined);
      if (secrets === undefined) return refuse('SigningSecret', SECRET_UNREADABLE);
      const failure = await verifyEndpoint(key, callbackUrl, secrets);
      if (failure !== undefined) return refuse('CallbackUrl', `The subscription was not started: ${failure}.`);
    }

    const changes: SubscriptionChanges = {
      ...secretChanges,
      ...(requested.filter !== undefined && { filter: requested.filter }),
      ...(requested.sequence !== undefined && { sequence: requested.sequence }),
      ...(requested.source !== undefined && { source: requested.source }),
      callbackUrl,
      active,
      verifiedUrl: mustVerify ? callbackUrl : verifiedUrl,
      // A message built for the old filter, position or URL is no longer the one to send: without this mark the
      // worker drops it (see delivery-worker.ts). A wait the endpoint asked for stays, whatever the consumer changes.
      ...((positionMoved || urlChanged || requested.filter !== undefined || !active) && { pendingMessage: null }),
      modified: timestamp()
    };

    // Written only if the subscription is still the version all of the above was worked out from: a delivery that
    // moved the position meanwhile, or another update, is not overwritten.
    const written = await store.change(key, fresh => (fresh.version === current.version ? changes : undefined));
    if (written.before === undefined) return notFound(key);
    if (written.after === undefined) return 'conflict';
    return { ok: true, value: { subscription: written.after, ...(issuedSecret !== undefined && { issuedSecret }) } };
  };

  const update = async (caller: Caller, key: string, body: unknown, ifMatch?: string): Promise<Outcome<Changed>> => {
    const parsed = parseBody(body);
    if (!parsed.ok) return parsed;
    const problem = await checkValues(parsed.value);
    if (problem !== undefined) return problem;

    const attempt = async (left: number): Promise<Outcome<Changed>> => {
      const outcome = await updateOnce(caller, key, parsed.value, ifMatch);
      if (outcome !== 'conflict') return outcome;
      // With If-Match the client named a version, and it is gone. Without it, the update is worked out again.
      if (ifMatch !== undefined) return preconditionFailed();
      return left > 1
        ? attempt(left - 1)
        : refuse(SUBSCRIPTION_KEY, 'The subscription kept changing while this update was made. Repeat the request.', 409);
    };
    const outcome = await attempt(UPDATE_ATTEMPTS);
    if (outcome.ok) options.onChange?.();
    return outcome;
  };

  return {
    create,
    update,
    read: async (caller, key) => {
      const subscription = await owned(caller, key);
      return subscription === undefined ? notFound(key) : { ok: true, value: subscription };
    },
    list: async caller => (await store.list()).filter(subscription => mayUse(caller, subscription)),
    remove: async (caller, key, ifMatch) => {
      const result = await store.remove(key, current => mayUse(caller, current) && ifMatchHolds(ifMatch, current));
      if (!mayUse(caller, result.before)) return notFound(key);
      if (!result.removed) return preconditionFailed();
      options.onChange?.();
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
