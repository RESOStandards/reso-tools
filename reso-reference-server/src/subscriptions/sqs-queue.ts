/**
 * `DeliveryQueue` on Amazon SQS FIFO queues, or on a container that speaks the same protocol (ElasticMQ, LocalStack).
 *
 * The queue has to be a FIFO queue: `MessageGroupId` is the subscription, which gives the order per subscription and
 * holds back only the group whose message is in flight. Retries are scheduled with `ChangeMessageVisibility`.
 *
 * The client is passed in as the four operations this module needs, so the module has no import of the SDK and a
 * test can supply its own. `createSqsClient` builds them from `@aws-sdk/client-sqs`, loaded only when asked for.
 */

import { type DeliveryQueue, MAX_VISIBILITY_SECONDS, type QueueMessage, type ReceiveOptions, type SendOptions } from './queue.js';

export interface SqsSendInput {
  readonly QueueUrl: string;
  readonly MessageBody: string;
  readonly MessageGroupId: string;
  readonly MessageDeduplicationId: string;
}

export interface SqsReceiveInput {
  readonly QueueUrl: string;
  readonly MaxNumberOfMessages: number;
  readonly WaitTimeSeconds: number;
  readonly VisibilityTimeout: number;
  readonly MessageSystemAttributeNames: ReadonlyArray<'ApproximateReceiveCount' | 'MessageGroupId'>;
}

export interface SqsReceivedMessage {
  readonly MessageId?: string;
  readonly ReceiptHandle?: string;
  readonly Body?: string;
  readonly Attributes?: Readonly<Record<string, string>>;
}

export interface SqsDeleteInput {
  readonly QueueUrl: string;
  readonly ReceiptHandle: string;
}

export interface SqsVisibilityInput extends SqsDeleteInput {
  readonly VisibilityTimeout: number;
}

/** The four SQS operations used. */
export interface SqsClient {
  readonly sendMessage: (input: SqsSendInput) => Promise<void>;
  readonly receiveMessage: (input: SqsReceiveInput, signal?: AbortSignal) => Promise<ReadonlyArray<SqsReceivedMessage>>;
  readonly deleteMessage: (input: SqsDeleteInput) => Promise<void>;
  readonly changeMessageVisibility: (input: SqsVisibilityInput) => Promise<void>;
}

/** SQS allows a long poll of at most 20 seconds and at most 10 messages per receive. */
const MAX_WAIT_SECONDS = 20;
const MAX_RECEIVE = 10;

export const createSqsQueue = (client: SqsClient, queueUrl: string): DeliveryQueue => ({
  send: (body: string, options: SendOptions): Promise<void> =>
    client.sendMessage({
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageGroupId: options.groupId,
      MessageDeduplicationId: options.deduplicationId
    }),

  receive: async (options: ReceiveOptions): Promise<ReadonlyArray<QueueMessage>> => {
    const messages = await client.receiveMessage(
      {
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.min(Math.max(options.maxMessages, 1), MAX_RECEIVE),
        WaitTimeSeconds: Math.min(Math.max(options.waitSeconds, 0), MAX_WAIT_SECONDS),
        VisibilityTimeout: Math.min(options.visibilityTimeoutSeconds, MAX_VISIBILITY_SECONDS),
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId']
      },
      options.signal
    );
    return messages.flatMap(message =>
      message.MessageId !== undefined && message.ReceiptHandle !== undefined && message.Body !== undefined
        ? [
            {
              id: message.MessageId,
              receiptHandle: message.ReceiptHandle,
              body: message.Body,
              groupId: message.Attributes?.MessageGroupId ?? '',
              receiveCount: Number(message.Attributes?.ApproximateReceiveCount ?? '1')
            }
          ]
        : []
    );
  },

  delete: (receiptHandle: string): Promise<void> => client.deleteMessage({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }),

  changeVisibility: (receiptHandle: string, seconds: number): Promise<void> =>
    client.changeMessageVisibility({
      QueueUrl: queueUrl,
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: Math.min(Math.max(Math.round(seconds), 0), MAX_VISIBILITY_SECONDS)
    }),

  // An SQS long poll ends by itself after its wait, so there is nothing to wake.
  wake: (): void => undefined
});

export interface SqsConnection {
  readonly region: string;
  /**
   * The endpoint of a local SQS-compatible container. When set, fixed placeholder credentials are used, so nothing is
   * read from the machine's AWS configuration and no AWS account is involved.
   */
  readonly endpoint?: string;
}

/** Builds an `SqsClient` from `@aws-sdk/client-sqs`. The SDK is imported here and nowhere else. */
export const createSqsClient = async (connection: SqsConnection): Promise<{ readonly client: SqsClient; readonly close: () => void }> => {
  const sdk = await import('@aws-sdk/client-sqs');
  const sqs = new sdk.SQSClient({
    region: connection.region,
    ...(connection.endpoint !== undefined && {
      endpoint: connection.endpoint,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' }
    })
  });
  const client: SqsClient = {
    sendMessage: async input => {
      await sqs.send(new sdk.SendMessageCommand(input));
    },
    receiveMessage: async (input, signal) => {
      const output = await sqs.send(
        new sdk.ReceiveMessageCommand({ ...input, MessageSystemAttributeNames: [...input.MessageSystemAttributeNames] }),
        signal ? { abortSignal: signal } : {}
      );
      return output.Messages ?? [];
    },
    deleteMessage: async input => {
      await sqs.send(new sdk.DeleteMessageCommand(input));
    },
    changeMessageVisibility: async input => {
      await sqs.send(new sdk.ChangeMessageVisibilityCommand(input));
    }
  };
  return { client, close: () => sqs.destroy() };
};
