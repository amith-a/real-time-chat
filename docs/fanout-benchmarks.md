# Room Fan-Out Architecture & Benchmarks

Group message delivery uses a **members → connections → parallel WebSocket sends** strategy designed for bounded resource usage and resilience under AWS limits:

1. **Bounded DynamoDB Lookups (`pMap`, limit = 10):** Queries room members via `GSI1` (`ROOM#<roomId>`), then resolves active connections per member in bounded parallel batches ([sendMessage.ts](../src/handlers/websocket/sendMessage.ts)).
2. **Bounded WebSocket Delivery (`pMapSettled`, default = 5, `GATEWAY_CONCURRENCY=15` on `SendMessageFunction`):** Broadcasts frames via API Gateway Management API in bounded parallel batches, excluding the sender's originating connection and deduplicating connection IDs ([concurrency.ts](../src/shared/concurrency.ts)).
3. **Resilience & Stale Pruning ([management-api.ts](../src/shared/management-api.ts)):**
   - **429 Throttling:** `postToConnection()` retries `TooManyRequestsException` / `LimitExceededException` with exponential backoff and full jitter (`maxRetries = 5`, `100ms`–`2,000ms`), then offloads any remaining failures to SQS (`FanoutRetryQueue`).
   - **410 Gone:** Automatically removes dead connections via `removeConnection()`, atomically deleting the connection, reverse-owner record, and decrementing the user's presence counter (`autoPrune: false` during `$connect` presence broadcasts so peer connections mid-handshake are not pruned).
4. **Structured Telemetry:** `sendMessage` emits granular timing metrics (`membershipLookupDurationMs`, `connectionResolutionDurationMs`, `messagePersistDurationMs`, `deliveryDurationMs`, `totalDurationMs`) to CloudWatch Logs.

---

## Running the Benchmarks

### Local Integration Benchmark (`test/integration/fanout.test.ts`)

Exercises `$connect`, `createGroupRoom()`, and `sendMessage` against DynamoDB Local across **50 distinct members and 75 active connections**:

```powershell
docker compose up -d dynamodb-local
$env:DYNAMODB_ENDPOINT="http://localhost:8000"
npm run test:integration test/integration/fanout.test.ts
```

### Live AWS Multi-Client Benchmark (`scripts/benchmark/fanout-benchmark.ts`)

Provisions 50 distinct Cognito test users, connects 50 real WebSocket clients through API Gateway (`$connect`), creates a 50-member room via `createGroupRoom()`, runs 5 warm-up rounds followed by 100 measured rounds verifying delivery on every recipient socket, and cleans up via `$disconnect`, DynamoDB teardown, and Cognito user deletion:

```bash
WS_URL=wss://<api-id>.execute-api.<region>.amazonaws.com/dev \
TABLE_NAME=dev-chat-table \
USER_POOL_ID=<user-pool-id> \
USER_POOL_CLIENT_ID=<client-id> \
npm run benchmark:fanout
```

Optional overrides: `MEMBER_COUNT` (min `2`), `WARMUP_ROUNDS`, `TEST_ROUNDS`, `OUTPUT_JSON` (or `--output <path>`).

If a run is interrupted, clean up leftover room items or Cognito benchmark users using:

```bash
TABLE_NAME=dev-chat-table npm run benchmark:fanout -- --cleanup <benchmark-room-id>
USER_POOL_ID=<user-pool-id> npm run benchmark:fanout -- --cleanup-users <runId>
```

---

## Observed Benchmark Results

| Metric | DynamoDB Local (`fanout.test.ts`, 20 rounds) | Live AWS (`ap-south-1`, `runId: 5c95ddca`, 100 rounds) |
| :--- | :--- | :--- |
| **Room Size** | 50 distinct members (75 connections) | 50 distinct Cognito members (50 live sockets) |
| **Delivery Rate** | 71/71 active delivered (3 stale pruned) | **4,900 / 4,900 frames (100%)** |
| **Duplicates / Self-Broadcasts** | 0 / 0 | **0 / 0** |
| **DynamoDB Queries / Msg** | 51 measured (`1` GSI1 + `50` user connections) | `1 + 50` pattern (`pMap` bounded at `10`) |
| **p50 Latency** | **139.13 ms** (handler execution) | **2,016 ms** (All-Recipient E2E) / **2,114 ms** (Sender ACK) |
| **p95 Latency** | **217.05 ms** (handler execution) | **2,914 ms** (All-Recipient E2E) / **3,186 ms** (Sender ACK) |
| **Min / Max Latency** | — | **1,352 ms** / **6,312 ms** (All-Recipient E2E) |

### 200-Connection Load Test (`scripts/benchmark/load-test.ts`, `runId: 42290e3d`)

Tests **50 distinct Cognito users × 4 connections/user = 200 concurrent WebSockets**, 2 concurrent senders (20 messages), per-socket `resume` recovery across 20 reconnecting sockets, and strongly consistent `$disconnect` verification (raw report: [load-test-42290e3d-2026-11-30T19-16-02.179Z.json](benchmarks/load-test-42290e3d-2026-11-30T19-16-02.179Z.json)):

| Metric | Result (`ap-south-1`, `runId: 42290e3d`) |
| :--- | :--- |
| **Connections Opened** | **200 / 200** (`0` errors, `0` unexpected closes, `p50=821 ms`, `p95=7,029 ms`) |
| **Pre-Fanout DynamoDB State** | `roomMembers=50/50`, `dbConnections=200/200`, `usersBelowTarget=0` |
| **Delivery Rate (15s window)** | **3,783 / 3,980 (95.05%)**, `sendErrors=0`, `dup=0` (`197` offloaded to SQS retry) |
| **Sender ACK Latency** | `p50=7,438 ms`, `p95=8,325 ms` |
| **Observer Delivery Latency** | `p50=1,863 ms`, `p95=19,852 ms` (tail reflects SQS backoff on `429`-throttled frames) |
| **Reconnect + Resume (20 sockets)** | **20 / 20** exact recovery (`missed=[21, 22, 23]`, `0` errors, `p50=3,053 ms`, `p95=7,495 ms`) |
| **`$disconnect` Verification** | **Passed** (`0` remaining connection records across all 50 users, 2 poll attempts) |

> **Architectural Tradeoff Note:** `sendMessage` fans out **synchronously** before returning the sender `ACK`, so 199-connection room broadcasts take ~7.4–8.3s (`14` waves at `GATEWAY_CONCURRENCY=15`) and ~5% of frames hit API Gateway Management API `429` throttling and recover asynchronously via `FanoutRetryQueue`. Decoupling fan-out into an async SQS worker after `TransactWriteItems` would drop sender `ACK` latency below ~200 ms, while total end-to-end delivery speed at 200+ connections remains bounded by API Gateway's Management API rate quota.
