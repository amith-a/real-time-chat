import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyWebsocketEventV2, Context } from 'aws-lambda';
import { type Logger, logger } from './logger';

const CORRELATION_HEADER_KEYS = ['x-correlation-id', 'x-request-id'] as const;

export function getXRayTraceId(): string | undefined {
  const traceId = process.env._X_AMZN_TRACE_ID;
  return traceId && traceId.trim().length > 0 ? traceId.trim() : undefined;
}

export function extractHttpCorrelationId(event: APIGatewayProxyEventV2): string {
  const headers = event.headers ?? {};
  for (const [key, value] of Object.entries(headers)) {
    if (
      CORRELATION_HEADER_KEYS.includes(
        key.toLowerCase() as (typeof CORRELATION_HEADER_KEYS)[number],
      ) &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      return value.trim().slice(0, 128);
    }
  }
  return event.requestContext?.requestId || randomUUID();
}

export function extractWebSocketCorrelationId(
  event: APIGatewayProxyWebsocketEventV2,
  payloadCorrelationId?: string,
): string {
  if (typeof payloadCorrelationId === 'string' && payloadCorrelationId.trim().length > 0) {
    return payloadCorrelationId.trim().slice(0, 128);
  }
  return event.requestContext?.requestId || event.requestContext?.connectionId || randomUUID();
}

function isWebSocketEvent(
  event: APIGatewayProxyEventV2 | APIGatewayProxyWebsocketEventV2,
): event is APIGatewayProxyWebsocketEventV2 {
  const rc = event.requestContext as { connectionId?: unknown; http?: unknown } | undefined;
  return Boolean(rc && !rc.http && ('connectionId' in rc || 'routeKey' in rc));
}

/**
 * Creates a request-scoped Logger binding `correlationId`, `requestId`, `awsRequestId`,
 * and transport-specific fields (`connectionId`/`routeKey`/`userId` or `path`/`method`).
 */
export function createRequestLogger(
  event: APIGatewayProxyEventV2 | APIGatewayProxyWebsocketEventV2,
  context?: Context,
  defaultRouteKey?: string,
  correlationIdOverride?: string,
): Logger {
  const awsRequestId = context?.awsRequestId;

  if (isWebSocketEvent(event)) {
    const rc = event.requestContext as
      | {
          connectionId?: string;
          routeKey?: string;
          requestId?: string;
          authorizer?: { userId?: string; principalId?: string };
        }
      | undefined;
    const rawUserId = rc?.authorizer?.userId || rc?.authorizer?.principalId;
    const userId = typeof rawUserId === 'string' && rawUserId.trim() ? rawUserId.trim() : undefined;
    return logger.withContext({
      correlationId: correlationIdOverride ?? extractWebSocketCorrelationId(event),
      ...(rc?.requestId && { requestId: rc.requestId }),
      ...(awsRequestId && { awsRequestId }),
      connectionId: rc?.connectionId,
      routeKey: rc?.routeKey || defaultRouteKey,
      ...(userId && { userId }),
    });
  }

  const httpEvent = event as APIGatewayProxyEventV2;
  const jwtClaims = (
    httpEvent.requestContext as { authorizer?: { jwt?: { claims?: { sub?: string } } } } | undefined
  )?.authorizer?.jwt?.claims;
  const userId =
    typeof jwtClaims?.sub === 'string' && jwtClaims.sub.trim() ? jwtClaims.sub.trim() : undefined;

  return logger.withContext({
    correlationId: correlationIdOverride ?? extractHttpCorrelationId(httpEvent),
    path: httpEvent.rawPath,
    method: httpEvent.requestContext?.http?.method,
    requestId: httpEvent.requestContext?.requestId,
    ...(awsRequestId && { awsRequestId }),
    ...(userId && { userId }),
  });
}
