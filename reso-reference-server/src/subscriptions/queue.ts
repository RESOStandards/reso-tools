/**
 * The delivery queue behind push subscriptions (RCP-49, Sections 2.8 and 2.12).
 *
 * The contract is the part of a FIFO queue the delivery worker needs, and it is what makes two rules of the
 * specification hold without any timer in this server:
 *
 * - Order. Messages of one group (one subscription) are handed out in the order they were sent. One receive can
 *   return several messages of a group, in order; while any message of a group is in flight or waiting for its retry,
 *   no other receive is given a message of that group. A failing endpoint holds back only its own group. (This is how
 *   an Amazon SQS FIFO queue behaves, and the local queue does the same.)
 * - Retry. A message that is received and not deleted becomes visible again when its visibility timeout ends. The
 *   worker schedules a retry by setting that timeout (`changeVisibility`), never by waiting itself.
 *
 * Two implementations: `createLocalQueue` (in memory) and `createSqsQueue` (Amazon SQS, or a compatible local
 * container).
 */

export interface QueueMessage {
  /** The queue's identifier of the message. */
  readonly id: string;
  /** The handle for deleting this receipt or changing its visibility. */
  readonly receiptHandle: string;
  readonly body: string;
  /** The group the message belongs to: the subscription key. */
  readonly groupId: string;
  /** How many times the message has been received, this receipt included. */
  readonly receiveCount: number;
}

export interface SendOptions {
  readonly groupId: string;
  /** A message sent again with the same value within the queue's deduplication window is not queued twice. */
  readonly deduplicationId: string;
}

export interface ReceiveOptions {
  readonly maxMessages: number;
  /**
   * Above zero, the receive is a long poll: with nothing to hand out, the queue holds the request open instead of
   * answering at once. How it ends is the queue's own: Amazon SQS answers after at most this many seconds; the local
   * queue, which has no timer, answers when something is sent to it or it is woken. Zero returns at once.
   */
  readonly waitSeconds: number;
  /** How long a received message stays hidden unless it is deleted or its visibility is changed. */
  readonly visibilityTimeoutSeconds: number;
  /** Ends a long poll early, with whatever can be handed out then. */
  readonly signal?: AbortSignal;
}

export interface DeliveryQueue {
  readonly send: (body: string, options: SendOptions) => Promise<void>;
  readonly receive: (options: ReceiveOptions) => Promise<ReadonlyArray<QueueMessage>>;
  readonly delete: (receiptHandle: string) => Promise<void>;
  /** Makes a received message visible again after the given number of seconds: the retry schedule. */
  readonly changeVisibility: (receiptHandle: string, seconds: number) => Promise<void>;
  /**
   * Ends a long poll that is waiting, because there is new work the queue cannot know of: an event was written, or
   * a subscription changed. A queue whose long poll ends by itself has nothing to do here.
   */
  readonly wake: () => void;
}

/** The longest visibility timeout Amazon SQS accepts: 12 hours. Both implementations hold to it. */
export const MAX_VISIBILITY_SECONDS = 12 * 60 * 60;
