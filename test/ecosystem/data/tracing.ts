import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { SpanKind, SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import { finalize } from 'rxjs';
import type { BunAdapterOptions, BunRequestWrapper } from '../../../src/http/index.js';

const tracer = trace.getTracer('app');
const headers = { keys: (carrier: Headers) => [...carrier.keys()], get: (carrier: Headers, key: string) => carrier.get(key) ?? undefined };

const requests = new WeakMap<Request, BunRequestWrapper>();

/** Middleware that lets the server span read the matched route. */
export function trackRoute(req: BunRequestWrapper, _res: unknown, next: () => void) {
  requests.set(req.native, req);
  next();
}

/** Starts a server span per request. It ends when the response is ready, before a streamed body is sent. */
export const traceRequests: BunAdapterOptions['wrapDispatch'] = next => (request, server) => {
  const parent = propagation.extract(context.active(), request.headers, headers);
  const attributes = { 'http.request.method': request.method, 'url.path': URL.parse(request.url)?.pathname };
  return tracer.startActiveSpan(request.method, { kind: SpanKind.SERVER, attributes }, parent, async span => {
    try {
      const response = await next(request, server);
      span.setAttribute('http.response.status_code', response.status);
      const route = requests.get(request)?.route?.path;
      if (route) span.setAttribute('http.route', route).updateName(`${request.method} ${route}`);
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
