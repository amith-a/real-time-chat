import {
  SQSClient as AwsSQSClient,
  ChangeMessageVisibilityCommand,
  SendMessageBatchCommand,
  type SendMessageBatchCommandOutput,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { z } from 'zod';
import { listRoomMembers, listUserConnections } from '../repositories';
import {
  DEFAULT_DYNAMODB_CONCURRENCY,
  DEFAULT_GATEWAY_CONCURRENCY,
  pMapSettled,
} from './concurrency';
import { logger } from './logger';
import { postToConnection } from './management-api';
import type { MessageDeliveryPayload } from './schemas';

export const SQS_MAX_BATCH_SIZE = 10;
export const DEFAULT_RETRY_BASE_DELAY_SECONDS = 10;
export const DEFAULT_RETRY_MAX_DELAY_SECONDS = 300;
export const DEFAULT_SQS_ENQUEUE_MAX_RETRIES = 2;

const messageDeliveryPayloadSchema = z.object({
  action: z.literal('message'),
  roomId: z.string().min(1),
  sequenceNumber: z.number().int().min(1),
  messageId: z.string().min(1),
  senderId: z.string().min(1),
  body: z.string(),
  messageType: z.enum(['TEXT', 'IMAGE', 'FILE']),
  createdAt: z.string().min(1),
  correlationId: z.string().optional(),
});

export const connectionRetryMessageSchema = z.object({
  type: z.literal('connection').optional(),
  connectionId: z.string().min(1),
  userId: z.string().min(1),
  endpoint: z.string().min(1),
  payload: messageDeliveryPayloadSchema,
  roomId: z.string().min(1),
  messageId: z.string().min(1),
  sequenceNumber: z.number().int().min(1),
  failedAt: z.string().min(1),
  reason: z.string().optional(),
  correlationId: z.string().optional(),
});

export const lookupRetryMessageSchema = z.object({
  type: z.literal('lookup'),
  endpoint: z.string().min(1),
  payload: messageDeliveryPayloadSchema,
  roomId: z.string().min(1),
  messageId: z.string().min(1),
  sequenceNumber: z.number().int().min(1),
  excludeConnectionId: z.string().min(1).optional(),
  targetUserIds: z.array(z.string().min(1)).min(1).optional(),
  failedAt: z.string().min(1),
  reason: z.string().optional(),
  correlationId: z.string().optional(),
});

export const fanoutRetryMessageSchema = z.union([
  connectionRetryMessageSchema,
  lookupRetryMessageSchema,
]);

export interface ConnectionFanoutRetryMessage {
  type?: 'connection';
  connectionId: string;
  userId: string;
  endpoint: string;
  payload: MessageDeliveryPayload;
  roomId: string;
  messageId: string;
  sequenceNumber: number;
  failedAt: string;
  reason?: string;
  correlationId?: string;
}

export interface LookupFanoutRetryMessage {
  type: 'lookup';
  endpoint: string;
  payload: MessageDeliveryPayload;
  roomId: string;
  messageId: string;
  sequenceNumber: number;
  excludeConnectionId?: string;
  targetUserIds?: string[];
  failedAt: string;
  reason?: string;
  correlationId?: string;
}

export type FanoutRetryMessage = ConnectionFanoutRetryMessage | LookupFanoutRetryMessage;

export function describeRetryTarget(item: FanoutRetryMessage): string {
  return item.type === 'lookup' ? `lookup:${item.roomId}` : item.connectionId;
}

export interface EnqueueFanoutRetriesResult {
  enqueued: number;
  failed: number;
  failedItems: FanoutRetryMessage[];
}

let injectedSqsClient: SQSClient | undefined;
let cachedSqsClient: SQSClient | undefined;

export function getSqsClient(): SQSClient {
  if (injectedSqsClient) {
    return injectedSqsClient;
  }
  if (!cachedSqsClient) {
    cachedSqsClient = new AwsSQSClient({});
  }
  return cachedSqsClient;
}

export function setSqsClient(client: SQSClient | undefined): void {
  injectedSqsClient = client;
}

export function resetSqsClient(): void {
  injectedSqsClient = undefined;
  cachedSqsClient = undefined;
}

/**
 * Computes exponential backoff with bounded equal jitter (in seconds) for SQS redelivery
 * based on `ApproximateReceiveCount`. Spreads retries across `[capped * 0.5, capped]`.
 */
export function calculateExponentialBackoffSeconds(
  receiveCount: number,
  baseDelaySeconds = DEFAULT_RETRY_BASE_DELAY_SECONDS,
  maxDelaySeconds = DEFAULT_RETRY_MAX_DELAY_SECONDS,
  randomFn: () => number = Math.random,
): number {
  const safeCount = Number.isFinite(receiveCount) ? Math.max(1, Math.floor(receiveCount)) : 1;
  const capped = Math.min(maxDelaySeconds, baseDelaySeconds * 2 ** (safeCount - 1));
  const jittered = Math.floor(capped * (0.5 + 0.5 * randomFn()));
  return Math.max(1, Math.min(maxDelaySeconds, jittered));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends failed fan-out delivery tasks to SQS in batches of up to 10.
 * Retries only failed batch entries with bounded exponential backoff.
 */
export async function enqueueFanoutRetries(
  items: readonly FanoutRetryMessage[],
  queueUrl = process.env.FANOUT_RETRY_QUEUE_URL,
  customClient?: SQSClient,
  maxBatchRetries = DEFAULT_SQS_ENQUEUE_MAX_RETRIES,
): Promise<EnqueueFanoutRetriesResult> {
  if (items.length === 0) {
    return { enqueued: 0, failed: 0, failedItems: [] };
  }

  if (!queueUrl) {
    return { enqueued: 0, failed: items.length, failedItems: [...items] };
  }

  const client = customClient || getSqsClient();
  let enqueued = 0;
  const failedItems: FanoutRetryMessage[] = [];

  for (let i = 0; i < items.length; i += SQS_MAX_BATCH_SIZE) {
    let pending = items.slice(i, i + SQS_MAX_BATCH_SIZE).map((item, idx) => ({
      id: `${i + idx}`,
      item,
    }));

    for (let attempt = 0; attempt <= maxBatchRetries && pending.length > 0; attempt++) {
      if (attempt > 0) {
        const delayMs = 25 * 2 ** (attempt - 1);
        await sleep(delayMs);
      }

      let result: SendMessageBatchCommandOutput;

      try {
        result = await client.send(
          new SendMessageBatchCommand({
            QueueUrl: queueUrl,
            Entries: pending.map((entry) => ({
              Id: entry.id,
              MessageBody: JSON.stringify(entry.item),
              MessageAttributes: {
                roomId: { DataType: 'String', StringValue: entry.item.roomId },
                messageId: { DataType: 'String', StringValue: entry.item.messageId },
                ...(entry.item.correlationId && {
                  correlationId: { DataType: 'String', StringValue: entry.item.correlationId },
                }),
              },
            })),
          }),
        );
      } catch (sendError) {
        if (attempt < maxBatchRetries) {
          logger.warn('SQS SendMessageBatch request failed; retrying batch', {
            queueUrl,
            attempt: attempt + 1,
            pendingCount: pending.length,
            error: sendError instanceof Error ? sendError.message : String(sendError),
          });
          continue;
        }

        for (const entry of pending) {
          failedItems.push(entry.item);
        }
        logger.error(
          'SQS SendMessageBatch exhausted retries; leaving entries unqueued',
          sendError instanceof Error ? sendError : new Error(String(sendError)),
          {
            queueUrl,
            failedCount: pending.length,
            targets: pending.map((e) => describeRetryTarget(e.item)),
          },
        );
        pending = [];
        break;
      }

      enqueued += result.Successful?.length ?? 0;

      const failedEntries = result.Failed ?? [];
      if (failedEntries.length === 0) {
        pending = [];
        break;
      }

      const failedById = new Map(failedEntries.map((f) => [f.Id, f]));
      const nextPending: typeof pending = [];

      for (const entry of pending) {
        const failure = failedById.get(entry.id);
        if (!failure) continue;

        if (failure.SenderFault || attempt === maxBatchRetries) {
          failedItems.push(entry.item);
          logger.error('SQS fan-out retry batch entry failed', undefined, {
            queueUrl,
            entryId: entry.id,
            target: describeRetryTarget(entry.item),
            roomId: entry.item.roomId,
            messageId: entry.item.messageId,
            code: failure.Code,
            senderFault: failure.SenderFault,
            errorMessage: failure.Message,
          });
        } else {
          nextPending.push(entry);
        }
      }

      pending = nextPending;
    }
  }

  return {
    enqueued,
    failed: failedItems.length,
    failedItems,
  };
}

export async function updateMessageVisibility(input: {
  queueUrl: string;
  receiptHandle: string;
  visibilityTimeoutSeconds: number;
  client?: SQSClient;
}): Promise<void> {
  const client = input.client || getSqsClient();
  await client.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: input.queueUrl,
      ReceiptHandle: input.receiptHandle,
      VisibilityTimeout: input.visibilityTimeoutSeconds,
    }),
  );
}

