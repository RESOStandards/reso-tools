/**
 * An in-memory FIFO queue with the semantics of `DeliveryQueue`, for a server that runs without a queue service and
 * for tests. Time comes from an injected clock, so a test moves time forward instead of waiting.
 *
 * The queue has no timer. A long poll with nothing to hand out waits until something is sent, the queue is woken or
 * the caller's signal aborts, and then answers with what can be handed out at that moment. A message that is waiting
 * for its retry is therefore handed out at the first receive after its time has come, not at the moment it comes: if
 * nothing is sent and nothing wakes the queue, it waits. A deployment that needs retries to go out on time with no
 * other activity uses the SQS queue, whose long poll ends by itself.
 */

import { randomUUID } from 'node:crypto';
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
}

export interface LocalQueue extends DeliveryQueue {
  /** Every message still in the queue, visible or not, in send order. For tests and diagnosis. */
  readonly peek: () => ReadonlyArray<{
    readonly id: string;
    readonly body: string;
    readonly groupId: string;
    readonly receiveCount: number;
  }>;
  /** How many long polls are waiting. For tests. */
  readonly waiting: () => number;
}

/** What the queue holds. One value, replaced whole on every change and never changed in place. */
interface QueueState {
  readonly messages: ReadonlyArray<Stored>;
  readonly sent: number;
  /** The long polls that are waiting, each as the function that ends it. */
  readonly waiters: ReadonlyArray<() => void>;
}

export const createLocalQueue = (options: LocalQueueOptions = {}): LocalQueue => {
  const now = options.now ?? Date.now;
  // The one mutable binding of the queue: its state, scoped to this closure (a queue is state by definition).
  let state: QueueState = { messages: [], sent: 0, waiters: [] };

  /**
   * The messages a receive may be given, in send order: those of every group that has no message in flight or waiting
   * for its retry. A group with a hidden message is held back whole, so nothing of it overtakes that message.
   */
  const receivable = (at: number): ReadonlyArray<Stored> => {
    const heldBack = new Set(state.messages.filter(message => message.visibleAt > at).map(message => message.groupId));
    return state.messages.filter(message => !heldBack.has(message.groupId)).sort((a, b) => a.order - b.order);
  };

  const take = (receiveOptions: ReceiveOptions): ReadonlyArray<QueueMessage> => {
    const at = now();
    const chosen = receivable(at).slice(0, receiveOptions.maxMessages);
    const hidden = Math.min(receiveOptions.visibilityTimeoutSeconds, MAX_VISIBILITY_SECONDS) * 1000;
    const received = new Map(
      chosen.map(message => [
        message.id,
        { ...message, receiveCount: message.receiveCount + 1, visibleAt: at + hidden, receiptHandle: randomUUID() }
      ])
    );
    state = { ...state, messages: state.messages.map(message => received.get(message.id) ?? message) };
    return [...received.values()].map(message => ({
      id: message.id,
      receiptHandle: message.receiptHandle,
      body: message.body,
      groupId: message.groupId,
      receiveCount: message.receiveCount
    }));
  };

  /** Ends every long poll that is waiting. */
  const wake = (): void => {
    const { waiters } = state;
    state = { ...state, waiters: [] };
    for (const end of waiters) end();
  };

  /** Resolves when the queue is woken or the signal aborts, whichever is first. */
  const woken = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>(resolve => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const end = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        state = { ...state, waiters: state.waiters.filter(waiter => waiter !== end) };
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      state = { ...state, waiters: [...state.waiters, end] };
    });

  const send = async (body: string, sendOptions: SendOptions): Promise<void> => {
    if (state.messages.some(message => message.deduplicationId === sendOptions.deduplicationId)) return;
    const order = state.sent + 1;
    state = {
      ...state,
      sent: order,
      messages: [
        ...state.messages,
        {
          id: randomUUID(),
          body,
          groupId: sendOptions.groupId,
          deduplicationId: sendOptions.deduplicationId,
          order,
          receiveCount: 0,
          visibleAt: 0,
          receiptHandle: undefined
        }
      ]
    };
    wake();
  };

  const receive = async (receiveOptions: ReceiveOptions): Promise<ReadonlyArray<QueueMessage>> => {
    const found = take(receiveOptions);
    if (found.length > 0 || receiveOptions.waitSeconds <= 0) return found;
    await woken(receiveOptions.signal);
    return take(receiveOptions);
  };

  const remove = async (receiptHandle: string): Promise<void> => {
    state = { ...state, messages: state.messages.filter(message => message.receiptHandle !== receiptHandle) };
  };

  const changeVisibility = async (receiptHandle: string, seconds: number): Promise<void> => {
    const visibleAt = now() + Math.min(Math.max(seconds, 0), MAX_VISIBILITY_SECONDS) * 1000;
    state = {
      ...state,
      messages: state.messages.map(message => (message.receiptHandle === receiptHandle ? { ...message, visibleAt } : message))
    };
  };

  return {
    send,
    receive,
    delete: remove,
    changeVisibility,
    wake,
    peek: () => state.messages.map(({ id, body, groupId, receiveCount }) => ({ id, body, groupId, receiveCount })),
    waiting: () => state.waiters.length
  };
};
