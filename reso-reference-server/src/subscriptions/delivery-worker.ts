/**
 * Push delivery for EntityEvent subscriptions (RCP-49, Sections 2.8, 2.9 and 2.12).
 *
 * Two steps, each a function that does one pass and returns:
 *
 * - `publish` reads committed events past each started subscription's position and puts the next message for that
 *   subscription on the delivery queue. One message per subscription is on its way at a time, and the subscription
 *   records which: only the message a subscription names as pending is ever sent.
 * - `deliver` takes messages off the queue and sends each to its endpoint, signed. A success moves the subscription's
 *   position and removes the message. A failure leaves the message on the queue and sets when it becomes visible
 *   again: that visibility timeout is the retry schedule, and nothing in this module waits for it. When the attempts
 *   are used up, or the endpoint answers 410, the message goes to the dead-letter queue and the subscription is
 *   stopped with its position where delivery last succeeded.
 *
 * Every change to a subscription is decided from the subscription as it is at that moment (`store.change`), so the
 * worker never overwrites what the consumer changed while a delivery was in the air: a position the consumer moved
 * is not moved again, and a subscription the consumer stopped stays where it was.
 *
 * The EntityEvent Resource is the record of what happened. A message that is dropped or dead-lettered loses nothing:
 * the next message is built from the position again.
 */

import { randomUUID } from 'node:crypto';
import type { EntityRecord } from '../db/data-access.js';
import type { EventReader } from './events.js';
import type { Poster } from './http-poster.js';
import type { DeliveryQueue, QueueMessage } from './queue.js';
import { MAX_VISIBILITY_SECONDS } from './queue.js';
import type { SecretCipher } from './secret-cipher.js';
import { openSecrets } from './service.js';
import { HEADER_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP, signatureHeader } from './signing.js';
import type { Subscription, SubscriptionStore } from './store.js';

/** What is put on the delivery queue for one message. The payload is the exact body every attempt sends. */
export interface QueuedDelivery {
  readonly subscriptionKey: string;
  /** The `webhook-id`: unique to this message, and the same for every attempt of it. */
  readonly messageId: string;
  /** The subscription's position when the message was built. */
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
  /** Opens the stored signing secrets, to sign. */
  readonly cipher: SecretCipher | undefined;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  /** A number in [0, 1), for the random variation of the retry delay. */
  readonly random: () => number;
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
  /** The long poll of the running loop, in seconds. */
  readonly pollSeconds: number;
  readonly log?: (line: string) => void;
}

export type DeliveryResult = 'delivered' | 'retry-scheduled' | 'dead-lettered' | 'dropped' | 'left-for-later';

export interface DeliveryWorker {
  /**
   * Clears every "message on its way" mark. Run once when the server starts: a mark left by a process that stopped
   * between marking and queuing would otherwise hold its subscription back for good. A message still in the queue
   * from before is then no subscription's pending message, so it is dropped and built again.
   */
  readonly recover: () => Promise<void>;
  /** Queues the next message for every started subscription that has events waiting. Returns how many it queued. */
  readonly publish: (signal?: AbortSignal) => Promise<number>;
  /** Receives messages and attempts each once. `waitSeconds` is the queue's long poll. */
  readonly deliver: (waitSeconds?: number, signal?: AbortSignal) => Promise<ReadonlyArray<DeliveryResult>>;
  /** Publishes and delivers until the signal aborts. The queue's long poll is what paces the loop. */
  readonly run: (signal: AbortSignal, onError?: (err: unknown) => void) => Promise<void>;
}

/** Fields of an event that have a value: a delivery carries EntityEvent records and nothing else (Section 2.8). */
const withoutNulls = (event: EntityRecord): Record<string, unknown> =>
  Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null && value !== undefined));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

const isQueuedDelivery = (value: unknown): value is QueuedDelivery =>
  isRecord(value) &&
  typeof value.subscriptionKey === 'string' &&
  typeof value.messageId === 'string' &&
  typeof value.afterSequence === 'number' &&
  typeof value.toSequence === 'number' &&
  typeof value.callbackUrl === 'string' &&
  typeof value.payload === 'string';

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

type Pushing = Subscription & { readonly callbackUrl: string };

/** Whether a subscription is one the producer pushes for now: started, with a CallbackUrl that passed verification. */
const pushes = (subscription: Subscription): subscription is Pushing =>
  subscription.active && subscription.callbackUrl !== null && subscription.verifiedUrl === subscription.callbackUrl;

/** Whether the endpoint asked, with Retry-After, not to be sent anything yet (Section 2.12). */
const mustWait = (subscription: Subscription, nowMs: number): boolean =>
  subscription.retryNotBefore !== null && Date.parse(subscription.retryNotBefore) > nowMs;

