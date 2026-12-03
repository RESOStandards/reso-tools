/**
 * Push delivery for EntityEvent subscriptions (RCP-49, Sections 2.8, 2.9 and 2.12).
 *
 * Two steps, each a function that does one pass and returns:
 *
 * - `publish` reads committed events past each started subscription's position and puts the next message for that
 *   subscription on the delivery queue. One message per subscription is on its way at a time.
 * - `deliver` takes messages off the queue and sends each to its endpoint, signed. A success moves the subscription's
 *   position and removes the message. A failure leaves the message on the queue and sets when it becomes visible
 *   again: that visibility timeout is the retry schedule, and no timer in this module waits for it. When the attempts
 *   are used up, or the endpoint answers 410, the message goes to the dead-letter queue and the subscription is
 *   stopped with its position where delivery last succeeded.
 *
 * The EntityEvent Resource is the record of what happened. A message that is dropped or dead-lettered loses nothing:
 * the next message is built from the position again.
 */

import type { EntityRecord } from '../db/data-access.js';
import type { EventReader } from './events.js';
import type { Poster } from './http-poster.js';
import type { DeliveryQueue, QueueMessage } from './queue.js';
import { MAX_VISIBILITY_SECONDS } from './queue.js';
import { activeSecrets } from './service.js';
import { HEADER_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP, signatureHeader } from './signing.js';
import type { Subscription, SubscriptionStore } from './store.js';

/** What is put on the delivery queue for one message. The payload is the exact body every attempt sends. */
export interface QueuedDelivery {
  readonly subscriptionKey: string;
  /** The `webhook-id`: the same for every attempt of this message. */
  readonly messageId: string;
  /** The subscription's position when the message was built. The message is stale once the position differs. */
  readonly afterSequence: number;
  /** The highest EntityEventSequence in the message: the position after it succeeds. */
  readonly toSequence: number;
  readonly callbackUrl: string;
  readonly payload: string;
}

/** A message that was given up on, as it is written to the dead-letter queue. */
export interface DeadLetter extends QueuedDelivery {
  readonly reason: string;
  readonly attempts: number;
  readonly failedAt: string;
}

export interface DeliveryWorkerOptions {
  readonly store: SubscriptionStore;
  readonly events: EventReader;
  readonly queue: DeliveryQueue;
  readonly deadLetter: DeliveryQueue;
  readonly post: Poster;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  /** A number in [0, 1), for the random variation of the retry delay. */
  readonly random: () => number;
  readonly callbackCredentials: Readonly<Record<string, string>>;
  readonly resoContext: string;
  /** Events per message. */
  readonly batchSize: number;
  /** Attempts before a message is given up on and the subscription is stopped. */
  readonly maxAttempts: number;
  /** The delay before the second attempt; it doubles with each attempt after that. */
  readonly retryBaseSeconds: number;
  readonly retryMaxSeconds: number;
  /** How long an endpoint is given to answer. Standard Webhooks recommends 15 to 30 seconds. */
  readonly requestTimeoutMs: number;
  readonly log?: (line: string) => void;
}

export type DeliveryResult = 'delivered' | 'retry-scheduled' | 'dead-lettered' | 'dropped';

export interface DeliveryWorker {
  /** Queues the next message for every started subscription that has events waiting. Returns how many it queued. */
  readonly publish: () => Promise<number>;
  /** Receives messages and attempts each once. `waitSeconds` is the queue's long poll. */
  readonly deliver: (waitSeconds?: number) => Promise<ReadonlyArray<DeliveryResult>>;
  /** Publishes and delivers until the signal aborts. The queue's long poll is what paces an idle loop. */
  readonly run: (signal: AbortSignal, onError?: (err: unknown) => Promise<void>) => Promise<void>;
}

/** Fields of an event that have a value: a delivery carries EntityEvent records and nothing else (Section 2.8). */
const withoutNulls = (event: EntityRecord): Record<string, unknown> =>
  Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null && value !== undefined));

const isQueuedDelivery = (value: unknown): value is QueuedDelivery => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Readonly<Record<string, unknown>>;
  return (
    typeof candidate.subscriptionKey === 'string' &&
    typeof candidate.messageId === 'string' &&
    typeof candidate.afterSequence === 'number' &&
    typeof candidate.toSequence === 'number' &&
    typeof candidate.callbackUrl === 'string' &&
    typeof candidate.payload === 'string'
  );
};

