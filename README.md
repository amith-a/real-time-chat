# Real-Time Chat with Presence

A serverless real-time chat backend on AWS using DynamoDB single-table design, WebSocket API Gateway, Cognito JWT authentication, idempotent message sequencing, and bounded-concurrency room fan-out.

---

## Architecture Overview

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'fontFamily': 'Inter, system-ui, sans-serif', 'fontSize': '14px' }}}%%
flowchart LR
    classDef clientBox fill:#1e293b,stroke:#334155,stroke-width:2px,color:#f8fafc
    classDef authBox fill:#fef2f2,stroke:#ef4444,stroke-width:2px,color:#7f1d1d
    classDef edgeBox fill:#eff6ff,stroke:#3b82f6,stroke-width:2px,color:#1e3a8a
    classDef computeBox fill:#fff7ed,stroke:#f97316,stroke-width:2px,color:#7c2d12
    classDef dbBox fill:#f0fdf4,stroke:#22c55e,stroke-width:2px,color:#14532d

    Clients(["<b>Browser / WS Clients</b><br/>Native WebSocket + REST"]):::clientBox

    subgraph EdgeLayer["1. Edge & Authentication"]
        direction TB
        Cognito["<b>Amazon Cognito</b><br/>User Pool & JWT Issuer"]:::authBox
        WS["<b>API Gateway WebSocket</b><br/>WSS + Mgmt API Fan-Out (25x)"]:::edgeBox
        HTTP["<b>API Gateway HTTP API</b><br/>/users • /rooms • /messages"]:::edgeBox
    end

    subgraph ComputeLayer["2. Serverless Compute (Lambda)"]
        direction TB
        WSLambda["<b>WebSocket Handlers</b><br/>\$connect • $disconnect • $default<br/>sendMessage • heartbeat • typing • resume"]:::computeBox
        HTTPLambda["<b>REST Handlers</b><br/>Users • Rooms & Membership • History API"]:::computeBox
        AsyncLambda["<b>Async &amp; Scheduled Workers</b><br/>Presence Sweeper • FanoutRetry • FanoutReplay"]:::computeBox
    end

    subgraph AsyncLayer["3. Async Reliability &amp; Scheduling"]
        direction TB
        SQS["<b>Amazon SQS + DLQ</b><br/>Delivery &amp; Lookup Retries"]:::edgeBox
        EB["<b>Amazon EventBridge</b><br/>1-min Presence Sweeper"]:::edgeBox
    end

    subgraph DataLayer["4. Persistence &amp; Observability"]
        direction TB
        DDB[("<b>Amazon DynamoDB</b><br/>Single-Table + GSI1<br/><i>Optimistic Sequences &amp; Idempotency</i>")]:::dbBox
        Obs["<b>CloudWatch + X-Ray</b><br/>Structured Logs • EMF Metrics • Alarms"]:::authBox
    end

    Clients <== "WSS / Fan-Out Push" ==> WS
    Clients == "HTTPS" ==> HTTP
    Cognito -. "JWT Verify" .-> WS & HTTP

    WS --> WSLambda
    HTTP --> HTTPLambda

    WSLambda <--> DDB
    HTTPLambda <--> DDB
    WSLambda -- "Failed / Lookup Retries" --> SQS
    SQS --> AsyncLambda
    EB --> AsyncLambda
    AsyncLambda <--> DDB
    AsyncLambda -- "Retry Push" --> WS
    WSLambda & HTTPLambda & AsyncLambda -. "Logs / Metrics / Traces" .-> Obs
```

### Key Capabilities

- **Authentication:** Cognito JWT validation via Lambda Request Authorizer (`token` query parameter or `Authorization` header) and HTTP JWT Authorizer.
- **Connection & Presence:** Atomic `$connect` registration with presence counter, `CONN#<id>/OWNER` reverse lookup for `$disconnect`, `heartbeat` tracking (`lastHeartbeat`), and EventBridge-scheduled stale connection sweeping.
- **Rooms & Messaging:** Direct and group rooms with monotonic per-room sequence numbers, client idempotency keys, `typing` indicators, `resume` catch-up recovery, and paginated message history (`GET /rooms/{roomId}/messages`).
- **Bounded Fan-Out & SQS Retries:** Parallel DynamoDB lookups (`pMapSettled`, 10) and WebSocket deliveries (`pMapSettled`, 25) with 429 jittered retry, 410 stale pruning, and SQS + DLQ retries for both delivery and recipient-lookup failures.
- **Observability & IaC:** CloudFormation nested stacks (`infra/`) with GitHub Actions CI/CD (OIDC), structured JSON logging (`correlationId`, PII sanitization), CloudWatch EMF metrics/dashboard/alarms, and X-Ray tracing (`PassThrough` in `dev`, `Active` in `prod`).

