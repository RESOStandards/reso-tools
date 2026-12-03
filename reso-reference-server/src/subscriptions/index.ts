/**
 * Puts the parts of EntityEvent subscriptions (RCP-49) together for the server: the store on the server's data
 * access layer, the rules, the routes, the delivery queue and its dead-letter queue, the key that protects signing
 * secrets and the delivery worker.
 */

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
import { type KeyProvider, createEnvironmentKeyProvider, createSecretCipher, defaultKeyId, parseKey } from './secret-cipher.js';
import { type SubscriptionService, createSubscriptionService } from './service.js';
import { createSqsClient, createSqsQueue } from './sqs-queue.js';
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
  /**
   * The keys that protect signing secrets, in place of the key from the settings: for a deployment that keeps its
   * keys in a key management service (`createKmsKeyProvider`).
   */
  readonly keyProvider?: KeyProvider;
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
  /** Whether the server has a key to protect signing secrets with. Without one it accepts no push subscription. */
  readonly protectsSecrets: boolean;
  /** Tells the delivery loop there is new work: an event was written. */
  readonly notify: () => void;
  /** Starts the delivery loop. It runs until `stop` is called. */
  readonly start: () => void;
  /** Stops the delivery loop. Resolves when the pass that was running has ended. */
  readonly stop: () => Promise<void>;
}

/** The key provider the settings describe, or undefined when they name no key. */
const keyProviderFromSettings = (settings: SubscriptionSettings): KeyProvider | undefined => {
  if (settings.secretKey === undefined) return undefined;
  const key = parseKey(settings.secretKey, 'SUBSCRIPTION_SECRET_KEY');
  return createEnvironmentKeyProvider({
    current: { id: settings.secretKeyId ?? defaultKeyId(key), key },
    previous: Object.fromEntries(
      Object.entries(settings.previousSecretKeys).map(([id, value]) => [id, parseKey(value, `SUBSCRIPTION_SECRET_PREVIOUS_KEYS["${id}"]`)])
    )
  });
};

export const createSubscriptions = async (options: SubscriptionsOptions): Promise<Subscriptions> => {
  const { settings } = options;
  const now = options.now ?? Date.now;
  const addressPolicy: AddressPolicy = { resolve: options.resolve ?? systemResolver, testOnlyOrigins: settings.testCallbackOrigins };
  const post = options.post ?? createPoster(addressPolicy);
  const resoContext = `urn:reso:metadata:${options.metadataVersion}:resource:entityevent`;
  const keys = options.keyProvider ?? keyProviderFromSettings(settings);
  const cipher = keys ? createSecretCipher(keys) : undefined;

  const sqs =
    settings.queue === 'sqs' && options.queue === undefined
      ? await createSqsClient({ region: settings.sqsRegion, ...(settings.sqsEndpoint !== undefined && { endpoint: settings.sqsEndpoint }) })
      : undefined;
  const queue = options.queue ?? (sqs ? createSqsQueue(sqs.client, settings.sqsQueueUrl ?? '') : createLocalQueue({ now }));
  const deadLetter =
    options.deadLetter ?? (sqs ? createSqsQueue(sqs.client, settings.sqsDeadLetterQueueUrl ?? '') : createLocalQueue({ now }));

  const store = createDalSubscriptionStore(options.dal);
  const events = createEventReader(options.dal, options.eventContext);
  const service = createSubscriptionService({
    store,
    events,
    addressPolicy,
    post,
    now,
    cipher,
    secretOverlapSeconds: settings.secretOverlapSeconds,
    requestTimeoutMs: settings.requestTimeoutMs,
    resoContext,
    // A subscription that was started, moved or changed may have something to send now.
    onChange: () => queue.wake()
  });
  const worker = createDeliveryWorker({
    store,
    events,
    queue,
    deadLetter,
    post,
    cipher,
    now,
    random: Math.random,
    resoContext,
    batchSize: settings.batchSize,
    maxAttempts: settings.maxAttempts,
    retryBaseSeconds: settings.retryBaseSeconds,
    retryMaxSeconds: settings.retryMaxSeconds,
    requestTimeoutMs: settings.requestTimeoutMs,
    pollSeconds: settings.pollSeconds,
    log: line => console.log(line)
  });

  const controller = new AbortController();
  // The running loop, once started: `stop` waits for it.
  const running: Array<Promise<void>> = [];

  return {
    router: createSubscriptionRouter(service, options.auth, options.baseUrlOverride),
    service,
    store,
    worker,
    queue,
    deadLetter,
    protectsSecrets: cipher !== undefined,
    notify: () => queue.wake(),
    start: () => {
      if (running.length > 0) return;
      running.push(worker.recover().then(() => worker.run(controller.signal)));
    },
    stop: async () => {
      controller.abort();
      queue.wake();
      await Promise.allSettled(running);
      sqs?.close();
    }
  };
};