const parseDelivery = (body: string): QueuedDelivery | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    return isQueuedDelivery(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The seconds a `Retry-After` header asks the sender to wait: a number of seconds, or an HTTP date. Undefined when
 * the header is absent or is neither.
 */
export const retryAfterSeconds = (header: string | undefined, nowMs: number): number | undefined => {
  if (header === undefined) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - nowMs) / 1000));
};

/** The delay before the next attempt: doubling from the base, capped, with up to a quarter of random variation added. */
export const backoffSeconds = (attempt: number, baseSeconds: number, maxSeconds: number, random: number): number => {
  const doubled = Math.min(baseSeconds * 2 ** Math.max(attempt - 1, 0), maxSeconds);
  return Math.min(Math.ceil(doubled * (1 + random / 4)), maxSeconds);
};

/** Whether a subscription is one the producer pushes for now: started, with a CallbackUrl that passed verification. */
const pushes = (subscription: Subscription): subscription is Subscription & { readonly callbackUrl: string } =>
  subscription.active && subscription.callbackUrl !== null && subscription.verifiedUrl === subscription.callbackUrl;

/** The long poll of a running worker. A new event waits at most this long before it is published. */
const RUN_WAIT_SECONDS = 2;

/** How long a message stays hidden while it is being attempted, beyond the request timeout. */
const IN_FLIGHT_MARGIN_SECONDS = 30;

