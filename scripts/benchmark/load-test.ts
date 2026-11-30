import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createGroupRoom, listRoomMembers, listUserConnections } from '../../src/repositories';
import { cleanupCognitoBenchUsers, resolveDistinctUsers } from './cognito-users';
import { type AuthenticatedUser, BENCHMARK_ROOM_PREFIX, REGION, WS_URL } from './config';
import {
  cleanupBenchmarkRoom,
  cleanupBenchmarkUsersByRunId,
  DisconnectVerificationError,
  verifyDisconnectCleanup,
} from './dynamodb-cleanup';
import { closeSocketsSafely, connectSocket } from './ws-client';

/**
 * Multi-connection WebSocket load test:
 * 1. Provisions/authenticates `MEMBER_COUNT` Cognito users and opens `LOAD_CONNECTIONS_PER_USER` sockets each.
 * 2. Sends concurrent messages across `LOAD_CONCURRENT_SENDERS` and verifies actual fan-out deliveries + duplicates.
 * 3. Disconnects a sample of sockets, sends missed messages, reconnects, and verifies exact `resume` sequence recovery.
 * 4. Writes a JSON report (`LOAD_REPORT_PATH`) and tears down sockets, DynamoDB room/user items, and temp Cognito users.
 */
const LOAD_CONNECTIONS_PER_USER = Number(process.env.LOAD_CONNECTIONS_PER_USER || 4);
const LOAD_CONCURRENT_SENDERS = Number(process.env.LOAD_CONCURRENT_SENDERS || 2);
const LOAD_MESSAGES_PER_SENDER = Number(process.env.LOAD_MESSAGES_PER_SENDER || 10);
const LOAD_RECONNECT_COUNT = Number(process.env.LOAD_RECONNECT_COUNT || 20);
const CONNECT_BATCH_SIZE = Number(process.env.LOAD_CONNECT_BATCH_SIZE || 10);
const ACK_TIMEOUT_MS = Number(process.env.LOAD_ACK_TIMEOUT_MS || 20_000);

interface SocketEntry {
  user: AuthenticatedUser;
  connIndex: number;
  ws: WebSocket;
  /** Counts frames received per room sequenceNumber to detect missing and duplicate deliveries. */
  receivedSeqCounts: Map<number, number>;
  /** Highest sequenceNumber processed on this socket (used as per-connection resume cursor). */
  lastProcessedSeq: number;
}

