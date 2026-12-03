/**
 * `DeliveryQueue` on Amazon SQS FIFO queues, or on a container that speaks the same protocol (ElasticMQ, LocalStack).
 *
 * The queue has to be a FIFO queue: `MessageGroupId` is the subscription, which gives the order per subscription and
 * holds back only the group whose message is in flight. Retries are scheduled with `ChangeMessageVisibility`.
 *
 * The client is passed in as the one function this module needs, so the module has no import of the SDK and a test
 * can supply its own. `createSqsSender` builds that function from `@aws-sdk/client-sqs`, loaded only when asked for.
 */

import { type DeliveryQueue, MAX_VISIBILITY_SECONDS, type QueueMessage, type ReceiveOptions, type SendOptions } from './queue.js';

/** The four SQS operations used, by name, with the input each takes. */
export type SqsOperation = 'SendMessage' | 'ReceiveMessage' | 'DeleteMessage' | 'ChangeMessageVisibility';

/** Sends one SQS operation and returns its output. */
export type SqsSender = (operation: SqsOperation, input: Readonly<Record<string, unknown>>) => Promise<unknown>;

interface ReceivedSqsMessage {
  readonly MessageId?: string;
  readonly ReceiptHandle?: string;
  readonly Body?: string;
  readonly Attributes?: Readonly<Record<string, string>>;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

const receivedMessages = (output: unknown): ReadonlyArray<ReceivedSqsMessage> =>
  isRecord(output) && Array.isArray(output.Messages) ? (output.Messages as ReadonlyArray<ReceivedSqsMessage>) : [];

/** SQS allows a long poll of at most 20 seconds and at most 10 messages per receive. */
const MAX_WAIT_SECONDS = 20;
const MAX_RECEIVE = 10;

export const createSqsQueue = (send: SqsSender, queueUrl: string): DeliveryQueue => ({
  send: async (body: string, options: SendOptions): Promise<void> => {
    await send('SendMessage', {
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageGroupId: options.groupId,
      MessageDeduplicationId: options.deduplicationId
    });
  },

  receive: async (options: ReceiveOptions): Promise<ReadonlyArray<QueueMessage>> => {
    const output = await send('ReceiveMessage', {
      QueueUrl: queueUrl,
      MaxNumberOfMessages: Math.min(Math.max(options.maxMessages, 1), MAX_RECEIVE),
      WaitTimeSeconds: Math.min(Math.max(options.waitSeconds, 0), MAX_WAIT_SECONDS),
      VisibilityTimeout: Math.min(options.visibilityTimeoutSeconds, MAX_VISIBILITY_SECONDS),
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId']
    });
    return receivedMessages(output).flatMap(message =>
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

  delete: async (receiptHandle: string): Promise<void> => {
    await send('DeleteMessage', { QueueUrl: queueUrl, ReceiptHandle: receiptHandle });
  },

  changeVisibility: async (receiptHandle: string, seconds: number): Promise<void> => {
    await send('ChangeMessageVisibility', {
      QueueUrl: queueUrl,
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: Math.min(Math.max(Math.round(seconds), 0), MAX_VISIBILITY_SECONDS)
    });
  }
});

export interface SqsConnection {
  readonly region: string;
  /**
   * The endpoint of a local SQS-compatible container. When set, fixed placeholder credentials are used, so nothing is
   * read from the machine's AWS configuration and no AWS account is involved.
   */
  readonly endpoint?: string;
}

/** Builds an `SqsSender` from `@aws-sdk/client-sqs`. The SDK is imported here and nowhere else. */
export const createSqsSender = async (connection: SqsConnection): Promise<{ readonly send: SqsSender; readonly close: () => void }> => {
  const sdk = await import('@aws-sdk/client-sqs');
  const client = new sdk.SQSClient({
    region: connection.region,
    ...(connection.endpoint !== undefined && {
      endpoint: connection.endpoint,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' }
    })
  });
  const commands = {
    SendMessage: sdk.SendMessageCommand,
    ReceiveMessage: sdk.ReceiveMessageCommand,
    DeleteMessage: sdk.DeleteMessageCommand,
    ChangeMessageVisibility: sdk.ChangeMessageVisibilityCommand
  } as const;
  const send: SqsSender = async (operation, input) => {
    // The SDK's command inputs are checked by SQS itself; this module builds each of them above.
    const Command = commands[operation] as new (input: never) => InstanceType<typeof sdk.SendMessageCommand>;
    return client.send(new Command(input as never));
  };
  return { send, close: () => client.destroy() };
};
