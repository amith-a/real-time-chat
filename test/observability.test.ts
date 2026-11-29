import type { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, SQSEvent, SQSRecord } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler as fanoutRetryHandler } from '../src/handlers/sqs/fanoutRetry';
import { handler as sendMessageHandler } from '../src/handlers/websocket/sendMessage';
import * as repositories from '../src/repositories';
import * as shared from '../src/shared';
import {
  createRequestLogger,
  emitEmfMetrics,
  extractHttpCorrelationId,
  extractWebSocketCorrelationId,
  Logger,
  resetConnectionRateLimits,
  resetSqsClient,
  setSqsClient,
} from '../src/shared';
import {
  createMockEvent,
  type ExpectedResponse,
  mockCallback,
  mockContext,
} from './handlers/websocket/helpers';

describe('Observability: Correlation IDs, X-Ray Trace Context & EMF Metrics', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      TABLE_NAME: 'test-table',
      ENVIRONMENT: 'dev',
      API_GATEWAY_MANAGEMENT_ENDPOINT: 'https://test-api.execute-api.ap-south-1.amazonaws.com/dev',
      FANOUT_RETRY_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/123456789012/fanout-retry',
    };
    resetConnectionRateLimits();
    resetSqsClient();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetConnectionRateLimits();
    resetSqsClient();
    vi.restoreAllMocks();
  });

  it('extracts HTTP correlationId from x-correlation-id or x-request-id headers with fallback', () => {
    const withHeader = {
      headers: { 'X-Correlation-Id': 'corr-http-123' },
      requestContext: { requestId: 'req-fallback' },
    } as unknown as APIGatewayProxyEventV2;
    expect(extractHttpCorrelationId(withHeader)).toBe('corr-http-123');

    const withReqId = {
      headers: {},
      requestContext: { requestId: 'req-fallback' },
    } as unknown as APIGatewayProxyEventV2;
    expect(extractHttpCorrelationId(withReqId)).toBe('req-fallback');
  });

  it('extracts WebSocket correlationId from payload first, then requestContext', () => {
    const event = createMockEvent({ routeKey: 'sendMessage', connectionId: 'conn-1' });
    expect(extractWebSocketCorrelationId(event, 'client-corr-99')).toBe('client-corr-99');
    expect(extractWebSocketCorrelationId(event)).toBe('req-123');
  });

  it('createRequestLogger binds requestId, awsRequestId, connectionId, routeKey, and userId for WebSocket events', () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const event = createMockEvent({
      routeKey: 'sendMessage',
      connectionId: 'conn-ws-1',
      authorizer: { userId: 'alice' },
    });
    const log = createRequestLogger(event, { awsRequestId: 'lambda-aws-req-1' } as never);
    log.info('WS log');

    const entry = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
    expect(entry.context).toMatchObject({
      correlationId: 'req-123',
      requestId: 'req-123',
      awsRequestId: 'lambda-aws-req-1',
      connectionId: 'conn-ws-1',
      routeKey: 'sendMessage',
      userId: 'alice',
    });
  });

  it('attaches X-Ray _X_AMZN_TRACE_ID automatically to structured logs', () => {
    process.env._X_AMZN_TRACE_ID =
      'Root=1-67470000-abcdef0123456789;Parent=1234567890abcdef;Sampled=1';
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const log = new Logger({ correlationId: 'corr-trace-1' });
    log.info('Traceable event', { roomId: 'room-1' });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const entry = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
    expect(entry.context.correlationId).toBe('corr-trace-1');
    expect(entry.context.traceId).toBe(process.env._X_AMZN_TRACE_ID);
  });

  it('emits valid CloudWatch Embedded Metric Format (EMF) payload', () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    emitEmfMetrics({
      metrics: [
        { name: 'MessagesSent', unit: 'Count', value: 1 },
        { name: 'FanoutDeliveryErrors', unit: 'Count', value: 0 },
      ],
      dimensions: { Service: 'real-time-chat' },
      properties: { correlationId: 'corr-emf-1' },
      timestampMs: 1700000000000,
    });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const emf = JSON.parse(String(stdoutSpy.mock.calls[0][0]));
    expect(emf._aws.Timestamp).toBe(1700000000000);
    expect(emf._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'RealTimeChat/dev',
      Dimensions: [['Service']],
      Metrics: [
        { Name: 'MessagesSent', Unit: 'Count' },
        { Name: 'FanoutDeliveryErrors', Unit: 'Count' },
      ],
    });
    expect(emf.MessagesSent).toBe(1);
    expect(emf.FanoutDeliveryErrors).toBe(0);
    expect(emf.correlationId).toBe('corr-emf-1');
  });

  it('propagates correlationId from sendMessage -> ACK -> delivery -> SQS retry -> fanoutRetry', async () => {
    vi.spyOn(repositories, 'isMember').mockResolvedValue(true);
    vi.spyOn(repositories, 'listRoomMembers').mockResolvedValue([
      {
        PK: 'ROOM#room-1',
        SK: 'MEMBER#bob',
        GSI1PK: 'USER#bob',
        GSI1SK: 'ROOM#room-1',
        userId: 'bob',
        roomId: 'room-1',
        role: 'MEMBER',
        joinedAt: '2026-11-27T00:00:00Z',
      },
    ]);
    vi.spyOn(repositories, 'listUserConnections').mockResolvedValue([
      {
        PK: 'USER#bob',
        SK: 'CONN#conn-bob',
        userId: 'bob',
        connectionId: 'conn-bob',
        connectedAt: '2026-11-27T00:00:00Z',
        lastHeartbeat: '2026-11-27T00:00:00Z',
      },
    ]);
    vi.spyOn(repositories, 'createMessage').mockResolvedValue({
      duplicate: false,
      messageId: 'msg-corr',
      sequenceNumber: 1,
      createdAt: '2026-11-27T00:00:00.000Z',
    });

    const postSpy = vi
      .spyOn(shared, 'postToConnection')
      .mockRejectedValueOnce(new Error('503 Transient'))
      .mockResolvedValueOnce(true);

    const sqsSendMock = vi.fn().mockResolvedValue({
      Successful: [{ Id: '0', MessageId: 'sqs-1' }],
      Failed: [],
    });
    setSqsClient({ send: sqsSendMock } as unknown as SQSClient);

    const event = createMockEvent({
      routeKey: 'sendMessage',
      connectionId: 'conn-alice',
      authorizer: { userId: 'alice' },
      body: JSON.stringify({
        action: 'sendMessage',
        messageId: 'msg-corr',
        roomId: 'room-1',
        body: 'Trace me',
        correlationId: 'trace-e2e-777',
      }),
    });

    const res = (await sendMessageHandler(event, mockContext, mockCallback)) as ExpectedResponse;
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).correlationId).toBe('trace-e2e-777');

    // Delivery payload carried correlationId
    expect(postSpy.mock.calls[0][0].payload).toMatchObject({
      correlationId: 'trace-e2e-777',
    });

    // SQS retry message carried correlationId in body & MessageAttributes
    const batchCmd = sqsSendMock.mock.calls[0][0] as SendMessageBatchCommand;
    const entry = batchCmd.input.Entries?.[0];
    expect(entry?.MessageAttributes?.correlationId?.StringValue).toBe('trace-e2e-777');

    // fanoutRetry consumes it and delivers cleanly
    const sqsEvent: SQSEvent = {
      Records: [
        {
          messageId: 'sqs-1',
          receiptHandle: 'rh-1',
          body: entry?.MessageBody ?? '',
          attributes: { ApproximateReceiveCount: '1' } as SQSRecord['attributes'],
          messageAttributes: {},
          md5OfBody: 'md5',
          eventSource: 'aws:sqs',
          eventSourceARN: 'arn:aws:sqs:ap-south-1:123456789012:fanout-retry',
          awsRegion: 'ap-south-1',
        },
      ],
    };

    const retryRes = await fanoutRetryHandler(sqsEvent);
    expect(retryRes.batchItemFailures).toEqual([]);
    expect(postSpy).toHaveBeenCalledTimes(2);
  });
});