/** Computes the nearest-rank `p`-th percentile (e.g., p50, p95) rounded to milliseconds. */
function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return Math.round(sorted[Math.max(0, idx)]);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--cleanup-run') {
    const targetRunId = args[1];
    if (!targetRunId) {
      console.error('Usage: npm run benchmark:load -- --cleanup-run <runId>');
      process.exit(1);
    }
    await cleanupBenchmarkRoom(`${BENCHMARK_ROOM_PREFIX}load-${targetRunId}`, [], true);
    await cleanupBenchmarkUsersByRunId(targetRunId);
    await cleanupCognitoBenchUsers(targetRunId);
    return;
  }

  if (!WS_URL || !process.env.TABLE_NAME) {
    console.error('Missing required environment variables: WS_URL and TABLE_NAME must be set.');
    console.error(
      'Also set USER_POOL_ID + USER_POOL_CLIENT_ID (or AUTH_TOKENS) to authenticate users.',
    );
    process.exit(1);
  }

  if (!WS_URL.startsWith('wss://') && !WS_URL.startsWith('ws://')) {
    console.error(`Invalid WS_URL '${WS_URL}': must start with wss:// or ws://`);
    process.exit(1);
  }

  const wsUrl = WS_URL;
  const runId = randomUUID().slice(0, 8);
  const roomId = `${BENCHMARK_ROOM_PREFIX}load-${runId}`;
  const ownedUsernames = new Set<string>();
  const sockets: SocketEntry[] = [];
  let users: AuthenticatedUser[] = [];
  let roomCreated = false;
  let cleanupDone = false;

  let socketsClosedForReport = false;

  const teardown = async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    let teardownFailed = false;

    if (sockets.length > 0 && !socketsClosedForReport) {
      console.log(`\nClosing ${sockets.length} WebSocket connections...`);
      try {
        await closeSocketsSafely(sockets.map((s) => s.ws));
      } catch (err) {
        teardownFailed = true;
        console.error('Error closing WebSocket connections:', err);
      }
    }

    const skipDestructiveCleanup =
      process.env.LOAD_SKIP_DESTRUCTIVE_CLEANUP === 'true' || args.includes('--no-cleanup');

    if (skipDestructiveCleanup) {
      console.log(
        `\nSkipping destructive DynamoDB/Cognito cleanup (--no-cleanup / LOAD_SKIP_DESTRUCTIVE_CLEANUP=true). Clean up later with:\n  npm run benchmark:load -- --cleanup-run ${runId}`,
      );
      return;
    }

    if (roomCreated) {
      try {
        await cleanupBenchmarkRoom(
          roomId,
          users.map((u) => u.userId),
          ownedUsernames.size > 0,
        );
      } catch (err) {
        teardownFailed = true;
        console.error(`Room cleanup failed for ${roomId}:`, err);
      }
    }

    if (ownedUsernames.size > 0) {
      try {
        await cleanupCognitoBenchUsers(runId, ownedUsernames);
      } catch (err) {
        teardownFailed = true;
        console.error(`Cognito user cleanup failed for runId=${runId}:`, err);
      }
    }

    if (teardownFailed) {
      console.error(
        `To clean up any remaining artifacts: npm run benchmark:load -- --cleanup-run ${runId}`,
      );
    }
  };

  let phaseBFrozen = false;

  try {
    console.log('\n1. Resolving authenticated users (controlled by MEMBER_COUNT)...');
    users = await resolveDistinctUsers(runId, ownedUsernames);
    const totalTargetConnections = users.length * LOAD_CONNECTIONS_PER_USER;

    console.log('==========================================================');
    console.log('Load Test');
    console.log(`Target WS_URL:        ${wsUrl}`);
    console.log(`Region / Table:       ${REGION} / ${process.env.TABLE_NAME}`);
    console.log(
      `Users x Conns/User:   ${users.length} x ${LOAD_CONNECTIONS_PER_USER} = ${totalTargetConnections} connections`,
    );
    console.log(
      `Concurrent Senders:   ${LOAD_CONCURRENT_SENDERS} x ${LOAD_MESSAGES_PER_SENDER} msgs = ${LOAD_CONCURRENT_SENDERS * LOAD_MESSAGES_PER_SENDER} msgs`,
    );
    console.log(`Reconnect Sample:     ${LOAD_RECONNECT_COUNT} connections`);
    console.log('==========================================================');

    console.log(`2. Creating group room ${roomId}...`);
    await createGroupRoom({
      roomId,
      name: `Load Test Room ${runId}`,
      createdBy: users[0].userId,
      members: users.map((u, idx) => ({
        userId: u.userId,
        role: idx === 0 ? 'ADMIN' : 'MEMBER',
      })),
    });
    roomCreated = true;

    // Phase A: Connect several hundred concurrent connections
    console.log(
      `\n3. Opening ${totalTargetConnections} WebSocket connections in batches of ${CONNECT_BATCH_SIZE}...`,
    );
    const connectLatencies: number[] = [];
    let connectErrors = 0;
    let unexpectedClosesDuringConnectAndFanout = 0;

    const tasks: Array<{ user: AuthenticatedUser; connIndex: number }> = [];
    for (const user of users) {
      for (let c = 0; c < LOAD_CONNECTIONS_PER_USER; c++) {
        tasks.push({ user, connIndex: c });
      }
    }

    const connectStart = Date.now();
    for (let i = 0; i < tasks.length; i += CONNECT_BATCH_SIZE) {
      const batch = tasks.slice(i, i + CONNECT_BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map(async ({ user, connIndex }) => {
          const t0 = Date.now();
          const sep = wsUrl.includes('?') ? '&' : '?';
          const ws = await connectSocket(
            `${wsUrl}${sep}token=${encodeURIComponent(user.idToken)}`,
            `${user.userId}#${connIndex}`,
          );
          connectLatencies.push(Date.now() - t0);
          const entry: SocketEntry = {
            user,
            connIndex,
            ws,
            receivedSeqCounts: new Map<number, number>(),
            lastProcessedSeq: 0,
          };
          ws.addEventListener('close', () => {
            if (!phaseBFrozen) {
              unexpectedClosesDuringConnectAndFanout++;
            }
          });
          ws.addEventListener('message', (ev) => {
            try {
              const data = JSON.parse(String(ev.data));
              if (
                data.action === 'message' &&
                data.roomId === roomId &&
                typeof data.sequenceNumber === 'number'
              ) {
                if (data.sequenceNumber > entry.lastProcessedSeq) {
                  entry.lastProcessedSeq = data.sequenceNumber;
                }
                if (!phaseBFrozen) {
                  entry.receivedSeqCounts.set(
                    data.sequenceNumber,
                    (entry.receivedSeqCounts.get(data.sequenceNumber) ?? 0) + 1,
                  );
                }
              }
            } catch {
              // ignore non-JSON frames
            }
          });
          return entry;
        }),
      );

      for (const res of settled) {
        if (res.status === 'fulfilled') {
          sockets.push(res.value);
        } else {
          connectErrors++;
        }
      }
    }
    const connectTotalMs = Date.now() - connectStart;
    const openSocketsBeforePhaseB = sockets.filter(
      (s) => s.ws.readyState === WebSocket.OPEN,
    ).length;
    console.log(
      `   Connected ${sockets.length}/${totalTargetConnections} sockets in ${connectTotalMs}ms (openBeforePhaseB=${openSocketsBeforePhaseB}, unexpectedCloses=${unexpectedClosesDuringConnectAndFanout}, errors=${connectErrors}, p50=${percentile(connectLatencies, 50)}ms, p95=${percentile(connectLatencies, 95)}ms)`,
    );

    if (sockets.length === 0) {
      throw new Error('Zero WebSocket connections succeeded; aborting load test');
    }

    const dbMembers = await listRoomMembers(roomId);
    const dbConnCounts = await Promise.all(
      users.map(async (u) => ({
        userId: u.userId,
        count: (await listUserConnections(u.userId)).length,
      })),
    );
    const totalDbConnections = dbConnCounts.reduce((sum, c) => sum + c.count, 0);
    const usersWithMissingConns = dbConnCounts.filter((c) => c.count < LOAD_CONNECTIONS_PER_USER);
    console.log(
      `   DynamoDB check before Phase B: roomMembers=${dbMembers.length}/${users.length}, dbConnections=${totalDbConnections}/${sockets.length}, usersBelowTarget=${usersWithMissingConns.length}`,
    );

    // Phase B: Concurrent message throughput & room fan-out
    const senderSockets = sockets.slice(0, Math.min(LOAD_CONCURRENT_SENDERS, sockets.length));
    const totalMessages = senderSockets.length * LOAD_MESSAGES_PER_SENDER;
    console.log(
      `\n4. Sending ${totalMessages} concurrent messages across ${senderSockets.length} senders...`,
    );

    const ackLatencies: number[] = [];
    const deliveryLatencies: number[] = [];
    let sendErrors = 0;
    const ackedMessages: Array<{ sequenceNumber: number; senderSocket: SocketEntry }> = [];

    const sendWithAck = (entry: SocketEntry, messageId: string, body: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        const sentAt = Date.now();
        const timer = setTimeout(() => {
          entry.ws.removeEventListener('message', onMsg);
          reject(new Error(`ACK timeout for ${messageId}`));
        }, ACK_TIMEOUT_MS);

        const onMsg = (ev: MessageEvent) => {
          try {
            const frame = JSON.parse(String(ev.data));
            if (frame.action === 'ack' && frame.messageId === messageId) {
              clearTimeout(timer);
              entry.ws.removeEventListener('message', onMsg);
              ackLatencies.push(Date.now() - sentAt);
              const seq =
                typeof frame.sequenceNumber === 'number' ? frame.sequenceNumber : undefined;
              resolve(seq);
            }
          } catch {
            // ignore
          }
        };

        entry.ws.addEventListener('message', onMsg);
        entry.ws.send(
          JSON.stringify({
            action: 'sendMessage',
            roomId,
            messageId,
            correlationId: `load-${messageId}`,
            body,
          }),
        );
      });

    // Track delivery latency for one observer socket during Phase B only
    const observer = sockets[sockets.length - 1];
    const sendStartMap = new Map<string, number>();
    const onObserverMessage = (ev: MessageEvent) => {
      if (phaseBFrozen) return;
      try {
        const frame = JSON.parse(String(ev.data));
        if (frame.action === 'message' && frame.messageId && sendStartMap.has(frame.messageId)) {
          const started = sendStartMap.get(frame.messageId);
          if (started !== undefined) {
            deliveryLatencies.push(Date.now() - started);
            sendStartMap.delete(frame.messageId);
          }
        }
      } catch {
        // ignore
      }
    };
    observer.ws.addEventListener('message', onObserverMessage);

    const throughputStart = Date.now();
    await Promise.all(
      senderSockets.map(async (sender, sIdx) => {
        for (let m = 0; m < LOAD_MESSAGES_PER_SENDER; m++) {
          const msgId = randomUUID();
          sendStartMap.set(msgId, Date.now());
          try {
            const seq = await sendWithAck(sender, msgId, `load-msg-${sIdx}-${m}`);
            if (seq !== undefined) {
              ackedMessages.push({ sequenceNumber: seq, senderSocket: sender });
            }
          } catch {
            sendErrors++;
          }
        }
      }),
    );
    const throughputDurationMs = Date.now() - throughputStart;

    const countActualDeliveries = () => {
      let actual = 0;
      let duplicates = 0;
      for (const msg of ackedMessages) {
        for (const s of sockets) {
          const count = s.receivedSeqCounts.get(msg.sequenceNumber) ?? 0;
          if (s === msg.senderSocket) {
            duplicates += count; // self-broadcast is never expected
          } else if (count >= 1) {
            actual++;
            if (count > 1) duplicates += count - 1;
          }
        }
      }
      return { actual, duplicates };
    };

    const expectedDeliveries = ackedMessages.length * Math.max(0, sockets.length - 1);
    const settleDeadline = Date.now() + Math.min(15_000, ACK_TIMEOUT_MS);
    while (Date.now() < settleDeadline) {
      if (countActualDeliveries().actual >= expectedDeliveries) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const fanoutDurationMs = Date.now() - throughputStart;
    // Freeze Phase B delivery metrics before Phase C so late frames never skew report vs console output
    phaseBFrozen = true;
    observer.ws.removeEventListener('message', onObserverMessage);

    const { actual: actualDeliveries, duplicates: duplicateDeliveries } = countActualDeliveries();
    const missingDeliveries = Math.max(0, expectedDeliveries - actualDeliveries);
    const deliverySuccessRatePct =
      expectedDeliveries > 0
        ? Number(((actualDeliveries / expectedDeliveries) * 100).toFixed(2))
        : 0;

    const msgsPerSec = Number(
      ((totalMessages - sendErrors) / (throughputDurationMs / 1000)).toFixed(2),
    );
    const actualDeliveriesPerSec = Number(
      (actualDeliveries / (fanoutDurationMs / 1000)).toFixed(2),
    );
    const ackP50Ms = percentile(ackLatencies, 50);
    const ackP95Ms = percentile(ackLatencies, 95);
    const deliveryP50Ms = percentile(deliveryLatencies, 50);
    const deliveryP95Ms = percentile(deliveryLatencies, 95);
    const ddbQueriesPerMessage = 1 + 1 + users.length; // isMember + listRoomMembers + listUserConnections per member

    console.log(
      `   Throughput: ${msgsPerSec} msg/s (${actualDeliveriesPerSec} actual deliveries/s), Deliveries: ${actualDeliveries}/${expectedDeliveries} (${deliverySuccessRatePct}%, missing=${missingDeliveries}, dup=${duplicateDeliveries}), ACK p50=${ackP50Ms}ms p95=${ackP95Ms}ms, Delivery p50=${deliveryP50Ms}ms p95=${deliveryP95Ms}ms, sendErrors=${sendErrors}`,
    );

    // Phase C: Reconnect & Resume recovery test
    const reconnectTargetCount = Math.min(LOAD_RECONNECT_COUNT, sockets.length - 1);
    const reconnectLatencies: number[] = [];
    let resumeSuccessCount = 0;
    let resumeErrors = 0;
    let resumeTestValid = true;
    let probeErrors = 0;
    let expectedMissedSeqs: number[] = [];

    if (reconnectTargetCount > 0) {
      console.log(`\n5. Testing reconnect + resume across ${reconnectTargetCount} connections...`);
      const toReconnect = sockets.slice(1, 1 + reconnectTargetCount).map((entry) => ({
        entry,
        cursorBeforeDisconnect: entry.lastProcessedSeq,
      }));
      await closeSocketsSafely(toReconnect.map((item) => item.entry.ws));

      // Send 3 missed messages while disconnected; ALL 3 probes must ACK for the resume test to be valid
      const missedCount = 3;
      const missedSeqs: number[] = [];
      for (let i = 0; i < missedCount; i++) {
        try {
          const missedSeq = await sendWithAck(
            senderSockets[0],
            randomUUID(),
            `missed-during-disconnect-${i}`,
          );
          if (missedSeq !== undefined) {
            missedSeqs.push(missedSeq);
          } else {
            probeErrors++;
          }
        } catch (err) {
          probeErrors++;
          console.error(
            `   Error: missed-message probe ${i} failed:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      expectedMissedSeqs = missedSeqs.sort((a, b) => a - b);

      if (probeErrors > 0 || expectedMissedSeqs.length !== missedCount) {
        resumeTestValid = false;
        resumeErrors = reconnectTargetCount;
        console.error(
          `   Resume test INVALID: ${expectedMissedSeqs.length}/${missedCount} missed-message probes ACKed (probeErrors=${probeErrors}).`,
        );
      } else {
        const allKnownSeqs = Array.from(
          new Set([...ackedMessages.map((m) => m.sequenceNumber), ...expectedMissedSeqs]),
        ).sort((a, b) => a - b);

        const sep = wsUrl.includes('?') ? '&' : '?';
        for (let i = 0; i < toReconnect.length; i += CONNECT_BATCH_SIZE) {
          const batch = toReconnect.slice(i, i + CONNECT_BATCH_SIZE);
          await Promise.all(
            batch.map(async ({ entry, cursorBeforeDisconnect }) => {
              const expectedForSocket = allKnownSeqs.filter((s) => s > cursorBeforeDisconnect);
              const t0 = Date.now();
              try {
                const newWs = await connectSocket(
                  `${wsUrl}${sep}token=${encodeURIComponent(entry.user.idToken)}`,
                  `${entry.user.userId}#reconnect-${entry.connIndex}`,
                );
                entry.ws = newWs;
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(() => {
                    newWs.removeEventListener('message', onResume);
                    reject(new Error('Resume timeout'));
                  }, ACK_TIMEOUT_MS);

                  const onResume = (ev: MessageEvent) => {
                    try {
                      const frame = JSON.parse(String(ev.data));
                      if (frame.action === 'resumeAck' && Array.isArray(frame.rooms)) {
                        clearTimeout(timer);
                        newWs.removeEventListener('message', onResume);
                        const roomRes = frame.rooms.find(
                          (r: { roomId: string }) => r.roomId === roomId,
                        ) as
                          | { roomId: string; messages: Array<{ sequenceNumber: number }> }
                          | undefined;
                        const returnedSeqs = (roomRes?.messages ?? [])
                          .map((m) => m.sequenceNumber)
                          .sort((a, b) => a - b);
                        const exactMatch =
                          returnedSeqs.length === expectedForSocket.length &&
                          returnedSeqs.every((s, idx) => s === expectedForSocket[idx]);
                        if (exactMatch) {
                          resumeSuccessCount++;
                        } else {
                          resumeErrors++;
                        }
                        reconnectLatencies.push(Date.now() - t0);
                        resolve();
                      }
                    } catch {
                      // ignore
                    }
                  };
                  newWs.addEventListener('message', onResume);
                  newWs.send(
                    JSON.stringify({
                      action: 'resume',
                      rooms: [{ roomId, lastSequence: cursorBeforeDisconnect }],
                      limitPerRoom: 50,
                    }),
                  );
                });
              } catch {
                resumeErrors++;
              }
            }),
          );
        }
        console.log(
          `   Reconnect + Resume: ${resumeSuccessCount}/${reconnectTargetCount} recovered exact per-socket sequences (missed=[${expectedMissedSeqs.join(', ')}], errors=${resumeErrors}, p50=${percentile(reconnectLatencies, 50)}ms, p95=${percentile(reconnectLatencies, 95)}ms)`,
        );
      }
    }

    // Close sockets and verify $disconnect cleanup BEFORE writing report and BEFORE destructive cleanup
    const disconnectVerification: {
      passed: boolean;
      remainingUsersCount: number;
      remainingConnectionsCount: number;
      error?: string;
    } = {
      passed: true,
      remainingUsersCount: 0,
      remainingConnectionsCount: 0,
    };

    if (sockets.length > 0) {
      console.log(
        `\n6. Closing ${sockets.length} WebSocket connections & verifying $disconnect...`,
      );
      await closeSocketsSafely(sockets.map((s) => s.ws));
      socketsClosedForReport = true;

      try {
        await verifyDisconnectCleanup(users.map((u) => u.userId));
      } catch (err) {
        disconnectVerification.passed = false;
        disconnectVerification.error = err instanceof Error ? err.message : String(err);
        if (err instanceof DisconnectVerificationError) {
          disconnectVerification.remainingUsersCount = err.remainingUsersCount;
          disconnectVerification.remainingConnectionsCount = err.remainingConnectionsCount;
        }
        console.error('Disconnect verification failed:', disconnectVerification.error);
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      wsUrl,
      region: REGION,
      config: {
        userCount: users.length,
        connectionsPerUser: LOAD_CONNECTIONS_PER_USER,
        targetConnections: totalTargetConnections,
        concurrentSenders: senderSockets.length,
        messagesPerSender: LOAD_MESSAGES_PER_SENDER,
        reconnectSample: reconnectTargetCount,
      },
      results: {
        connectionsOpened: sockets.length,
        openSocketsBeforePhaseB,
        unexpectedClosesDuringConnectAndFanout,
        connectErrors,
        connectDurationMs: connectTotalMs,
        connectP50Ms: percentile(connectLatencies, 50),
        connectP95Ms: percentile(connectLatencies, 95),
        messagesAttempted: totalMessages,
        sendErrors,
        throughputMsgsPerSec: msgsPerSec,
        expectedDeliveries,
        actualDeliveries,
        missingDeliveries,
        duplicateDeliveries,
        deliverySuccessRatePct,
        actualDeliveriesPerSec,
        ackP50Ms,
        ackP95Ms,
        deliveryP50Ms,
        deliveryP95Ms,
        estimatedDynamoDbQueriesPerMessage: ddbQueriesPerMessage,
        resumeTestValid,
        probeErrors,
        expectedMissedSeqs,
        resumeSuccessCount,
        resumeErrors,
        reconnectResumeP50Ms: percentile(reconnectLatencies, 50),
        reconnectResumeP95Ms: percentile(reconnectLatencies, 95),
        disconnectVerification,
      },
    };

    const timestampForFile = new Date().toISOString().replaceAll(':', '-');
    const reportPath =
      process.env.LOAD_REPORT_PATH ||
      `.local/benchmarks/load-test-${runId}-${timestampForFile}.json`;
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    console.log(`\nReport written to ${reportPath}`);
  } finally {
    await teardown();
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
