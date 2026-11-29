import { BatchWriteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  CONNECTION_PREFIX,
  getDocClient,
  getTableName,
  idempotencyKey,
  presenceKey,
  roomPartitionKey,
  userKey,
  userPartitionKey,
} from '../../src/repositories';
import { BENCHMARK_ROOM_PREFIX } from './config';

export class DisconnectVerificationError extends Error {
  readonly remainingUsersCount: number;
  readonly remainingConnectionsCount: number;

  constructor(message: string, remainingUsersCount: number, remainingConnectionsCount: number) {
    super(message);
    this.name = 'DisconnectVerificationError';
    this.remainingUsersCount = remainingUsersCount;
    this.remainingConnectionsCount = remainingConnectionsCount;
  }
}

export interface VerifyDisconnectCleanupOptions {
  /** Total deadline in milliseconds before failing (default: DISCONNECT_VERIFY_TIMEOUT_MS or 20000ms). */
  timeoutMs?: number;
  /** Delay between strongly consistent poll attempts in milliseconds (default: 1000ms). */
  pollDelayMs?: number;
}

/**
 * Strongly consistent base-table verification that $disconnect removed all
 * DynamoDB connection records for benchmark users before a configurable deadline.
 */
export async function verifyDisconnectCleanup(
  userIds: string[],
  options: VerifyDisconnectCleanupOptions = {},
): Promise<void> {
  if (userIds.length === 0) return;

  const ddb = getDocClient();
  const tableName = getTableName();
  const rawTimeout = Number(process.env.DISCONNECT_VERIFY_TIMEOUT_MS ?? 20_000);
  const timeoutMs =
    options.timeoutMs ?? (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 20_000);
  const pollDelayMs = options.pollDelayMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;

  let remainingUsers = [...userIds];
  let totalRemainingConnections = 0;
  let attempt = 0;

  while (true) {
    attempt++;
    const stillConnected: string[] = [];
    totalRemainingConnections = 0;

    for (let i = 0; i < remainingUsers.length; i += 10) {
      const chunk = remainingUsers.slice(i, i + 10);
      const counts = await Promise.all(
        chunk.map(async (uid) => {
          const res = await ddb.send(
            new QueryCommand({
              TableName: tableName,
              KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
              ExpressionAttributeValues: {
                ':pk': userPartitionKey(uid),
                ':prefix': CONNECTION_PREFIX,
              },
              ConsistentRead: true,
              Select: 'COUNT',
            }),
          );
          return { uid, count: res.Count ?? 0 };
        }),
      );
      for (const c of counts) {
        if (c.count > 0) {
          stillConnected.push(c.uid);
          totalRemainingConnections += c.count;
        }
      }
    }

    remainingUsers = stillConnected;
    if (remainingUsers.length === 0) {
      console.log(
        `[Cleanup] Verified $disconnect removed connection records for all ${userIds.length} users (strongly consistent, ${attempt} attempt(s)).`,
      );
      return;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }

    console.log(
      `[Cleanup] Poll ${attempt}: ${remainingUsers.length}/${userIds.length} users still have ${totalRemainingConnections} active connection record(s); waiting...`,
    );
    await new Promise((r) => setTimeout(r, Math.min(pollDelayMs, remainingMs)));
  }

  throw new DisconnectVerificationError(
    `Disconnect verification failed: ${remainingUsers.length}/${userIds.length} benchmark users (${totalRemainingConnections} connection records) still active after ${timeoutMs}ms.`,
    remainingUsers.length,
    totalRemainingConnections,
  );
}

/**
 * Retries DynamoDB BatchWriteCommand until all UnprocessedItems are cleared.
 * Throws if items remain unprocessed after max retries.
 */
async function batchDeleteWithRetry(keys: Array<{ PK: string; SK: string }>): Promise<number> {
  if (keys.length === 0) return 0;
  const uniqueKeys = Array.from(new Map(keys.map((k) => [`${k.PK}\u0000${k.SK}`, k])).values());
  const ddb = getDocClient();
  const tableName = getTableName();
  let deleted = 0;

  for (let i = 0; i < uniqueKeys.length; i += 25) {
    let requests = uniqueKeys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
    let attempt = 0;

    while (requests.length > 0 && attempt < 6) {
      const res = await ddb.send(
        new BatchWriteCommand({
          RequestItems: { [tableName]: requests },
        }),
      );
      const unprocessed = res.UnprocessedItems?.[tableName] ?? [];
      deleted += requests.length - unprocessed.length;
      requests = unprocessed as typeof requests;
      if (requests.length > 0) {
        attempt++;
        await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
      }
    }

    if (requests.length > 0) {
      throw new Error(
        `DynamoDB BatchWriteCommand left ${requests.length} UnprocessedItems after retries.`,
      );
    }
  }

  return deleted;
}