export interface ResolveFanoutDestinationsInput {
  roomId: string;
  targetUserIds?: readonly string[];
  excludeConnectionId?: string;
}

export interface ResolveFanoutDestinationsResult {
  destinations: Array<{ connectionId: string; userId: string }>;
  failedUserIds: string[];
  membershipLookupDurationMs: number;
}

/**
 * Resolves deduplicated WebSocket connection destinations for a room or a specific
 * list of user IDs. Uses `pMapSettled` so a single user's lookup failure does not
 * block connection resolution for other members.
 */
export async function resolveFanoutDestinations(
  input: ResolveFanoutDestinationsInput,
): Promise<ResolveFanoutDestinationsResult> {
  let membershipLookupDurationMs = 0;
  let userIds: readonly string[];

  if (input.targetUserIds) {
    userIds = [...new Set(input.targetUserIds)];
  } else {
    const memberLookupStart = Date.now();
    const members = await listRoomMembers(input.roomId);
    membershipLookupDurationMs = Date.now() - memberLookupStart;
    userIds = members.map((member) => member.userId);
  }

  const destinations: Array<{ connectionId: string; userId: string }> = [];
  const seenConnectionIds = new Set<string>();
  const failedUserIds: string[] = [];

  const settled = await pMapSettled(
    userIds,
    (userId) => listUserConnections(userId),
    DEFAULT_DYNAMODB_CONCURRENCY,
  );

  for (let i = 0; i < userIds.length; i++) {
    const userId = userIds[i];
    const outcome = settled[i];
    if (outcome.status === 'rejected') {
      failedUserIds.push(userId);
      continue;
    }
    for (const conn of outcome.value) {
      if (conn.connectionId === input.excludeConnectionId) {
        continue;
      }
      if (!seenConnectionIds.has(conn.connectionId)) {
        seenConnectionIds.add(conn.connectionId);
        destinations.push({ connectionId: conn.connectionId, userId });
      }
    }
  }

  return { destinations, failedUserIds, membershipLookupDurationMs };
}

