/**
 * Puts the parts of EntityEvent subscriptions (RCP-49) together for the server: the store on the server's data
 * access layer, the rules, the routes, the delivery queue and its dead-letter queue, and the delivery worker.
 */

import { setTimeout as pause } from 'node:timers/promises';
import type { Router } from 'express';
import type { AuthTokenConfig } from '../auth/config.js';
import type { SubscriptionSettings } from '../config.js';
import type { DataAccessLayer, ResourceContext } from '../db/data-access.js';
import { type AddressPolicy, type Resolver, systemResolver } from './address-check.js';
import { type DeliveryWorker, createDeliveryWorker } from './delivery-worker.js';
import { createEventReader } from './events.js';
import { type Poster, createPoster } from './http-poster.js';
import { createLocalQueue } from './local-queue.js';
import type { DeliveryQueue } from './queue.js';
import { createSubscriptionRouter } from './router.js';
import { type SubscriptionService, createSubscriptionService } from './service.js';
import { createSqsQueue, createSqsSender } from './sqs-queue.js';
import { type SubscriptionStore, createDalSubscriptionStore } from './store.js';

export interface SubscriptionsOptions {
  readonly dal: DataAccessLayer;
  /** The resource context of the EntityEvent Resource, with `EventTypes` among its fields. */
  readonly eventContext: ResourceContext;
  readonly settings: SubscriptionSettings;
  readonly auth: AuthTokenConfig;
  readonly baseUrlOverride: string | undefined;
  /** The Data Dictionary version of the metadata, for the `@reso.context` of a delivery. */
  readonly metadataVersion: string;
  /** For tests: the clock, the resolver, the sender and the queues, in place of the real ones. */
  readonly now?: () => number;
  readonly resolve?: Resolver;
  readonly post?: Poster;
  readonly queue?: DeliveryQueue;
  readonly deadLetter?: DeliveryQueue;
}

export interface Subscriptions {
  readonly router: Router;
  readonly service: SubscriptionService;
  readonly store: SubscriptionStore;
  readonly worker: DeliveryWorker;
  readonly queue: DeliveryQueue;
  readonly deadLetter: DeliveryQueue;
  /** Starts the delivery loop. It runs until `stop` is called. */
  readonly start: () => void;
  readonly stop: () => void;
}

/** How long the delivery loop rests after a pass that failed, for example when the queue cannot be reached. */
const REST_AFTER_ERROR_SECONDS = 5;

export const createSubscriptions = async (options: SubscriptionsOptions): Promise<Subscriptions> => {
  const { settings } = options;
  const now = options.now ?? Date.now;
  const addressPolicy: AddressPolicy = { resolve: options.resolve ?? systemResolver, testOnlyOrigins: settings.testCallbackOrigins };
  const post = options.post ?? createPoster(addressPolicy);
  const resoContext = `urn:reso:metadata:${options.metadataVersion}:resource:entityevent`;

  const sqs =
    settings.queue === 'sqs' && options.queue === undefined
      ? await createSqsSender({ region: settings.sqsRegion, ...(settings.sqsEndpoint !== undefined && { endpoint: settings.sqsEndpoint }) })
      : undefined;
  const queue = options.queue ?? (sqs ? createSqsQueue(sqs.send, settings.sqsQueueUrl ?? '') : createLocalQueue({ now }));
  const deadLetter =
    options.deadLetter ?? (sqs ? createSqsQueue(sqs.send, settings.sqsDeadLetterQueueUrl ?? '') : createLocalQueue({ now }));

  const store = createDalSubscriptionStore(options.dal);
  const events = createEventReader(options.dal, options.eventContext);
  const service = createSubscriptionService({
    store,
    events,
    addressPolicy,
    post,
    now,
    callbackCredentials: settings.callbackCredentials,
    secretOverlapSeconds: settings.secretOverlapSeconds,
    requestTimeoutMs: settings.requestTimeoutMs,
    resoContext
  });
  const worker = createDeliveryWorker({
    store,
    events,
    queue,
    deadLetter,
    post,
    now,
    random: Math.random,
    callbackCredentials: settings.callbackCredentials,
    resoContext,
    batchSize: settings.batchSize,
    maxAttempts: settings.maxAttempts,
    retryBaseSeconds: settings.retryBaseSeconds,
    retryMaxSeconds: settings.retryMaxSeconds,
    requestTimeoutMs: settings.requestTimeoutMs,
    log: line => console.log(line)
  });

  const controller = new AbortController();
  /**
   * A pass that failed, for example because the queue cannot be reached, is followed by a pause so the loop does not
   * spin. This is the loop's own rest and schedules no delivery: retries are scheduled by the queue's visibility
   * timeout (see delivery-worker.ts).
   */
  const rest = async (): Promise<void> => void (await pause(REST_AFTER_ERROR_SECONDS * 1000));

  return {
    router: createSubscriptionRouter(service, options.auth, options.baseUrlOverride),
    service,
    store,
    worker,
    queue,
    deadLetter,
    start: () => {
      void worker.run(controller.signal, rest);
    },
    stop: () => {
      controller.abort();
      sqs?.close();
    }
  };
};
