/**
 * The delivery queue contract (queue.ts), on both implementations: the local queue with a clock the test moves, and
 * the SQS queue with a client the test supplies. An SQS-compatible container is exercised by
 * subscription-sqs.integration.test.ts when SQS_ENDPOINT is set.
 */

import { describe, expect, it } from 'vitest';
import { createLocalQueue } from '../src/subscriptions/local-queue.js';
import { MAX_VISIBILITY_SECONDS, type ReceiveOptions } from '../src/subscriptions/queue.js';
import { type SqsClient, type SqsReceivedMessage, createSqsQueue } from '../src/subscriptions/sqs-queue.js';

const clock = (start = 1_796_313_600_000): { readonly now: () => number; readonly advance: (seconds: number) => void } => {
  let at = start;
  return {
    now: () => at,
    advance: seconds => {
      at += seconds * 1000;
    }
  };
};

const once: ReceiveOptions = { maxMessages: 10, waitSeconds: 0, visibilityTimeoutSeconds: 30 };

describe('the local queue', () => {
  it('hands out the messages of a group in the order they were sent', async () => {
    const queue = createLocalQueue({ now: clock().now });
    await queue.send('first', { groupId: 'a', deduplicationId: '1' });
    await queue.send('second', { groupId: 'a', deduplicationId: '2' });
    await queue.send('third', { groupId: 'a', deduplicationId: '3' });
    // One receive can return several messages of a group, as an SQS FIFO queue does, always in order.
    expect((await queue.receive(once)).map(message => message.body)).toEqual(['first', 'second', 'third']);
  });

  it('gives no other receive a message of a group while one of its messages is in flight', async () => {
    const queue = createLocalQueue({ now: clock().now });
    await queue.send('first', { groupId: 'a', deduplicationId: '1' });
    await queue.send('second', { groupId: 'a', deduplicationId: '2' });

    const [first] = await queue.receive({ ...once, maxMessages: 1 });
    expect(first.body).toBe('first');
    // The second waits while the first is in flight.
    expect(await queue.receive(once)).toEqual([]);

    await queue.delete(first.receiptHandle);
    const [second] = await queue.receive(once);
    expect(second.body).toBe('second');
  });

  it('holds back only the group whose message is in flight', async () => {
    const queue = createLocalQueue({ now: clock().now });
    await queue.send('a1', { groupId: 'a', deduplicationId: 'a1' });
    await queue.send('a2', { groupId: 'a', deduplicationId: 'a2' });
    await queue.send('b1', { groupId: 'b', deduplicationId: 'b1' });

    expect((await queue.receive({ ...once, maxMessages: 1 })).map(message => message.body)).toEqual(['a1']);
    expect((await queue.receive(once)).map(message => message.body)).toEqual(['b1']);
  });

  it('makes a message visible again when its visibility timeout ends, and counts the receipts', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });

    const [first] = await queue.receive(once);
    expect(first.receiveCount).toBe(1);
    time.advance(29);
    expect(await queue.receive(once)).toEqual([]);
    time.advance(1);
    const [again] = await queue.receive(once);
    expect(again.receiveCount).toBe(2);
    expect(again.id).toBe(first.id);
  });

  it('schedules a retry with changeVisibility: not before the delay, and then at once', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    const [first] = await queue.receive(once);

    await queue.changeVisibility(first.receiptHandle, 60);
    time.advance(59);
    expect(await queue.receive(once)).toEqual([]);
    time.advance(1);
    expect((await queue.receive(once)).map(message => message.body)).toEqual(['m']);
  });

  it('keeps a later message of the group behind one that is waiting for its retry', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('first', { groupId: 'a', deduplicationId: '1' });
    await queue.send('second', { groupId: 'a', deduplicationId: '2' });
    const [first] = await queue.receive({ ...once, maxMessages: 1 });
    await queue.changeVisibility(first.receiptHandle, 600);

    time.advance(599);
    expect(await queue.receive(once)).toEqual([]);
  });

  it('caps a visibility timeout at twelve hours, as SQS does', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    const [first] = await queue.receive(once);
    await queue.changeVisibility(first.receiptHandle, MAX_VISIBILITY_SECONDS * 10);
    time.advance(MAX_VISIBILITY_SECONDS);
    expect(await queue.receive(once)).toHaveLength(1);
  });

  it('does not queue a message twice for the same deduplication id', async () => {
    const queue = createLocalQueue({ now: clock().now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'same' });
    await queue.send('m', { groupId: 'a', deduplicationId: 'same' });
    expect(queue.peek()).toHaveLength(1);
  });

  it('removes a deleted message for good', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    const [first] = await queue.receive(once);
    await queue.delete(first.receiptHandle);
    time.advance(3600);
    expect(await queue.receive(once)).toEqual([]);
    expect(queue.peek()).toEqual([]);
  });

  it('answers a long poll at once when a message can be handed out', async () => {
    const queue = createLocalQueue({ now: clock().now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    expect((await queue.receive({ ...once, waitSeconds: 20 })).map(message => message.body)).toEqual(['m']);
    expect(queue.waiting()).toBe(0);
  });

  it('holds a long poll open until something is sent, with no timer', async () => {
    const queue = createLocalQueue({ now: clock().now });
    const settled: string[] = [];
    const waiting = queue.receive({ ...once, waitSeconds: 20 }).then(messages => {
      settled.push('answered');
      return messages;
    });
    // Nothing has been sent: the receive is still open, however long the event loop runs.
    await new Promise<void>(done => setImmediate(done));
    expect(settled).toEqual([]);
    expect(queue.waiting()).toBe(1);

    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    expect((await waiting).map(message => message.body)).toEqual(['m']);
    expect(queue.waiting()).toBe(0);
  });

  it('ends a long poll when the queue is woken, with whatever can be handed out then', async () => {
    const time = clock();
    const queue = createLocalQueue({ now: time.now });
    await queue.send('m', { groupId: 'a', deduplicationId: 'm' });
    const [first] = await queue.receive(once);
    await queue.changeVisibility(first.receiptHandle, 60);

    // Woken before the retry is due: nothing to hand out.
    const early = queue.receive({ ...once, waitSeconds: 20 });
    queue.wake();
    expect(await early).toEqual([]);

    // Woken after it is due: the message is handed out.
    const late = queue.receive({ ...once, waitSeconds: 20 });
    time.advance(60);
    queue.wake();
    expect((await late).map(message => message.body)).toEqual(['m']);
  });

  it('ends a long poll when the signal aborts, and does not wait at all for a signal that already has', async () => {
    const queue = createLocalQueue({ now: clock().now });
    const controller = new AbortController();
    const waiting = queue.receive({ ...once, waitSeconds: 20, signal: controller.signal });
    controller.abort();
    expect(await waiting).toEqual([]);
    expect(queue.waiting()).toBe(0);
    expect(await queue.receive({ ...once, waitSeconds: 20, signal: controller.signal })).toEqual([]);
  });
});