export const createDeliveryWorker = (options: DeliveryWorkerOptions): DeliveryWorker => {
  const { store, events, queue, deadLetter } = options;
  const log = options.log ?? ((): void => undefined);

  const publishFor = async (subscription: Subscription & { readonly callbackUrl: string }): Promise<number> => {
    const batch = await events.eventsAfter(subscription.filter, subscription.sequence, options.batchSize);
    if (batch.length === 0) return 0;
    const first = Number(batch[0].EntityEventSequence);
    const last = Number(batch[batch.length - 1].EntityEventSequence);
    const delivery: QueuedDelivery = {
      subscriptionKey: subscription.key,
      // Stable for the message, unique within the subscription and free of full stops (Section 2.9).
      messageId: `msg_${subscription.key}_${first}_${last}`,
      afterSequence: subscription.sequence,
      toSequence: last,
      callbackUrl: subscription.callbackUrl,
      payload: JSON.stringify({ '@reso.context': options.resoContext, value: batch.map(withoutNulls) })
    };
    // Queue first, then mark. If the server stops between the two, the next pass sends the same message again and the
    // queue's deduplication keeps one.
    await queue.send(JSON.stringify(delivery), { groupId: subscription.key, deduplicationId: delivery.messageId });
    await store.update(subscription.key, { pendingMessage: delivery.messageId });
    return 1;
  };

  const publish = async (): Promise<number> => {
    const ready = (await store.list()).filter(pushes).filter(subscription => subscription.pendingMessage === null);
    const queued = await Promise.all(ready.map(publishFor));
    return queued.reduce((total, count) => total + count, 0);
  };

  /** Gives up on a message: writes it to the dead-letter queue and stops the subscription, keeping its position. */
  const giveUp = async (message: QueueMessage, delivery: QueuedDelivery, reason: string): Promise<DeliveryResult> => {
    const record: DeadLetter = { ...delivery, reason, attempts: message.receiveCount, failedAt: new Date(options.now()).toISOString() };
    await deadLetter.send(JSON.stringify(record), { groupId: delivery.subscriptionKey, deduplicationId: `${delivery.messageId}_dead` });
    await store.update(delivery.subscriptionKey, {
      active: false,
      pendingMessage: null,
      modified: new Date(options.now()).toISOString()
    });
    await queue.delete(message.receiptHandle);
    log(`Subscription ${delivery.subscriptionKey} stopped: ${reason}. Message ${delivery.messageId} is in the dead-letter queue.`);
    return 'dead-lettered';
  };

  const attempt = async (message: QueueMessage): Promise<DeliveryResult> => {
    const delivery = parseDelivery(message.body);
    if (delivery === undefined) {
      await queue.delete(message.receiptHandle);
      return 'dropped';
    }
    const subscription = await store.get(delivery.subscriptionKey);
    // Stale: the subscription is gone or stopped, or its position or URL is no longer what the message was built for.
    if (
      subscription === undefined ||
      !pushes(subscription) ||
      subscription.callbackUrl !== delivery.callbackUrl ||
      subscription.sequence !== delivery.afterSequence
    ) {
      await queue.delete(message.receiptHandle);
      if (subscription?.pendingMessage === delivery.messageId) await store.update(subscription.key, { pendingMessage: null });
      return 'dropped';
    }

    const nowMs = options.now();
    const seconds = Math.floor(nowMs / 1000);
    const token = subscription.credentialId !== null ? options.callbackCredentials[subscription.credentialId] : undefined;
    const outcome = await options
      .post({
        url: delivery.callbackUrl,
        timeoutMs: options.requestTimeoutMs,
        body: delivery.payload,
        headers: {
          'Content-Type': 'application/json',
          [HEADER_ID]: delivery.messageId,
          // The time of this attempt: it and the signature change every time the message is sent again.
          [HEADER_TIMESTAMP]: String(seconds),
          [HEADER_SIGNATURE]: signatureHeader(activeSecrets(subscription, nowMs), delivery.messageId, seconds, delivery.payload),
          ...(subscription.source !== null && { EntityEventSource: subscription.source }),
          ...(token !== undefined && { Authorization: `Bearer ${token}` })
        }
      })
      .then(
        response => ({ response }),
        (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) })
      );

    if ('response' in outcome && outcome.response.status >= 200 && outcome.response.status <= 299) {
      // The position moves only after the endpoint has accepted the message.
      await store.update(subscription.key, { sequence: delivery.toSequence, pendingMessage: null });
      await queue.delete(message.receiptHandle);
      return 'delivered';
    }

    const reason = 'response' in outcome ? `the endpoint answered ${outcome.response.status}` : outcome.error;
    if ('response' in outcome && outcome.response.status === 410) return giveUp(message, delivery, `${reason} (Gone)`);
    if (message.receiveCount >= options.maxAttempts)
      return giveUp(message, delivery, `${reason} on attempt ${message.receiveCount}, the last`);

    // Retry: the queue hands the message out again when this timeout ends, never before a Retry-After the endpoint gave.
    const asked = 'response' in outcome ? retryAfterSeconds(outcome.response.headers['retry-after'], nowMs) : undefined;
    const delay = Math.min(
      Math.max(asked ?? 0, backoffSeconds(message.receiveCount, options.retryBaseSeconds, options.retryMaxSeconds, options.random())),
      MAX_VISIBILITY_SECONDS
    );
    await queue.changeVisibility(message.receiptHandle, delay);
    log(`Delivery of ${delivery.messageId} failed (${reason}); attempt ${message.receiveCount + 1} in ${delay}s.`);
    return 'retry-scheduled';
  };

  const deliver = async (waitSeconds = 0): Promise<ReadonlyArray<DeliveryResult>> => {
    const messages = await queue.receive({
      maxMessages: 10,
      waitSeconds,
      visibilityTimeoutSeconds: Math.ceil(options.requestTimeoutMs / 1000) + IN_FLIGHT_MARGIN_SECONDS
    });
    // One receive can hold several messages of a subscription, in order. Those are attempted one after another, so a
    // later one sees the position the earlier one left; a message whose turn has not come is stale and is dropped,
    // to be built again from the position. Different subscriptions do not wait for each other.
    const groups = messages.reduce(
      (byGroup, message) => byGroup.set(message.groupId, [...(byGroup.get(message.groupId) ?? []), message]),
      new Map<string, ReadonlyArray<QueueMessage>>()
    );
    const inTurn = async (group: ReadonlyArray<QueueMessage>): Promise<ReadonlyArray<DeliveryResult>> => {
      const results: DeliveryResult[] = [];
      for (const message of group) results.push(await attempt(message));
      return results;
    };
    return (await Promise.all([...groups.values()].map(inTurn))).flat();
  };

  const run = async (signal: AbortSignal, onError?: (err: unknown) => Promise<void>): Promise<void> => {
    while (!signal.aborted) {
      try {
        await publish();
        await deliver(RUN_WAIT_SECONDS);
      } catch (err) {
        log(`Subscription delivery pass failed: ${err instanceof Error ? err.message : String(err)}`);
        await onError?.(err);
      }
    }
  };

  return { publish, deliver, run };
};
