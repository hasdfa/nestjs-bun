import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

// Load with `bun --preload`. An import, even the first one, runs after Bun has loaded a CommonJS Nest.
export const exporter = new InMemorySpanExporter();
export const sdk = startNodeSdk({
  logLevel: 'error', metricReaders: [], logRecordProcessors: [],
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
  instrumentations: [new HttpInstrumentation(), new NestInstrumentation(), new UndiciInstrumentation()],
});