async function queryKeysByPk(pk: string): Promise<Array<{ PK: string; SK: string }>> {
  const ddb = getDocClient();
  const tableName = getTableName();
  const keys: Array<{ PK: string; SK: string }> = [];

  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ProjectionExpression: 'PK, SK',
        ExclusiveStartKey: startKey,
      }),
    );
    if (res.Items) {
      for (const item of res.Items) {
        keys.push({ PK: item.PK as string, SK: item.SK as string });
      }
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);

  return keys;
}

/**
 * Ownership-safe, reliable cleanup of benchmark room data.
 * Refuses to operate on any roomId that does not carry the benchmark-room- prefix.
 * When `deleteEphemeralUsers` is true, also deletes PROFILE and PRESENCE items
 * for the ephemeral benchmark users.
 */
export async function cleanupBenchmarkRoom(
  roomId: string,
  userIds: string[],
  deleteEphemeralUsers = false,
): Promise<void> {
  if (!roomId.startsWith(BENCHMARK_ROOM_PREFIX)) {
    throw new Error(
      `Refusing cleanup: roomId '${roomId}' does not start with '${BENCHMARK_ROOM_PREFIX}'.`,
    );
  }

  const ddb = getDocClient();
  const tableName = getTableName();
  const roomPk = roomPartitionKey(roomId);
  const keysToDelete: Array<{ PK: string; SK: string }> = await queryKeysByPk(roomPk);

  let resolvedUserIds = userIds;
  if (resolvedUserIds.length === 0) {
    const memberKeys: string[] = [];
    let gsiStartKey: Record<string, unknown> | undefined;
    do {
      const res = await ddb.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
          ExpressionAttributeValues: { ':pk': roomPk, ':sk': 'MEMBER#' },
          ProjectionExpression: 'PK, SK, userId',
          ExclusiveStartKey: gsiStartKey,
        }),
      );
      if (res.Items) {
        for (const item of res.Items) {
          keysToDelete.push({ PK: item.PK as string, SK: item.SK as string });
          if (typeof item.userId === 'string') {
            memberKeys.push(item.userId);
          }
        }
      }
      gsiStartKey = res.LastEvaluatedKey;
    } while (gsiStartKey);
    resolvedUserIds = memberKeys;
  } else {
    for (const userId of resolvedUserIds) {
      keysToDelete.push({ PK: userPartitionKey(userId), SK: roomPk });
    }
  }

  // Clean up idempotency records created by any sender for this benchmark room
  for (const userId of resolvedUserIds) {
    const idempPk = idempotencyKey(userId, roomId, 'probe').PK;
    const idempKeys = await queryKeysByPk(idempPk);
    keysToDelete.push(...idempKeys);
  }

  // Clean up PROFILE, PRESENCE, and any remaining CONN#/OWNER items for ephemeral benchmark users
  if (deleteEphemeralUsers) {
    for (const userId of resolvedUserIds) {
      const userItems = await queryKeysByPk(userPartitionKey(userId));
      for (const k of userItems) {
        keysToDelete.push(k);
        if (k.SK.startsWith('CONN#')) {
          keysToDelete.push({ PK: k.SK, SK: 'OWNER' });
        }
      }
      keysToDelete.push(userKey(userId), presenceKey(userId));
    }
  }

  const deletedCount = await batchDeleteWithRetry(keysToDelete);
  console.log(`[Cleanup] Removed ${deletedCount} benchmark items for ${roomPk}.`);
}

/**
 * Finds all ephemeral benchmark users for a given runId via GSI1 (`GSI1PK = USERS`)
 * and removes their entire `USER#<userId>` partition (PROFILE, PRESENCE, CONN#, ROOM#)
 * as well as any `CONN#<id>/OWNER` reverse-lookup records.
 */
export async function cleanupBenchmarkUsersByRunId(runId: string): Promise<void> {
  const ddb = getDocClient();
  const tableName = getTableName();
  const emailPrefix = `EMAIL#bench-user-${runId}-`;
  const userIds: string[] = [];

  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
        ExpressionAttributeValues: { ':pk': 'USERS', ':sk': emailPrefix },
        ProjectionExpression: 'userId',
        ExclusiveStartKey: startKey,
      }),
    );
    if (res.Items) {
      for (const item of res.Items) {
        if (typeof item.userId === 'string') {
          userIds.push(item.userId);
        }
      }
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);

  if (userIds.length === 0) {
    console.log(`[Cleanup] No benchmark user items found in DynamoDB for runId=${runId}.`);
    return;
  }

  const keysToDelete: Array<{ PK: string; SK: string }> = [];
  for (const userId of userIds) {
    const userKeys = await queryKeysByPk(userPartitionKey(userId));
    for (const k of userKeys) {
      keysToDelete.push(k);
      if (k.SK.startsWith('CONN#')) {
        keysToDelete.push({ PK: k.SK, SK: 'OWNER' });
      }
    }
  }

  const deletedCount = await batchDeleteWithRetry(keysToDelete);
  console.log(
    `[Cleanup] Removed ${deletedCount} DynamoDB items across ${userIds.length} benchmark users for runId=${runId}.`,
  );
}
