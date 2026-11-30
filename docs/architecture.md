# System Architecture

This document describes the end-to-end architecture, data model, messaging guarantees, failure handling, and observability of **Real-Time Chat with Presence**.

---

## 1. System Architecture Diagram

```mermaid
flowchart TB
    Client["Browser / WebSocket Client<br/>(client/index.html + client/room-sync.ts)"]

    subgraph Edge["Edge & Authentication"]
        Cognito["Amazon Cognito User Pool<br/>(JWT Auth)"]
        WS["API Gateway WebSocket API<br/>($connect, $disconnect, $default,<br/>sendMessage, heartbeat, typing, resume)"]
        HTTP["API Gateway HTTP API<br/>(/users, /rooms, /rooms/{roomId}/messages)"]
    end

    subgraph Compute["Serverless Compute (AWS Lambda, Node.js 22)"]
        AuthFn["WS Request Authorizer"]
        WSFn["WebSocket Handlers"]
        HTTPFn["REST Handlers"]
        SweeperFn["Presence Sweeper<br/>(EventBridge, 1 min)"]
        RetryFn["FanoutRetry Worker"]
        ReplayFn["FanoutReplay (DLQ)"]
    end

    subgraph Async["Async Reliability & Scheduling"]
        SQS["SQS FanoutRetryQueue"]
        DLQ["SQS FanoutRetryDLQ"]
        EB["EventBridge Schedule"]
    end

    subgraph Data["Persistence & Observability"]
        DDB[("Amazon DynamoDB<br/>Single-Table + GSI1")]
        CW["CloudWatch Logs, EMF Metrics,<br/>Dashboard & Alarms"]
        XRay["AWS X-Ray<br/>(PassThrough in dev, Active in prod)"]
    end

    Client <== "WSS + Management API Push" ==> WS
    Client == "HTTPS + JWT" ==> HTTP
    Cognito -. "Verify JWT" .-> AuthFn & HTTP

    WS --> AuthFn & WSFn
    HTTP --> HTTPFn

    WSFn <--> DDB
    HTTPFn <--> DDB
    WSFn -- "Failed / Lookup Retries" --> SQS
    SQS -- "Max Retries Exceeded" --> DLQ
    SQS --> RetryFn
    DLQ --> ReplayFn
    RetryFn <--> DDB
    RetryFn -- "PostToConnection" --> WS
    ReplayFn <--> DDB
    ReplayFn -- "PostToConnection" --> WS

    EB --> SweeperFn
    SweeperFn <--> DDB
    SweeperFn -- "Presence Offline Push" --> WS

    WSFn & HTTPFn & SweeperFn & RetryFn --> CW & XRay
```

---

## 2. Component Responsibilities

| Component | Responsibility |
| :--- | :--- |
| **Amazon Cognito** | User directory and JWT issuer (`ID` / `Access` tokens). |
| **API Gateway WebSocket + Authorizer** | Terminates `wss://` connections, validates JWT on `$connect` (`?token=...` or `Authorization` header), routes frames, and exposes the Management API (`@connections/{connectionId}`). |
| **API Gateway HTTP API** | Serves REST endpoints for user directory/search, room creation/membership, and paginated message history (`GET /rooms/{roomId}/messages`). |
| **WebSocket Lambdas** | Handle `$connect`, `$disconnect`, `$default`, `sendMessage`, `heartbeat`, `typing`, and `resume`. |
| **SQS `FanoutRetryQueue` + `FanoutRetryDLQ`** | Buffers failed WebSocket deliveries and failed recipient lookups for asynchronous exponential-backoff retry and manual/scripted DLQ replay. |
| **EventBridge + `SweeperFunction`** | Runs periodically to detect stale connections (`lastHeartbeat` older than threshold), prune them atomically, and broadcast `offline` presence. |
| **DynamoDB Single-Table + `GSI1`** | Stores users, connections, rooms, memberships, messages, sequence counters, idempotency records, and presence. |
| **CloudWatch + X-Ray** | Collects structured JSON logs (with `correlationId` and PII/size sanitization), EMF custom metrics, dashboards, alarms, and distributed traces. |