describe('the SQS queue', () => {
  const URL_OF_QUEUE = 'http://localhost:9324/000000000000/deliveries.fifo';
  type Call = { readonly operation: keyof SqsClient; readonly input: Readonly<Record<string, unknown>>; readonly signal?: AbortSignal };
  const recording = (
    received: ReadonlyArray<SqsReceivedMessage> = []
  ): { readonly calls: Call[]; readonly queue: ReturnType<typeof createSqsQueue> } => {
    const calls: Call[] = [];
    const client: SqsClient = {
      sendMessage: async input => {
        calls.push({ operation: 'sendMessage', input: { ...input } });
      },
      receiveMessage: async (input, signal) => {
        calls.push({ operation: 'receiveMessage', input: { ...input }, ...(signal && { signal }) });
        return received;
      },
      deleteMessage: async input => {
        calls.push({ operation: 'deleteMessage', input: { ...input } });
      },
      changeMessageVisibility: async input => {
        calls.push({ operation: 'changeMessageVisibility', input: { ...input } });
      }
    };
    return { calls, queue: createSqsQueue(client, URL_OF_QUEUE) };
  };

  it('sends with the subscription as the message group and the message id as the deduplication id', async () => {
    const { calls, queue } = recording();
    await queue.send('{"x":1}', { groupId: 'sub-1', deduplicationId: 'msg_sub-1_4_9' });
    expect(calls).toEqual([
      {
        operation: 'sendMessage',
        input: { QueueUrl: URL_OF_QUEUE, MessageBody: '{"x":1}', MessageGroupId: 'sub-1', MessageDeduplicationId: 'msg_sub-1_4_9' }
      }
    ]);
  });

  it('receives with a long poll and a visibility timeout, and reads the group and the receive count', async () => {
    const { calls, queue } = recording([
      { MessageId: 'm1', ReceiptHandle: 'r1', Body: 'body', Attributes: { ApproximateReceiveCount: '3', MessageGroupId: 'sub-1' } }
    ]);
    const controller = new AbortController();
    const received = await queue.receive({ maxMessages: 50, waitSeconds: 60, visibilityTimeoutSeconds: 45, signal: controller.signal });
    expect(received).toEqual([{ id: 'm1', receiptHandle: 'r1', body: 'body', groupId: 'sub-1', receiveCount: 3 }]);
    // SQS limits: ten messages, a twenty-second wait.
    expect(calls[0].input).toMatchObject({ MaxNumberOfMessages: 10, WaitTimeSeconds: 20, VisibilityTimeout: 45 });
    expect(calls[0].input.MessageSystemAttributeNames).toEqual(['ApproximateReceiveCount', 'MessageGroupId']);
    // The caller's signal reaches the request, so a long poll can be ended.
    expect(calls[0].signal).toBe(controller.signal);
  });

  it('leaves out a message that has no id, receipt handle or body', async () => {
    const { queue } = recording([{ MessageId: 'm1' }]);
    expect(await queue.receive({ maxMessages: 1, waitSeconds: 0, visibilityTimeoutSeconds: 30 })).toEqual([]);
  });

  it('schedules a retry with ChangeMessageVisibility, capped at twelve hours', async () => {
    const { calls, queue } = recording();
    await queue.changeVisibility('r1', 90.4);
    await queue.changeVisibility('r1', 999_999);
    expect(calls.map(call => call.input.VisibilityTimeout)).toEqual([90, MAX_VISIBILITY_SECONDS]);
    expect(calls[0].operation).toBe('changeMessageVisibility');
  });

  it('deletes by receipt handle', async () => {
    const { calls, queue } = recording();
    await queue.delete('r1');
    expect(calls).toEqual([{ operation: 'deleteMessage', input: { QueueUrl: URL_OF_QUEUE, ReceiptHandle: 'r1' } }]);
  });

  it('has nothing to wake: its long poll ends by itself', () => {
    const { calls, queue } = recording();
    queue.wake();
    expect(calls).toEqual([]);
  });
});
