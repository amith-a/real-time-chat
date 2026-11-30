import type { APIGatewayProxyWebsocketHandlerV2 } from 'aws-lambda';
import { getConnectionOwner, getPresence, removeConnection } from '../../repositories';
import {
  broadcastPresenceChange,
  createRequestLogger,
  emitEmfMetrics,
  extractWebSocketCorrelationId,
  formatResponse,
  getWebSocketContext,
  handleError,
} from '../../shared';

export const handler: APIGatewayProxyWebsocketHandlerV2 = async (event, context) => {
  const correlationId = extractWebSocketCorrelationId(event);
  const log = createRequestLogger(event, context, '$disconnect', correlationId);

  try {
    const { connectionId } = getWebSocketContext(event);

    log.info('WebSocket client disconnected', { event: 'disconnect' });

    // Only attempt database cleanup if TABLE_NAME is configured
    if (process.env.TABLE_NAME) {
      let resolvedUserId: string | undefined;
      try {
        resolvedUserId = await getConnectionOwner(connectionId);

        if (resolvedUserId) {
          log.info('Connection owner resolved for $disconnect', {
            event: 'disconnect_owner_resolved',
            connectionId,
            userId: resolvedUserId,
          });

          const removeResult = await removeConnection({ userId: resolvedUserId, connectionId });

          if (removeResult === 'REMOVED') {
            log.info('Connection removed during $disconnect', {
              event: 'disconnect_connection_removed',
              connectionId,
              userId: resolvedUserId,
            });
          } else {
            log.info('Connection was already removed before $disconnect', {
              event: 'disconnect_connection_already_removed',
              connectionId,
              userId: resolvedUserId,
            });
          }

          if (removeResult === 'REMOVED' && process.env.API_GATEWAY_MANAGEMENT_ENDPOINT) {
            try {
              const presence = await getPresence(resolvedUserId, true);
              if (!presence.online) {
                await broadcastPresenceChange({
                  userId: resolvedUserId,
                  status: 'offline',
                  lastSeenAt: presence.lastSeenAt ?? new Date().toISOString(),
                  maxRetries: 1,
                });
              }
            } catch (presenceError) {
              log.warn('Failed to broadcast offline presence on $disconnect', {
                userId: resolvedUserId,
                error:
                  presenceError instanceof Error ? presenceError.message : String(presenceError),
              });
            }
          }
        } else {
          log.warn('Unable to resolve owner for disconnected connection', {
            event: 'disconnect_owner_missing',
            connectionId,
          });
        }
      } catch (dbError) {
        // If removeConnection exhausts its retries on TransactionConflict or transient errors,
        // log the error and leave cleanup to the sweeper, because API Gateway ignores $disconnect responses.
        log.error(
          'Failed to remove connection during $disconnect; leaving to sweeper',
          dbError instanceof Error ? dbError : new Error(String(dbError)),
          {
            event: 'presence_invariant_violation',
            outcome: 'disconnect_cleanup_failed',
            connectionId,
            ...(resolvedUserId && { userId: resolvedUserId }),
          },
        );
      }
    }

    emitEmfMetrics({
      metrics: [{ name: 'ConnectionEvents', unit: 'Count', value: 1 }],
      dimensions: { Service: 'real-time-chat', Event: 'disconnect' },
      properties: { correlationId },
    });

    return formatResponse(200, 'Disconnected');
  } catch (error) {
    return handleError(error, log);
  }
};
