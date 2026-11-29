import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';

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
