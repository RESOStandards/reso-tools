/**
 * The SQS delivery queue against a local SQS-compatible container (the ElasticMQ service of docker-compose.yml).
 *
 * These tests run only when SQS_ENDPOINT is set, for example:
 *
 *   docker compose --profile subscriptions up -d elasticmq
 *   SQS_ENDPOINT=http://localhost:9324 npx vitest run tests/subscription-sqs.integration.test.ts
 *
 * They use the container and nothing else: placeholder credentials, no AWS account, no request off this machine.
 * Without SQS_ENDPOINT they are skipped, and subscription-queue.test.ts covers the same module with a supplied sender.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, loadConfig } from '../src/index.js';
import { createDeliveryWorker } from '../src/subscriptions/delivery-worker.js';
import { createEventReader } from '../src/subscriptions/events.js';
import type { DeliveryQueue } from '../src/subscriptions/queue.js';
import { createEnvironmentKeyProvider, createSecretCipher, defaultKeyId, parseKey } from '../src/subscriptions/secret-cipher.js';
import { type SqsClient, createSqsClient, createSqsQueue } from '../src/subscriptions/sqs-queue.js';
import { type Harness, METADATA_PATH, alice, createHarness, defaultSettings, sequencesOf } from './helpers/subscription-harness.js';
import { startReceiver } from './helpers/webhook-receiver.js';

const endpoint = process.env.SQS_ENDPOINT;
const queueUrl = (name: string): string => `${endpoint}/000000000000/${name}`;
const once = { maxMessages: 10, waitSeconds: 0, visibilityTimeoutSeconds: 30 };
const testKey = parseKey(defaultSettings.secretKey ?? '', 'the test key');

describe.skipIf(endpoint === undefined)('the SQS queue on a local container', () => {
  let connection: { readonly client: SqsClient; readonly close: () => void };
  let queue: DeliveryQueue;
  let deadLetter: DeliveryQueue;

  beforeAll(async () => {
    connection = await createSqsClient({ region: 'us-east-1', endpoint: endpoint ?? '' });
    queue = createSqsQueue(connection.client, queueUrl('subscription-deliveries.fifo'));
    deadLetter = createSqsQueue(connection.client, queueUrl('subscription-dead-letters.fifo'));
  });
  afterAll(() => connection?.close());

  /** Takes and deletes whatever an earlier test left, so each test starts with an empty queue. */
  const drain = async (target: DeliveryQueue): Promise<void> => {
    const left = await target.receive(once);
    await Promise.all(left.map(message => target.delete(message.receiptHandle)));
    if (left.length > 0) await drain(target);
  };

  it('keeps the order of a group, holds the group back while a message is in flight, and counts receipts', async () => {
    await drain(queue);
    const group = randomUUID();
    await queue.send('first', { groupId: group, deduplicationId: randomUUID() });
    await queue.send('second', { groupId: group, deduplicationId: randomUUID() });

    const one = { ...once, maxMessages: 1 };
    const [first] = await queue.receive(one);
    expect(first).toMatchObject({ body: 'first', groupId: group, receiveCount: 1 });
    // The group is held back while its first message is in flight.
    expect(await queue.receive(once)).toEqual([]);

    // The retry schedule: visible again at once, and the receipt is counted.
    await queue.changeVisibility(first.receiptHandle, 0);
    const [again] = await queue.receive(one);
    expect(again).toMatchObject({ body: 'first', receiveCount: 2 });

    await queue.delete(again.receiptHandle);
    const [second] = await queue.receive(once);
    expect(second.body).toBe('second');
    await queue.delete(second.receiptHandle);
  });

  it('returns several messages of a group in one receive, in order', async () => {
    await drain(queue);
    const group = randomUUID();
    for (const body of ['first', 'second', 'third']) await queue.send(body, { groupId: group, deduplicationId: randomUUID() });
    const received = await queue.receive(once);
    expect(received.map(message => message.body)).toEqual(['first', 'second', 'third']);
    await Promise.all(received.map(message => queue.delete(message.receiptHandle)));
  });

  it('does not queue a message twice for the same deduplication id', async () => {
    await drain(queue);
    const group = randomUUID();
    const deduplicationId = randomUUID();
    await queue.send('once', { groupId: group, deduplicationId });
    await queue.send('once', { groupId: group, deduplicationId });
    const received = await queue.receive(once);
    expect(received).toHaveLength(1);
    await queue.delete(received[0].receiptHandle);
    expect(await queue.receive(once)).toEqual([]);
  });

  it('keeps a message hidden until the visibility timeout the worker set', async () => {
    await drain(queue);
    await queue.send('later', { groupId: randomUUID(), deduplicationId: randomUUID() });
    const [message] = await queue.receive(once);
    await queue.changeVisibility(message.receiptHandle, 600);
    expect(await queue.receive(once)).toEqual([]);
    await queue.delete(message.receiptHandle);
  });

  describe('with the delivery worker', () => {
    let h: Harness;
    beforeAll(async () => {
      h = await createHarness();
    });
    afterAll(() => h?.close());

    it('delivers through the queue, and dead-letters a message whose endpoint is gone', async () => {
      await drain(queue);
      await drain(deadLetter);
      // A scripted endpoint: it records each delivery and answers with the status the test sets. Nothing is sent anywhere.
      const delivered: Array<{ readonly value: ReadonlyArray<Readonly<Record<string, unknown>>> }> = [];
      const endpoint = { status: 200 };
      const worker = createDeliveryWorker({
        store: h.subscriptions.store,
        events: createEventReader(h.dal, h.eventContext),
        queue,
        deadLetter,
        post: async request => {
          delivered.push(JSON.parse(request.body) as { readonly value: ReadonlyArray<Readonly<Record<string, unknown>>> });
          return { status: endpoint.status, headers: {} };
        },
        now: h.now,
        random: () => 0,
        // The key the harness's settings name, so the worker opens what the service sealed.
        cipher: createSecretCipher(createEnvironmentKeyProvider({ current: { id: defaultKeyId(testKey), key: testKey }, previous: {} })),
        pollSeconds: 1,
        resoContext: 'urn:reso:metadata:2.0:resource:entityevent',
        batchSize: defaultSettings.batchSize,
        maxAttempts: 2,
        retryBaseSeconds: 0,
        retryMaxSeconds: 0,
        requestTimeoutMs: 1000
      });

      const created = await h.subscriptions.service.create(alice, { CallbackUrl: 'https://my.api.com/feeds', EntityEventSequence: 0 });
      if (!created.ok) throw new Error(created.message);
      const key = created.value.subscription.key;
      h.endpointSecrets.unshift(created.value.issuedSecret ?? '');
      await h.subscriptions.service.update(alice, key, { ActiveYN: true });
      await h.addOpenHouse('Canceled');

      expect(await worker.publish()).toBe(1);
      expect(await worker.deliver()).toEqual(['delivered']);
      expect(sequencesOf(delivered[0].value)).toEqual([1]);
      expect((await h.subscriptions.store.get(key))?.sequence).toBe(1);

      endpoint.status = 410;
      await h.addOpenHouse('Canceled');
      expect(await worker.publish()).toBe(1);
      expect(await worker.deliver()).toEqual(['dead-lettered']);
      expect((await h.subscriptions.store.get(key))?.active).toBe(false);
      const dead = await deadLetter.receive(once);
      expect(dead).toHaveLength(1);
      expect(JSON.parse(dead[0].body)).toMatchObject({ subscriptionKey: key, afterSequence: 1, toSequence: 2 });
      await deadLetter.delete(dead[0].receiptHandle);
      expect(await queue.receive(once)).toEqual([]);
    });
  });

  it('runs in the server: an event written over OData reaches a real endpoint through the container, signed', async () => {
    await drain(queue);
    const hook = await startReceiver();
    const dir = await mkdtemp(join(tmpdir(), 'ref-server-sqs-'));
    const { BASE_URL: _viteBaseUrl, ...environment } = process.env;
    process.env = environment;
    const instance = await createApp({
      config: loadConfig({
        dbBackend: 'sqlite',
        sqliteDbPath: join(dir, 'test.db'),
        metadataPath: METADATA_PATH,
        entityEvent: true,
        entityEventSubscriptions: true,
        compactionIntervalMs: 0,
        subscriptions: {
          ...defaultSettings,
          queue: 'sqs',
          sqsEndpoint: endpoint ?? '',
          sqsQueueUrl: queueUrl('subscription-deliveries.fifo'),
          sqsDeadLetterQueueUrl: queueUrl('subscription-dead-letters.fifo'),
          // The server's own loop publishes and delivers.
          runWorker: true,
          testCallbackOrigins: [hook.origin]
        }
      })
    });
    const server = instance.app.listen(0, '127.0.0.1');
    await new Promise<void>(done => server.once('listening', () => done()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, method: string, body: unknown): Promise<Response> =>
      fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    try {
      const created = (await (await post('/EntityEventSubscription', 'POST', { CallbackUrl: hook.url })).json()) as Record<string, unknown>;
      hook.secrets.unshift(String(created.SigningSecret));
      const started = await post(`/EntityEventSubscription('${created.EntityEventSubscriptionKey}')`, 'PATCH', { ActiveYN: true });
      expect(started.status).toBe(200);

      expect((await post('/OpenHouse', 'POST', { OpenHouseStatus: 'Canceled' })).status).toBe(201);
      await vi.waitFor(() => expect(hook.requests.filter(request => !request.challenge)).toHaveLength(1), {
        timeout: 15000,
        interval: 100
      });

      const [delivery] = hook.requests.filter(request => !request.challenge);
      expect(delivery).toMatchObject({ verified: true, status: 200 });
      const body = JSON.parse(delivery.raw) as { readonly value: ReadonlyArray<Record<string, unknown>> };
      expect(body.value.map(event => [event.ResourceName, event.EventTypes])).toEqual([['OpenHouse', ['Canceled']]]);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
      await hook.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});
