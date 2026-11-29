export type MetricUnit = 'Count' | 'Milliseconds' | 'None';

export interface EmfMetricDefinition {
  name: string;
  unit: MetricUnit;
  value: number;
}

export interface EmitEmfMetricsInput {
  namespace?: string;
  dimensions?: Record<string, string>;
  metrics: readonly EmfMetricDefinition[];
  properties?: Record<string, unknown>;
  timestampMs?: number;
}

/**
 * Emits a CloudWatch Embedded Metric Format (EMF) log line to stdout.
 * CloudWatch Logs extracts metrics asynchronously with zero SDK calls or PutMetricData API fees.
 */
export function emitEmfMetrics(input: EmitEmfMetricsInput): void {
  if (input.metrics.length === 0) {
    return;
  }

  const env = process.env.ENVIRONMENT || 'dev';
  const namespace = input.namespace || `RealTimeChat/${env}`;
  const dimensions = input.dimensions ?? { Service: 'real-time-chat' };
  const dimensionKeys = Object.keys(dimensions);

  const payload: Record<string, unknown> = {
    _aws: {
      Timestamp: input.timestampMs ?? Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: dimensionKeys.length > 0 ? [dimensionKeys] : [],
          Metrics: input.metrics.map((m) => ({ Name: m.name, Unit: m.unit })),
        },
      ],
    },
    ...dimensions,
    ...(input.properties ?? {}),
  };

  for (const metric of input.metrics) {
    payload[metric.name] = metric.value;
  }

  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
