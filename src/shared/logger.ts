/**
 * Structured JSON Logger for AWS Lambda and CloudWatch Logs.
 * Automatically redacts tokens, secrets, and authorization parameters.
 */

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type ConfiguredLogLevel = LogLevel | 'SILENT';

const LOG_LEVEL_PRIORITY: Record<ConfiguredLogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
  SILENT: 4,
};

function shouldLog(level: LogLevel): boolean {
  const configured = (process.env.LOG_LEVEL ?? 'INFO').toUpperCase();
  const threshold = Object.hasOwn(LOG_LEVEL_PRIORITY, configured)
    ? LOG_LEVEL_PRIORITY[configured as ConfiguredLogLevel]
    : LOG_LEVEL_PRIORITY.INFO;
  return LOG_LEVEL_PRIORITY[level] >= threshold;
}

const SENSITIVE_KEY_REGEX =
  /(?:token|secret|password|authorization|api[-_]?key|cookie|credential|^(?:email|content|body)$)/i;

const TOKEN_URL_REGEX =
  /([?&](?:id_?token|access_?token|refresh_?token|token|authorization)=)[^&\s"]+/gi;

const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

export const MAX_LOG_STRING_LENGTH = 8192;
export const MAX_LOG_ARRAY_LENGTH = 50;

/**
 * Recursively sanitizes data before logging.
 *
 * - Redacts sensitive object keys.
 * - Redacts tokens in URL query parameters.
 * - Handles circular references.
 * - Converts BigInt and Date values.
 * - Handles Error objects and their causes.
 */
export function sanitize(data: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof data === 'string') {
    const redacted = data
      .replace(TOKEN_URL_REGEX, '$1[REDACTED]')
      .replace(JWT_REGEX, '[REDACTED_JWT]');
    if (redacted.length > MAX_LOG_STRING_LENGTH) {
      return `${redacted.slice(0, MAX_LOG_STRING_LENGTH)}... [truncated]`;
    }
    return redacted;
  }

  if (typeof data === 'bigint') {
    return data.toString();
  }

  if (data === null || typeof data !== 'object') {
    return data;
  }

  if (seen.has(data)) {
    return '[Circular]';
  }

  seen.add(data);

  try {
    if (data instanceof Date) {
      return data.toISOString();
    }

    if (data instanceof Error) {
      const errObj = data as Error & {
        code?: unknown;
        statusCode?: unknown;
        details?: unknown;
        $metadata?: unknown;
        CancellationReasons?: unknown;
      };
      return {
        name: sanitize(data.name, seen),
        message: sanitize(data.message, seen),
        stack: sanitize(data.stack, seen),
        ...(errObj.code !== undefined && { code: sanitize(errObj.code, seen) }),
        ...(errObj.statusCode !== undefined && { statusCode: sanitize(errObj.statusCode, seen) }),
        ...(errObj.details !== undefined && { details: sanitize(errObj.details, seen) }),
        ...(errObj.$metadata !== undefined && { $metadata: sanitize(errObj.$metadata, seen) }),
        ...(errObj.CancellationReasons !== undefined && {
          CancellationReasons: sanitize(errObj.CancellationReasons, seen),
        }),
        ...(data.cause !== undefined && {
          cause: sanitize(data.cause, seen),
        }),
      };
    }

    if (Array.isArray(data)) {
      if (data.length > MAX_LOG_ARRAY_LENGTH) {
        const sliced = data.slice(0, MAX_LOG_ARRAY_LENGTH).map((item) => sanitize(item, seen));
        sliced.push(`... [truncated ${data.length - MAX_LOG_ARRAY_LENGTH} more items]`);
        return sliced;
      }
      return data.map((item) => sanitize(item, seen));
    }

    const out: Record<string, unknown> = Object.create(null);

    for (const [key, value] of Object.entries(data)) {
      out[key] = SENSITIVE_KEY_REGEX.test(key) ? '[REDACTED]' : sanitize(value, seen);
    }

    return out;
  } finally {
    seen.delete(data);
  }
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  context?: Record<string, unknown>;
  error?: {
    name: string;
    message: string;
    stack?: string;
    code?: unknown;
    statusCode?: unknown;
    details?: unknown;
    $metadata?: unknown;
    CancellationReasons?: unknown;
    cause?: unknown;
  };
}

export class Logger {
  private boundContext: Record<string, unknown>;

  constructor(boundContext: Record<string, unknown> = {}) {
    this.boundContext = boundContext;
  }

  /**
   * Creates a child logger with bound context.
   * Example: connectionId, routeKey.
   */
  public withContext(context: Record<string, unknown>): Logger {
    return new Logger({
      ...this.boundContext,
      ...context,
    });
  }

  private write(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
    err?: Error,
  ): void {
    const mergedContext = {
      ...this.boundContext,
      ...(context || {}),
    };
    const traceId = process.env._X_AMZN_TRACE_ID?.trim();
    if (traceId && !('traceId' in mergedContext)) {
      mergedContext.traceId = traceId;
    }

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message: sanitize(message) as string,
    };

    if (Object.keys(mergedContext).length > 0) {
      entry.context = sanitize(mergedContext) as Record<string, unknown>;
    }

    if (err instanceof Error) {
      entry.error = sanitize(err) as LogEntry['error'];
    }

    const output = JSON.stringify(entry);

    if (level === 'ERROR') {
      process.stderr.write(`${output}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
  }

  public debug(message: string, context?: Record<string, unknown>): void {
    if (shouldLog('DEBUG')) {
      this.write('DEBUG', message, context);
    }
  }

  public info(message: string, context?: Record<string, unknown>): void {
    if (shouldLog('INFO')) {
      this.write('INFO', message, context);
    }
  }

  public warn(message: string, context?: Record<string, unknown>): void {
    if (shouldLog('WARN')) {
      this.write('WARN', message, context);
    }
  }

  public error(message: string, err?: Error, context?: Record<string, unknown>): void {
    if (shouldLog('ERROR')) {
      this.write('ERROR', message, context, err);
    }
  }
}

export const logger = new Logger();