/**
 * Whether a queued message is the one to send: it is the message the subscription names as pending, and the
 * subscription is still what the message was built for. Anything else is left over from before a change.
 */
const isCurrent = (subscription: Subscription | undefined, delivery: QueuedDelivery): subscription is Pushing =>
  subscription !== undefined &&
  pushes(subscription) &&
  subscription.pendingMessage === delivery.messageId &&
  subscription.callbackUrl === delivery.callbackUrl &&
  subscription.sequence === delivery.afterSequence;

/** How long a message stays hidden while it is being attempted, beyond the request timeout. */
const IN_FLIGHT_MARGIN_SECONDS = 30;

export const createDeliveryWorker = (options: DeliveryWorkerOptions): DeliveryWorker => {
  const { store, events, queue, deadLetter } = options;
  const log = options.log ?? ((): void => undefined);
  const isoNow = (): string => new Date(options.now()).toISOString();

  const recover = async (): Promise<void> => {
    const marked = (await store.list()).filter(subscription => subscription.pendingMessage !== null);
    await Promise.all(marked.map(subscription => store.change(subscription.key, () => ({ pendingMessage: null }))));
  };

  const publishFor = async (subscription: Pushing): Promise<number> => {
    const batch = await events.eventsAfter(subscription.filter, subscription.sequence, options.batchSize);
    if (batch.length === 0) return 0;
    const first = Number(batch[0].EntityEventSequence);
    const last = Number(batch[batch.length - 1].EntityEventSequence);
    const delivery: QueuedDelivery = {
      subscriptionKey: subscription.key,
      // Unique to this message, so the same events sent again after the consumer moves the position back are a new
      // message with a new id; the same for every attempt of this message; free of full stops (Section 2.9).
      messageId: `msg_${subscription.key}_${first}_${last}_${randomUUID()}`,
      afterSequence: subscription.sequence,
      toSequence: last,
      callbackUrl: subscription.callbackUrl,
      payload: JSON.stringify({ '@reso.context': options.resoContext, value: batch.map(withoutNulls) })
    };
    // Mark first, then queue, and mark only if the subscription is still as it was read and has no message on its
    // way. So there is never a second message for a subscription, and a queued message that is not the marked one is
    // never sent. A mark with no message behind it (the process stopped in between) is cleared by `recover`.
    const marked = await store.change(subscription.key, fresh =>
      fresh.version === subscription.version && fresh.pendingMessage === null ? { pendingMessage: delivery.messageId } : undefined
    );
    if (marked.after === undefined) return 0;
    await queue.send(JSON.stringify(delivery), { groupId: subscription.key, deduplicationId: delivery.messageId });
    return 1;
  };

  const publish = async (signal?: AbortSignal): Promise<number> => {
    const nowMs = options.now();
    const ready = (await store.list())
      .filter(pushes)
      .filter(subscription => subscription.pendingMessage === null && !mustWait(subscription, nowMs));
    const queued = await Promise.all(ready.map(subscription => (signal?.aborted ? 0 : publishFor(subscription))));
    return queued.reduce((total, count) => total + count, 0);
  };

  /** Gives up on a message: writes it to the dead-letter queue and stops the subscription, keeping its position. */
  const giveUp = async (message: QueueMessage, delivery: QueuedDelivery, reason: string): Promise<DeliveryResult> => {
    const record: DeadLetter = { ...delivery, reason, attempts: message.receiveCount, failedAt: isoNow() };
    await deadLetter.send(JSON.stringify(record), { groupId: delivery.subscriptionKey, deduplicationId: `${delivery.messageId}_dead` });
    // Stopped only if this is still the message the subscription is waiting on: a subscription the consumer has
    // changed since is the consumer's to decide about.
    await store.change(delivery.subscriptionKey, fresh =>
      fresh.pendingMessage === delivery.messageId ? { active: false, pendingMessage: null, modified: isoNow() } : undefined
    );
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
    if (!isCurrent(subscription, delivery)) {
      await queue.delete(message.receiptHandle);
      return 'dropped';
    }

    const nowMs = options.now();
    // The endpoint asked for a wait that has not ended (the retry of an earlier message set it): not yet.
    if (mustWait(subscription, nowMs)) {
      const wait = Math.ceil((Date.parse(subscription.retryNotBefore ?? '') - nowMs) / 1000);
      await queue.changeVisibility(message.receiptHandle, Math.min(wait, MAX_VISIBILITY_SECONDS));
      return 'retry-scheduled';
    }

    // The stored secrets are opened here, to sign, and are held no longer than this attempt.
    const secrets = await openSecrets(subscription, nowMs, options.cipher).catch(() => undefined);
    if (secrets === undefined || secrets.length === 0) {
      return giveUp(message, delivery, 'the signing secret of the subscription cannot be opened with the keys this server has');
    }

    const seconds = Math.floor(nowMs / 1000);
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
          [HEADER_SIGNATURE]: signatureHeader(secrets, delivery.messageId, seconds, delivery.payload),
          ...(subscription.source !== null && { EntityEventSource: subscription.source })
        }
      })
      .then(
        response => ({ response }),
        (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) })
      );

    if ('response' in outcome && outcome.response.status >= 200 && outcome.response.status <= 299) {
      // The position moves only after the endpoint has accepted the message, and only if the subscription is still
      // waiting on this message at the position it was built from. If the consumer moved the position or stopped the
      // subscription while the request was in the air, the consumer's change stands.
      await store.change(delivery.subscriptionKey, fresh =>
        fresh.pendingMessage === delivery.messageId && fresh.sequence === delivery.afterSequence
          ? { sequence: delivery.toSequence, pendingMessage: null, retryNotBefore: null }
          : undefined
      );
      await queue.delete(message.receiptHandle);
      return 'delivered';
    }

    const reason = 'response' in outcome ? `the endpoint answered ${outcome.response.status}` : outcome.error;
    if ('response' in outcome && outcome.response.status === 410) return giveUp(message, delivery, `${reason} (Gone)`);
    if (message.receiveCount >= options.maxAttempts) {
      return giveUp(message, delivery, `${reason} on attempt ${message.receiveCount}, the last`);
    }

    // Retry: the queue hands the message out again when this timeout ends, never before a Retry-After the endpoint gave.
    const asked = 'response' in outcome ? retryAfterSeconds(outcome.response.headers['retry-after'], nowMs) : undefined;
    const delay = Math.min(
      Math.max(asked ?? 0, backoffSeconds(message.receiveCount, options.retryBaseSeconds, options.retryMaxSeconds, options.random())),
      MAX_VISIBILITY_SECONDS
    );
    // What the endpoint asked for is kept with the subscription too, so that it holds even if this message is
    // dropped and another is built: nothing is sent to the subscription before that time.
    if (asked !== undefined && asked > 0) {
      await store.change(delivery.subscriptionKey, () => ({ retryNotBefore: new Date(nowMs + asked * 1000).toISOString() }));
    }
    await queue.changeVisibility(message.receiptHandle, delay);
    log(`Delivery of ${delivery.messageId} failed (${reason}); attempt ${message.receiveCount + 1} in ${delay}s.`);
    return 'retry-scheduled';
  };

  const deliver = async (waitSeconds = 0, signal?: AbortSignal): Promise<ReadonlyArray<DeliveryResult>> => {
    const messages = await queue.receive({
      maxMessages: 10,
      waitSeconds,
      visibilityTimeoutSeconds: Math.ceil(options.requestTimeoutMs / 1000) + IN_FLIGHT_MARGIN_SECONDS,
      ...(signal && { signal })
    });
    // One receive can hold several messages of a subscription, in order. Those are attempted one after another.
    // Different subscriptions do not wait for each other.
    const groups = messages.reduce(
      (byGroup, message) => byGroup.set(message.groupId, [...(byGroup.get(message.groupId) ?? []), message]),
      new Map<string, ReadonlyArray<QueueMessage>>()
    );
    const inTurn = async (group: ReadonlyArray<QueueMessage>): Promise<ReadonlyArray<DeliveryResult>> => {
      const results: DeliveryResult[] = [];
      for (const message of group) {
        // Told to stop: a message not yet attempted is given back to the queue, visible at once, and nothing is sent.
        if (signal?.aborted) {
          await queue.changeVisibility(message.receiptHandle, 0);
          results.push('left-for-later');
        } else {
          results.push(await attempt(message));
        }
      }
      return results;
    };
    return (await Promise.all([...groups.values()].map(inTurn))).flat();
  };

  const run = async (signal: AbortSignal, onError?: (err: unknown) => void): Promise<void> => {
    /**
     * One pass after another until told to stop. After a pass that failed, the next one skips publishing and goes
     * straight to the queue's long poll, so a failure is followed by the queue's own wait and not by another try at
     * once. `failed` is the loop's one piece of state.
     */
    const pass = async (failed: boolean): Promise<boolean> => {
      try {
        if (!failed) await publish(signal);
        if (!signal.aborted) await deliver(options.pollSeconds, signal);
        return false;
      } catch (err) {
        if (signal.aborted) return false;
        log(`Subscription delivery pass failed: ${err instanceof Error ? err.message : String(err)}`);
        onError?.(err);
        return true;
      }
    };
    for (let failed = false; !signal.aborted; ) failed = await pass(failed);
  };

  return { recover, publish, deliver, run };
};