---

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) v22+
- [Docker](https://www.docker.com/) (for DynamoDB Local integration tests)

### Install & Common Commands

```bash
npm install
```

| Command | Description |
| :--- | :--- |
| `npm run build` | Bundles Lambda handlers into `dist/` |
| `npm run typecheck` | Runs `tsc --noEmit` |
| `npm run test:unit` | Runs unit tests with Vitest |
| `npm run test:integration` | Runs integration tests against DynamoDB Local (`DYNAMODB_ENDPOINT=http://localhost:8000`) |
| `npm run lint` | Checks formatting and lint rules with Biome |
| `npm run format` | Formats files with Biome |
| `npm run lint:cfn` | Validates CloudFormation templates with `cfn-lint` (Docker) |
| `npm run benchmark:fanout` | Runs the live AWS multi-client 50-member fan-out benchmark |
| `npm run benchmark:load` | Runs the multi-connection WebSocket load test (`WS_URL`, `TABLE_NAME`, Cognito env vars) |

### Running Local Integration Tests

```powershell
docker compose up -d dynamodb-local
$env:DYNAMODB_ENDPOINT="http://localhost:8000"
npm run test:integration
```

### Browser Demo Client

Open [client/index.html](client/index.html) directly in any modern browser (no build step required), enter your deployed `wss://` WebSocket endpoint and a Cognito JWT token, and test live messaging, heartbeats, presence, sequence tracking, gap detection, and `resume` catch-up.

### Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) or run:

```bash
bash scripts/deploy/deploy.sh dev
```

---

## Architecture & Design Tradeoffs

### Core Technology Choices

- **Why DynamoDB & Single-Table Design:** Access patterns are known upfront (room-centric message queries, user-to-connection lookups, user-to-room membership). Single-table design (`PK`, `SK`, plus one `GSI1` for inverted user ↔ room queries) gives predictable single-digit-millisecond reads, serverless scaling (`PAY_PER_REQUEST`), and zero cluster management.
- **Why Not Redis Initially:** DynamoDB handles connections, presence counters, sequences, and message persistence in one datastore, avoiding VPC peering, NAT costs, and dual-write consistency bugs. Redis is only warranted if sub-millisecond ephemeral presence/pub-sub at much higher connection fan-out becomes a bottleneck.
- **Why API Gateway WebSocket + Lambda:** Native bidirectional WebSocket push without maintaining long-lived EC2/ECS socket servers; Lambda scales per event and integrates directly with Cognito, DynamoDB, SQS, and CloudWatch.

### Data & Consistency Decisions

- **Room-Based 1:1 Conversations:** Direct chats use deterministic room IDs (`SHA-256(min(userA, userB) + "#" + max(userA, userB))`), unifying 1:1 and group rooms under one schema, sequence counter, authorization check, and history API.
- **Zero-Padded Sort Keys:** Messages use `SK = MSG#<10-digit-zero-padded-seq>` because DynamoDB sorts strings lexically (`MSG#10` would sort before `MSG#2` without zero-padding).
- **Optimistic Concurrency & `TransactWriteItems`:** Concurrent writers allocate per-room sequence numbers safely and atomically commit the sequence update, `MSG#` item, and `IDEM#<clientMessageId>` idempotency record in a single transaction.
- **Delivery & Ordering Guarantees:**
  - **At-least-once delivery** with idempotent persistence (`clientMessageId`).
  - **Sequence ordering ≠ network arrival ordering:** Server-assigned `sequenceNumber` defines canonical room order; the client (`RoomSequenceTracker` in [client/room-sync.ts](client/room-sync.ts)) buffers out-of-order frames, detects gaps, and recovers missed messages via `resume`.
- **Presence & TTL:** `lastHeartbeat` is the source of truth for active connections. DynamoDB `ttl` is strictly background garbage collection, never presence state. The EventBridge sweeper scan is acceptable at initial project scale and avoids maintaining a separate active-connection time-bucket index until scale requires it.

### Fan-Out Scaling & AWS Limits

- **Members → Connections Fan-Out:** `sendMessage` queries room members (`GSI1`) and resolves each member's connections (`1 + N` DynamoDB queries, bounded at `10` concurrent queries), then pushes via Management API (`25` concurrent sends). In live AWS benchmarks (50 members, 100 rounds), this achieved **100% delivery (4,900/4,900 frames)** with `2,016 ms` p50 / `2,914 ms` p95 all-recipient E2E latency. For very large rooms (hundreds/thousands of members), maintaining per-room connection projections or offloading fan-out workers would reduce per-message read amplification.
- **AWS Service Limits & Cost Profile:**
  - **API Gateway WebSocket:** 2-hour max connection duration (clients proactively reconnect at 110 min), 10-minute idle timeout (mitigated by 30s heartbeats), default 500 req/s Management API rate limit (mitigated by bounded concurrency `25`, 429 jittered backoff, and SQS retry queue).
  - **DynamoDB / Lambda / SQS / CloudWatch:** Serverless pay-per-use (`PAY_PER_REQUEST` DynamoDB, Lambda invocations/duration, SQS requests, CloudWatch logs/metrics). X-Ray active tracing is enabled in `prod` (`Active`) and disabled in `dev` (`PassThrough`) to avoid unnecessary dev tracing costs.

---

## Documentation

- [System Architecture](docs/architecture.md)
- [Project Structure](docs/project-structure.md)
- [Single-Table DynamoDB Key Schema](docs/dynamodb-keys.md)
- [Room Fan-Out Architecture & Benchmarks](docs/fanout-benchmarks.md) (`50`-member AWS `p50`/`p95` results)
- [DynamoDB Access Patterns](docs/access-pattern.md)
- [DynamoDB Implementation Guidelines](docs/dynamodb-implementation-guidelines.md)
- [WebSocket Authentication](docs/websocket-auth.md)
