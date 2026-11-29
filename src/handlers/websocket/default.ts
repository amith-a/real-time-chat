import type { APIGatewayProxyWebsocketHandlerV2 } from 'aws-lambda';
import {
  createRequestLogger,
  formatResponse,
  getRouteKey,
  getWebSocketContext,
  handleError,
} from '../../shared';

export const handler: APIGatewayProxyWebsocketHandlerV2 = async (event, context) => {
  const log = createRequestLogger(event, context, getRouteKey(event));

  try {
    getWebSocketContext(event);

    log.warn('Unhandled WebSocket route invocation');

    return formatResponse(200, {
      message: 'Unknown action',
    });
  } catch (error) {
    return handleError(error, log);
  }
};
