import type {
  APIGatewayProxyResultV2,
  APIGatewayProxyWebsocketEventV2,
  APIGatewayProxyWebsocketHandlerV2,
  Context,
} from 'aws-lambda';
import {
  createDirectRoom,
  createMessage,
  directRoomId,
  getUserProfile,
  isMember,
} from '../../repositories';
import {
  BadRequestError,
  checkConnectionRateLimit,
  createRequestLogger,
  DEFAULT_GATEWAY_CONCURRENCY,
  describeRetryTarget,
  emitEmfMetrics,
  enqueueFanoutRetries,
  extractWebSocketCorrelationId,
  type FanoutRetryMessage,
  ForbiddenError,
  formatResponse,
  getAuthenticatedUser,
  getWebSocketContext,
  handleError,
  InternalServerError,
  type LookupFanoutRetryMessage,
  type MessageAckPayload,
  type MessageDeliveryPayload,
  parseJsonBody,
  pMapSettled,
  postToConnection,
  resolveFanoutDestinations,
  type SendMessageInput,
  sendMessageSchema,
} from '../../shared';

const DEFAULT_TIMEOUT_BUFFER_MS = 2000;

export const handler: APIGatewayProxyWebsocketHandlerV2 = async (
  event: APIGatewayProxyWebsocketEventV2,
  context?: Context,
): Promise<APIGatewayProxyResultV2> => {
  let correlationId = extractWebSocketCorrelationId(event);
  let log = createRequestLogger(event, context, 'sendMessage');

  try {
    const { connectionId, domainName, stage } = getWebSocketContext(event);
    const { userId: senderId } = getAuthenticatedUser(event);

    const maxSendPerWindow = Number(process.env.SEND_MESSAGE_RATE_LIMIT_MAX ?? 30);
    const rateWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 10_000);
    checkConnectionRateLimit({
      connectionId,
      routeKey: 'sendMessage',
      maxRequests: Number.isFinite(maxSendPerWindow) ? maxSendPerWindow : 30,
      windowMs: Number.isFinite(rateWindowMs) ? rateWindowMs : 10_000,
    });

    const rawBody = parseJsonBody<unknown>(event);
    const parseResult = sendMessageSchema.safeParse(rawBody);

    if (!parseResult.success) {
      const issues = parseResult.error.issues.map((i) => i.message).join('; ');
      throw new BadRequestError(`Validation failed: ${issues}`);
    }

    const {
      messageId,
      recipientUserId,
      roomId: rawRoomId,
      body,
      messageType,
      correlationId: payloadCorrelationId,
    }: SendMessageInput = parseResult.data;

    if (payloadCorrelationId) {
      correlationId = extractWebSocketCorrelationId(event, payloadCorrelationId);
      log = log.withContext({ correlationId });
    }

    let targetRoomId: string;
    const startTime = Date.now();
    let membershipLookupDurationMs = 0;
    let connectionResolutionDurationMs = 0;
    let messagePersistDurationMs = 0;
    let deliveryDurationMs = 0;

    if (recipientUserId) {
      if (recipientUserId === senderId) {
        throw new BadRequestError('Cannot send a direct message to yourself');
      }

      targetRoomId = directRoomId(senderId, recipientUserId);

      // Check both memberships before creating or reusing the direct room
      const [senderIsMember, recipientIsMember] = await Promise.all([
        isMember(senderId, targetRoomId),
        isMember(recipientUserId, targetRoomId),
      ]);

      if (senderIsMember !== recipientIsMember) {
        throw new InternalServerError('Direct room exists but is incomplete', {
          roomId: targetRoomId,
          senderId,
          recipientUserId,
          senderIsMember,
          recipientIsMember,
        });
      }

      if (!senderIsMember) {
        const recipient = await getUserProfile(recipientUserId, true);
        if (!recipient) {
          throw new BadRequestError(`Recipient user ${recipientUserId} does not exist`);
        }
        await createDirectRoom({ userA: senderId, userB: recipientUserId });
      }
    } else if (rawRoomId) {
      targetRoomId = rawRoomId;
      const memberLookupStart = Date.now();
      const isUserMember = await isMember(senderId, targetRoomId);
      membershipLookupDurationMs = Date.now() - memberLookupStart;
      if (!isUserMember) {
        throw new ForbiddenError('You are not a member of this room');
      }
    } else {
      throw new BadRequestError('Either recipientUserId or roomId must be provided');
    }

    // 1. Persist message and allocate sequence number idempotently FIRST
    const persistStart = Date.now();
    const result = await createMessage({
      roomId: targetRoomId,
      senderId,
      clientMessageId: messageId,
      content: body,
      messageType,
    });
    messagePersistDurationMs = Date.now() - persistStart;

    const endpoint =
      process.env.API_GATEWAY_MANAGEMENT_ENDPOINT || `https://${domainName}/${stage}`;

    let destinations: Array<{ connectionId: string; userId: string }> = [];

    let deliveredCount = 0;
    let failedCount = 0;
    let staleCount = 0;
    let errorCount = 0;
    let queuedRetryCount = 0;
    let unrecoveredRetryCount = 0;

    // 2. If not a duplicate replay, look up recipients and deliver; delivery errors must not fail the ACK
    if (!result.duplicate) {
      const deliveryPayload: MessageDeliveryPayload = {
        action: 'message',
        roomId: targetRoomId,
        sequenceNumber: result.sequenceNumber,
        messageId,
        senderId,
        body,
        messageType: result.message?.messageType ?? messageType,
        createdAt: result.createdAt,
        correlationId,
      };

      const failedDeliveries: FanoutRetryMessage[] = [];
      const toLookupRetryItem = (
        reason: string,
        targetUserIds?: string[],
      ): LookupFanoutRetryMessage => ({
        type: 'lookup',
        endpoint,
        payload: deliveryPayload,
        roomId: targetRoomId,
        messageId,
        sequenceNumber: result.sequenceNumber,
        excludeConnectionId: connectionId,
        ...(targetUserIds && targetUserIds.length > 0 && { targetUserIds }),
        failedAt: new Date().toISOString(),
        reason,
        correlationId,
      });

      try {
        const resolutionStart = Date.now();
        const resolution = await resolveFanoutDestinations({
          roomId: targetRoomId,
          targetUserIds: recipientUserId ? [recipientUserId, senderId] : undefined,
          excludeConnectionId: connectionId,
        });
        membershipLookupDurationMs += resolution.membershipLookupDurationMs;
        destinations = resolution.destinations;
        connectionResolutionDurationMs = Date.now() - resolutionStart;

        if (resolution.failedUserIds.length > 0) {
          errorCount += resolution.failedUserIds.length;
          failedCount += resolution.failedUserIds.length;
          log.warn('Partial recipient connection lookup failure; queuing lookup retry', {
            roomId: targetRoomId,
            messageId,
            failedUserIds: resolution.failedUserIds,
          });
          failedDeliveries.push(
            toLookupRetryItem('ConnectionLookupFailed', resolution.failedUserIds),
          );
        }

        if (destinations.length > 0) {
          const deliveryStart = Date.now();

          const rawTimeoutBuffer = Number(
            process.env.FANOUT_TIMEOUT_BUFFER_MS ?? DEFAULT_TIMEOUT_BUFFER_MS,
          );
          const timeoutBufferMs = Number.isFinite(rawTimeoutBuffer)
            ? rawTimeoutBuffer
            : DEFAULT_TIMEOUT_BUFFER_MS;
          const isNearTimeout =
            typeof context?.getRemainingTimeInMillis === 'function' &&
            context.getRemainingTimeInMillis() <= timeoutBufferMs;

          const toRetryItem = (
            dest: { connectionId: string; userId: string },
            reason: string,
          ): FanoutRetryMessage => ({
            connectionId: dest.connectionId,
            userId: dest.userId,
            endpoint,
            payload: deliveryPayload,
            roomId: targetRoomId,
            messageId,
            sequenceNumber: result.sequenceNumber,
            failedAt: new Date().toISOString(),
            reason,
            correlationId,
          });

          if (isNearTimeout) {
            errorCount += destinations.length;
            failedCount += destinations.length;
            for (const dest of destinations) {
              failedDeliveries.push(toRetryItem(dest, 'LambdaTimeoutApproaching'));
            }
            log.warn('Lambda approaching timeout before fan-out; offloading destinations to SQS', {
              roomId: targetRoomId,
              messageId,
              remainingTimeMs: context.getRemainingTimeInMillis(),
              destinationCount: destinations.length,
            });
          } else {
            const deliveryResults = await pMapSettled(
              destinations,
              (dest) =>
                postToConnection({
                  connectionId: dest.connectionId,
                  userId: dest.userId,
                  payload: deliveryPayload,
                  endpoint,
                }),
              DEFAULT_GATEWAY_CONCURRENCY,
            );
            deliveryDurationMs = Date.now() - deliveryStart;

            for (let i = 0; i < deliveryResults.length; i++) {
              const deliveryResult = deliveryResults[i];
              const dest = destinations[i];

              if (deliveryResult.status === 'fulfilled') {
                if (deliveryResult.value === true) {
                  deliveredCount++;
                } else {
                  staleCount++;
                  failedCount++;
                }
              } else {
                errorCount++;
                failedCount++;

                const reason = deliveryResult.reason;
                const reasonMessage = reason instanceof Error ? reason.message : String(reason);
                log.warn('Delivery failure to connection', {
                  connectionId: dest.connectionId,
                  targetUserId: dest.userId,
                  errorName: reason instanceof Error ? reason.name : 'UnknownError',
                  errorMessage: reasonMessage,
                });

                failedDeliveries.push(toRetryItem(dest, reasonMessage));
              }
            }
          }
        }
      } catch (deliveryError) {
        const reasonMessage =
          deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
        errorCount++;
        failedCount++;
        failedDeliveries.push(
          toLookupRetryItem(
            reasonMessage,
            recipientUserId ? [recipientUserId, senderId] : undefined,
          ),
        );
        log.error(
          'Recipient lookup or fan-out delivery failed after message persistence; queuing lookup retry and returning ACK',
          deliveryError instanceof Error ? deliveryError : new Error(reasonMessage),
          {
            roomId: targetRoomId,
            messageId,
            sequenceNumber: result.sequenceNumber,
          },
        );
      }

      if (failedDeliveries.length > 0) {
        if (!process.env.FANOUT_RETRY_QUEUE_URL) {
          unrecoveredRetryCount = failedDeliveries.length;
          log.error(
            'FANOUT_RETRY_QUEUE_URL is not configured; failed deliveries cannot be queued for retry',
            undefined,
            {
              roomId: targetRoomId,
              messageId,
              sequenceNumber: result.sequenceNumber,
              unrecoveredRetryCount,
              failedTargets: failedDeliveries.map((d) => describeRetryTarget(d)),
            },
          );
        } else {
          try {
            const enqueueResult = await enqueueFanoutRetries(failedDeliveries);
            queuedRetryCount = enqueueResult.enqueued;
            unrecoveredRetryCount = enqueueResult.failed;

            if (enqueueResult.failed > 0) {
              log.error('Some failed fan-out deliveries could not be queued to SQS', undefined, {
                roomId: targetRoomId,
                messageId,
                sequenceNumber: result.sequenceNumber,
                queuedRetryCount,
                unrecoveredRetryCount,
                failedTargets: enqueueResult.failedItems.map((d) => describeRetryTarget(d)),
              });
            }
          } catch (sqsError) {
            unrecoveredRetryCount = failedDeliveries.length;
            log.error(
              'Failed to enqueue failed fan-out deliveries to SQS',
              sqsError instanceof Error ? sqsError : new Error(String(sqsError)),
              {
                roomId: targetRoomId,
                messageId,
                sequenceNumber: result.sequenceNumber,
                unrecoveredRetryCount,
                failedTargets: failedDeliveries.map((d) => describeRetryTarget(d)),
              },
            );
          }
        }
      }
    }

    const totalDurationMs = Date.now() - startTime;

    const ackPayload: MessageAckPayload = {
      action: 'ack',
      messageId,
      roomId: targetRoomId,
      sequenceNumber: result.sequenceNumber,
      createdAt: result.createdAt,
      isDuplicate: result.duplicate,
      correlationId,
    };

    emitEmfMetrics({
      metrics: [
        { name: 'MessagesSent', unit: 'Count', value: result.duplicate ? 0 : 1 },
        { name: 'FanoutDeliveryErrors', unit: 'Count', value: errorCount },
      ],
      dimensions: { Service: 'real-time-chat' },
      properties: {
        correlationId,
        roomId: targetRoomId,
        sequenceNumber: result.sequenceNumber,
        queuedRetryCount,
        unrecoveredRetryCount,
      },
    });

    log.info('Message processed successfully', {
      event: 'fanout_complete',
      senderId,
      roomId: targetRoomId,
      sequenceNumber: result.sequenceNumber,
      isDuplicate: result.duplicate,
      recipientCount: destinations.length,
      deliveredCount,
      failedCount,
      staleCount,
      errorCount,
      queuedRetryCount,
      unrecoveredRetryCount,
      metrics: {
        membershipLookupDurationMs,
        connectionResolutionDurationMs,
        messagePersistDurationMs,
        deliveryDurationMs,
        totalDurationMs,
      },
    });

    return formatResponse(200, ackPayload);
  } catch (error) {
    return handleError(error, log);
  }
};
