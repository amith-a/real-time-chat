import { describe, expect, it } from 'vitest';
import {
  InternalServerError,
  Logger,
  MAX_LOG_ARRAY_LENGTH,
  MAX_LOG_STRING_LENGTH,
  sanitize,
} from '../src/shared';

describe('sanitize', () => {
  it('redacts sensitive object keys', () => {
    const result = sanitize({
      accessToken: 'jwt-secret',
      refresh_token: 'refresh-secret',
      password: 'mypassword',
      clientSecret: 'secret-value',
      connectionId: 'connection-123',
    });

    expect(result).toEqual({
      accessToken: '[REDACTED]',
      refresh_token: '[REDACTED]',
      password: '[REDACTED]',
      clientSecret: '[REDACTED]',
      connectionId: 'connection-123',
    });
  });

  it('redacts tokens in URL query parameters', () => {
    const result = sanitize('wss://example.com/dev?token=abc123&other=value');

    expect(result).toBe('wss://example.com/dev?token=[REDACTED]&other=value');
  });

  it('handles circular references', () => {
    const data: Record<string, unknown> = {
      connectionId: 'abc123',
    };

    data.self = data;

    const result = sanitize(data) as Record<string, unknown>;

    expect(result.connectionId).toBe('abc123');
    expect(result.self).toBe('[Circular]');
  });

  it('handles repeated references without marking them circular', () => {
    const shared = { connectionId: 'abc123' };

    const result = sanitize({
      first: shared,
      second: shared,
    }) as Record<string, unknown>;

    expect(result.first).toEqual({ connectionId: 'abc123' });
    expect(result.second).toEqual({ connectionId: 'abc123' });
  });

  it('converts BigInt to string', () => {
    expect(sanitize(12345678901234567890n)).toBe('12345678901234567890');
  });

  it('converts Date to ISO string', () => {
    const date = new Date('2026-11-22T10:00:00.000Z');

    expect(sanitize(date)).toBe('2026-11-22T10:00:00.000Z');
  });

  it('sanitizes Error objects and their causes', () => {
    const cause = new Error('Underlying failure');
    const error = new Error('Request failed', { cause });

    const result = sanitize(error) as {
      name: string;
      message: string;
      cause: { message: string };
    };

    expect(result.name).toBe('Error');
    expect(result.message).toBe('Request failed');
    expect(result.cause.message).toBe('Underlying failure');
  });

  it('redacts Authorization query parameters in URLs', () => {
    expect(sanitize('wss://example.com/dev?Authorization=BearerSecret123&room=1')).toBe(
      'wss://example.com/dev?Authorization=[REDACTED]&room=1',
    );
    expect(sanitize('wss://example.com/dev?authorization=Secret456')).toBe(
      'wss://example.com/dev?authorization=[REDACTED]',
    );
  });

  it('filters log output according to LOG_LEVEL threshold', () => {
    const origLevel = process.env.LOG_LEVEL;
    const origStdout = process.stdout.write;
    const origStderr = process.stderr.write;
    const stdoutMessages: string[] = [];
    const stderrMessages: string[] = [];

    process.stdout.write = ((chunk: unknown) => {
      stdoutMessages.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      stderrMessages.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const log = new Logger();
      process.env.LOG_LEVEL = 'WARN';
      log.debug('d1');
      log.info('i1');
      log.warn('w1');
      log.error('e1');

      expect(stdoutMessages).toHaveLength(1);
      expect(JSON.parse(stdoutMessages[0]).level).toBe('WARN');
      expect(stderrMessages).toHaveLength(1);
      expect(JSON.parse(stderrMessages[0]).level).toBe('ERROR');

      stdoutMessages.length = 0;
      stderrMessages.length = 0;
      process.env.LOG_LEVEL = 'SILENT';
      log.debug('d2');
      log.info('i2');
      log.warn('w2');
      log.error('e2');
      expect(stdoutMessages).toHaveLength(0);
      expect(stderrMessages).toHaveLength(0);
    } finally {
      process.stdout.write = origStdout;
      process.stderr.write = origStderr;
      if (origLevel === undefined) {
        delete process.env.LOG_LEVEL;
      } else {
        process.env.LOG_LEVEL = origLevel;
      }
    }
  });

  it('preserves AppError and AWS SDK error metadata while redacting sensitive details', () => {
    const appErr = new InternalServerError('Presence invariant violated', {
      userId: 'u1',
      email: 'u1@example.com',
      reasons: ['ConditionalCheckFailed'],
    });
    const sdkErr = Object.assign(appErr, {
      $metadata: { httpStatusCode: 400, requestId: 'aws-req-1' },
      CancellationReasons: [{ Code: 'ConditionalCheckFailed', Message: 'Failed' }],
    });

    const sanitized = sanitize(sdkErr) as Record<string, unknown>;
    expect(sanitized.code).toBe('INTERNAL_ERROR');
    expect(sanitized.statusCode).toBe(500);
    expect(sanitized.details).toEqual({
      userId: 'u1',
      email: '[REDACTED]',
      reasons: ['ConditionalCheckFailed'],
    });
    expect(sanitized.$metadata).toEqual({ httpStatusCode: 400, requestId: 'aws-req-1' });
    expect(sanitized.CancellationReasons).toEqual([
      { Code: 'ConditionalCheckFailed', Message: 'Failed' },
    ]);
  });

  it('redacts email/content/body keys and raw JWTs in free text', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.signature1234567890';
    const sanitized = sanitize({
      email: 'alice@example.com',
      content: 'secret message',
      body: 'hello world',
      bodyPreview: '{"invalid":',
      contentType: 'application/json',
      note: `Bearer ${jwt} failed`,
    }) as Record<string, unknown>;

    expect(sanitized.email).toBe('[REDACTED]');
    expect(sanitized.content).toBe('[REDACTED]');
    expect(sanitized.body).toBe('[REDACTED]');
    expect(sanitized.bodyPreview).toBe('{"invalid":');
    expect(sanitized.contentType).toBe('application/json');
    expect(sanitized.note).toBe('Bearer [REDACTED_JWT] failed');
  });

  it('truncates oversized strings and caps long arrays', () => {
    const longString = 'x'.repeat(MAX_LOG_STRING_LENGTH + 500);
    const sanitizedStr = sanitize(longString) as string;
    expect(sanitizedStr.length).toBeLessThan(MAX_LOG_STRING_LENGTH + 30);
    expect(sanitizedStr.endsWith('... [truncated]')).toBe(true);

    const longArray = Array.from({ length: MAX_LOG_ARRAY_LENGTH + 15 }, (_, i) => i);
    const sanitizedArr = sanitize(longArray) as unknown[];
    expect(sanitizedArr).toHaveLength(MAX_LOG_ARRAY_LENGTH + 1);
    expect(sanitizedArr[MAX_LOG_ARRAY_LENGTH]).toBe('... [truncated 15 more items]');
  });
});