export interface ProcessFanoutRetryResult {
  deliveredCount: number;
  prunedCount: number;
}

/**
 * Executes either a single-connection delivery retry or a lookup-and-fanout retry.
 * Throws if any lookup or delivery fails so SQS backoff/DLQ handling can retry it.
 */
export async function processFanoutRetryItem(
  item: FanoutRetryMessage,
  postFn: typeof postToConnection = postToConnection,
): Promise<ProcessFanoutRetryResult> {
  if (item.type !== 'lookup') {
    const sent = await postFn({
      connectionId: item.connectionId,
      userId: item.userId,
      payload: item.payload,
      endpoint: item.endpoint,
    });
    return {
      deliveredCount: sent ? 1 : 0,
      prunedCount: sent ? 0 : 1,
    };
  }

  const { destinations, failedUserIds } = await resolveFanoutDestinations({
    roomId: item.roomId,
    targetUserIds: item.targetUserIds,
    excludeConnectionId: item.excludeConnectionId,
  });

  let deliveredCount = 0;
  let prunedCount = 0;
  let deliveryErrorCount = 0;

  if (destinations.length > 0) {
    const results = await pMapSettled(
      destinations,
      (dest) =>
        postFn({
          connectionId: dest.connectionId,
          userId: dest.userId,
          payload: item.payload,
          endpoint: item.endpoint,
        }),
      DEFAULT_GATEWAY_CONCURRENCY,
    );

    for (const res of results) {
      if (res.status === 'fulfilled') {
        if (res.value) {
          deliveredCount++;
        } else {
          prunedCount++;
        }
      } else {
        deliveryErrorCount++;
      }
    }
  }

  if (failedUserIds.length > 0 || deliveryErrorCount > 0) {
    throw new Error(
      `Lookup fan-out retry incomplete for room ${item.roomId}: ${failedUserIds.length} user lookup(s) failed, ${deliveryErrorCount} delivery error(s)`,
    );
  }

  return { deliveredCount, prunedCount };
}