---

## 3. WebSocket Lifecycle & Authentication Flow

1. **Authentication:** Client authenticates with Cognito and connects to `wss://<api-id>.execute-api.<region>.amazonaws.com/<stage>?token=<jwt>`.
2. **Request Authorizer (`src/handlers/auth/authorizer.ts`):** Verifies the JWT signature, issuer, audience, and expiration using `aws-jwt-verify` and injects `userId` and `email` into `requestContext.authorizer`.
3. **`$connect` (`src/handlers/websocket/connect.ts`):** Atomically writes:
   - `USER#<userId>` / `CONN#<connectionId>` (with `connectedAt`, `lastHeartbeat`, `ttl`)
   - `CONN#<connectionId>` / `OWNER` (reverse lookup for `$disconnect`)
   - Increments `USER#<userId>` / `PRESENCE` `connectionCount` (transitioning `offline -> online` when `0 -> 1`).
4. **Proactive Reconnect:** API Gateway WebSocket enforces a **2-hour** maximum connection duration and **10-minute** idle timeout. Clients send periodic `heartbeat` frames (every `nextHeartbeatMs`, default 30s) and proactively reconnect at **110 minutes** (`PROACTIVE_RECONNECT_MS` in `client/room-sync.ts`).
5. **`$disconnect` (`src/handlers/websocket/disconnect.ts`):** Uses `CONN#<connectionId>/OWNER` to atomically remove the connection, remove the owner record, and decrement `connectionCount` (broadcasting `offline` if `1 -> 0`).

---

## 4. DynamoDB Single-Table Model & Access Patterns

All entities share one table (`PK`, `SK`) plus one global secondary index (`GSI1PK`, `GSI1SK`). See [docs/dynamodb-keys.md](dynamodb-keys.md) and [docs/access-pattern.md](access-pattern.md) for full key tables.

- **1:1 & Group Rooms Unified:** Direct rooms use a deterministic ID `SHA-256(min(userA, userB) + "#" + max(userA, userB))`, so 1:1 and group chats share the same room, membership, sequence, and history model.
- **Why `GSI1`:** Inverted membership lookup (`PK = ROOM#<roomId>, SK = MEMBER#<userId>` in base table vs `GSI1PK = USER#<userId>, GSI1SK = ROOM#<roomId>`) allows querying both *members of a room* and *rooms for a user* without scans.
- **Zero-Padded Sequence Keys:** Messages use `SK = MSG#<10-digit-zero-padded-seq>` (e.g., `MSG#0000000042`) so DynamoDB lexical sorting matches numeric sequence order.

---

## 5. Message Flow, Ordering, Idempotency & Fan-Out

1. **Authorization & Direct-Room Invariant (`src/handlers/websocket/sendMessage.ts`):**
   - Group rooms verify sender membership via `isMember(senderId, roomId)`.
   - Direct rooms verify both `senderId` and `recipientUserId` memberships (auto-creating/repairing the direct room only if the recipient profile exists).
2. **Atomic Persistence (`TransactWriteItems`):**
   - Allocates the next `sequenceNumber` on `ROOM#<roomId>/META` using an optimistic condition (`sequenceNumber = :expected`) or atomic counter + conditional checks.
   - Writes `ROOM#<roomId>` / `MSG#<paddedSeq>` and `ROOM#<roomId>` / `IDEM#<clientMessageId>` in one `TransactWriteItems` call.
   - Duplicate `clientMessageId` retries return the existing `sequenceNumber` (`isDuplicate: true`) without re-fanning out.
