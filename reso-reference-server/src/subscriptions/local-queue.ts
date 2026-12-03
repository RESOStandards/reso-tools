/**
 * An in-memory FIFO queue with the semantics of `DeliveryQueue`, for a server that runs without a queue service and
 * for tests. Time comes from an injected clock, so a test moves time forward instead of waiting.
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { type DeliveryQueue, MAX_VISIBILITY_SECONDS, type QueueMessage, type ReceiveOptions, type SendOptions } from './queue.js';

interface Stored {
  readonly id: string;
  readonly body: string;
  readonly groupId: string;
  readonly deduplicationId: string;
  readonly order: number;
  readonly receiveCount: number;
  /** Milliseconds since the epoch at which the message is visible again. */
  readonly visibleAt: number;
  readonly receiptHandle: string | undefined;
}

export interface LocalQueueOptions {
  /** The clock, in milliseconds since the epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * How the queue waits during a long poll (`waitSeconds` above zero) when no message is visible. This is the queue's
   * own long poll, as Amazon SQS has: it bounds how often an idle worker asks, and no retry is scheduled with it.
   */
  readonly idle?: (milliseconds: number) => Promise<void>;
}

export interface LocalQueue extends DeliveryQueue {
  /** Every message still in the queue, visible or not, in send order. For tests and diagnosis. */
  readonly peek: () => ReadonlyArray<{
    readonly id: string;
    readonly body: string;
    readonly groupId: string;
    readonly receiveCount: number;
  }>;
}

/** How often a long poll looks again while it waits. */
const LONG_POLL_STEP_MS = 250;

export const createLocalQueue = (options: LocalQueueOptions = {}): LocalQueue => {
  const now = options.now ?? Date.now;
  const idle = options.idle ?? (async (milliseconds: number): Promise<void> => void (await pause(milliseconds)));
  // Queue state lives in this closure and is replaced, never mutated in place.
  let messages: ReadonlyArray<Stored> = [];
  let sent = 0;

  /**
   * The messages a receive may be given, in send order: those of every group that has no message in flight or waiting
   * for its retry. A group with a hidden message is held back whole, so nothing of it overtakes that message.
   */
  const receivable = (at: number): ReadonlyArray<Stored> => {
    const heldBack = new Set(messages.filter(message => message.visibleAt > at).map(message => message.groupId));
    return messages.filter(message => !heldBack.has(message.groupId)).sort((a, b) => a.order - b.order);
  };

  const take = (options_: ReceiveOptions): ReadonlyArray<QueueMessage> => {
    const at = now();
    const chosen = receivable(at).slice(0, options_.maxMessages);
    const hidden = Math.min(options_.visibilityTimeoutSeconds, MAX_VISIBILITY_SECONDS) * 1000;
    const received = new Map(
      chosen.map(message => [
        message.id,
        { ...message, receiveCount: message.receiveCount + 1, visibleAt: at + hidden, receiptHandle: randomUUID() }
      ])
    );
    messages = messages.map(message => received.get(message.id) ?? message);
    return [...received.values()].map(message => ({
      id: message.id,
      receiptHandle: message.receiptHandle,
      body: message.body,
      groupId: message.groupId,
      receiveCount: message.receiveCount
    }));
  };

  const send = async (body: string, sendOptions: SendOptions): Promise<void> => {
    if (messages.some(message => message.deduplicationId === sendOptions.deduplicationId)) return;
    sent += 1;
    messages = [
      ...messages,
      {
        id: randomUUID(),
        body,
        groupId: sendOptions.groupId,
        deduplicationId: sendOptions.deduplicationId,
        order: sent,
        receiveCount: 0,
        visibleAt: 0,
        receiptHandle: undefined
      }
    ];
  };

  const receive = async (receiveOptions: ReceiveOptions): Promise<ReadonlyArray<QueueMessage>> => {
    const deadline = now() + receiveOptions.waitSeconds * 1000;
    const poll = async (): Promise<ReadonlyArray<QueueMessage>> => {
      const found = take(receiveOptions);
      if (found.length > 0 || now() >= deadline) return found;
      await idle(Math.min(LONG_POLL_STEP_MS, deadline - now()));
      return poll();
    };
    return poll();
  };

  const remove = async (receiptHandle: string): Promise<void> => {
    messages = messages.filter(message => message.receiptHandle !== receiptHandle);
  };

  const changeVisibility = async (receiptHandle: string, seconds: number): Promise<void> => {
    const visibleAt = now() + Math.min(Math.max(seconds, 0), MAX_VISIBILITY_SECONDS) * 1000;
    messages = messages.map(message => (message.receiptHandle === receiptHandle ? { ...message, visibleAt } : message));
  };

  return {
    send,
    receive,
    delete: remove,
    changeVisibility,
    peek: () => messages.map(({ id, body, groupId, receiveCount }) => ({ id, body, groupId, receiveCount }))
  };
};
