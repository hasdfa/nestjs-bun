import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { SpanKind, SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import { finalize } from 'rxjs';
import type { BunAdapterOptions } from '../../../src/http/index.js';

const tracer = trace.getTracer('app');
const headers = { keys: (carrier: Headers) => [...carrier.keys()], get: (carrier: Headers, key: string) => carrier.get(key) ?? undefined };

/** Starts a server span per request. It ends when the response is ready, before a streamed body is sent. */
export const traceRequests: BunAdapterOptions['wrapDispatch'] = next => (request, server) => {
  const parent = propagation.extract(context.active(), request.headers, headers);
  const attributes = { 'http.request.method': request.method, 'url.path': new URL(request.url).pathname };
  return tracer.startActiveSpan(request.method, { kind: SpanKind.SERVER, attributes }, parent, async span => {
    try {
      const response = await next(request, server);
      span.setAttribute('http.response.status_code', response.status);
      if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      return response;
    } finally {
      span.end();
    }
  });
};

/** Starts a span per controller call. Nest 12 needs it because its ES modules cannot be patched on Bun. */
@Injectable()
export class ControllerSpans implements NestInterceptor {
  intercept(execution: ExecutionContext, next: CallHandler) {
    const span = tracer.startSpan(`${execution.getClass().name}.${execution.getHandler().name}`);
    return context.with(trace.setSpan(context.active(), span), () => next.handle()).pipe(finalize(() => span.end()));
  }
}