3. **Bounded Fan-Out (`src/shared/sqs-fanout.ts`, `src/shared/concurrency.ts`):**
   - `resolveFanoutDestinations()` queries room members and resolves each member's active connections via `pMapSettled(..., DEFAULT_DYNAMODB_CONCURRENCY = 10)`.
   - `postToConnection()` pushes frames via API Gateway Management API using `pMapSettled(..., DEFAULT_GATEWAY_CONCURRENCY = 5)` (overridable via `GATEWAY_CONCURRENCY`), excluding the sender's originating connection.
   - `429 TooManyRequestsException` retries with jittered exponential backoff; `410 GoneException` prunes the stale connection atomically.
4. **Rate Limiting (`src/shared/rate-limit.ts`):**
   - Per-connection rate limiting (`sendMessage`, `typing`) uses an in-memory sliding/fixed-window map inside each Lambda execution environment. This protects against single-connection floods on a warm instance, but is **per-Lambda-instance** rather than globally enforced across concurrent Lambda containers.

---

## 6. Presence, Heartbeat, TTL, and Reconnect/Resume

- **Heartbeat Truth vs. TTL:** `lastHeartbeat` is the source of truth for active presence. DynamoDB `ttl` is used strictly for background garbage collection, never for presence state.
- **Presence Sweeper (`src/handlers/scheduled/sweeper.ts`):** Periodically scans/checks stale connections whose `lastHeartbeat` exceeds the threshold, removes them atomically, and broadcasts `offline` presence when `connectionCount` reaches `0`.
- **Client Ordering & Gap Recovery (`client/room-sync.ts`):**
  - `RoomSequenceTracker` buffers out-of-order messages (`seq > lastSeq + 1`), drops duplicates (`seq <= lastSeq`), and emits `gapDetected`.
  - On reconnect or gap detection, the client sends `{ action: 'resume', rooms: [{ roomId, lastSequence }] }`. The `resume` handler (`src/handlers/websocket/resume.ts`) queries `MSG#<padded(lastSequence + 1)>` onward and paginates (`hasMore`, `nextAfterSequence`).

---

## 7. Failure Handling (SQS & DLQ)

- **Per-Connection Failures & Timeout Offload:** Any `postToConnection()` failure (after 429 retries) or remaining destinations when Lambda approaches timeout (`FANOUT_TIMEOUT_BUFFER_MS`) are queued to `FanoutRetryQueue` (`type: 'connection'`).
- **Recipient Lookup Failures:** If `listRoomMembers` throws or `listUserConnections` fails for a subset of members, `sendMessage` still delivers to healthy members, returns the `200` ACK for the persisted message, and queues a `type: 'lookup'` retry item (scoped to `targetUserIds` when partial, or full `roomId` when `listRoomMembers` failed).
- **Exponential Backoff & DLQ Replay:** `fanoutRetry.ts` processes both `connection` and `lookup` retry messages, updates SQS visibility timeout with jittered exponential backoff (`calculateExponentialBackoffSeconds`), and sends exhausted records to `FanoutRetryDLQ`. `fanoutReplay.ts` drains and replays the DLQ safely with timeout guards and malformed-message quarantine.

---

## 8. Observability

- **Structured Logging (`src/shared/logger.ts`):** Emits JSON logs with `correlationId` propagated from request/payload -> `sendMessage` ACK -> WebSocket delivery -> SQS retry -> `fanoutRetry`. Sanitizes PII (`email`, tokens) and truncates oversized payloads. Log verbosity is mapped per environment (`INFO` in `dev`, `WARN` in `prod`).
- **Tracing:** X-Ray `TracingConfig.Mode` is `PassThrough` in `dev` and `Active` in `prod`.
- **Metrics & Alarms (`infra/nested/observability.yaml`):** Handlers emit CloudWatch EMF metrics (`MessagesSent`, `FanoutDeliveryErrors`, latency breakdowns) feeding a CloudWatch Dashboard and alarms on Lambda errors, SQS DLQ depth, and invariant violations.
