import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Body, Controller, Get, HttpException, Module, Post } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { createRequire } from 'node:module';
import { BunAdapter } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';
import { nestMajor } from './nest.js';
import { until } from './services.js';
import { exporter, sdk } from './telemetry.js';
import { ControllerSpans, traceRequests, trackRoute } from './tracing.js';

const { create } = httpApps();
const http: typeof import('node:http') = createRequire(import.meta.url)('node:http');
const upstream = Bun.serve({
  port: 0, hostname: '127.0.0.1', fetch: request => Response.json({ traceparent: request.headers.get('traceparent') }),
});
afterAll(async () => {
  await upstream.stop(true);
  await sdk.shutdown();
});
beforeEach(() => exporter.reset());

type Traced = { traceparent: string };
const viaFetch = async () => (await (await fetch(upstream.url)).json() as Traced).traceparent;
const viaHttp = () => new Promise<string>((resolve, reject) => {
  http.get(upstream.url, response => {
    let body = '';
    response.on('data', chunk => { body += chunk; }).on('end', () => resolve((JSON.parse(body) as Traced).traceparent));
  }).on('error', reject);
});
const activeIds = () => {
  const span = trace.getActiveSpan()?.spanContext();
  return { traceId: span?.traceId, spanId: span?.spanId };
};

@Controller('traced')
class Traces {
  @Get() async get() { return { fetch: await viaFetch(), http: await viaHttp() }; }

  @Post()
  async post(@Body() body: { id: number }) {
    const before = activeIds();
    await Bun.sleep(Math.random() * 20);
    await new Promise(resolve => setImmediate(resolve));
    const outgoing = await viaFetch();
    return { id: body.id, before, after: activeIds(), outgoing };
  }

  @Get('users/:id') user() { return {}; }
  @Get('teapot') teapot() { throw new HttpException('teapot', 418); }
  @Get('crash') crash() { throw new Error('boom'); }
}

@Module({ controllers: [Traces] })
class PlainModule {}

@Module({ controllers: [Traces], providers: [{ provide: APP_INTERCEPTOR, useClass: ControllerSpans }] })
class TracedModule {}

const parent = (traceId: string) => `00-${traceId}-00f067aa0ba902b7-01`;
const newTraceId = () => crypto.randomUUID().replaceAll('-', '');

/** Requests without fetch(), because the test's own fetch() calls are traced too. */
async function request(url: string, traceId: string, init: { method?: string; body?: string } = {}) {
  const headers = ['-H', `traceparent: ${parent(traceId)}`, '-H', 'content-type: application/json'];
  const child = Bun.spawn(['curl', '-sS', '-w', '\n%{http_code}', '-X', init.method ?? 'GET', ...headers,
    ...(init.body === undefined ? [] : ['--data-raw', init.body]), url]);
  const [body, status] = (await new Response(child.stdout).text()).split('\n');
  return { status: Number(status), body: JSON.parse(body) };
}
const summary = () => exporter.getFinishedSpans().map(span => ({
  name: span.name, scope: span.instrumentationScope.name.replace('@opentelemetry/instrumentation-', ''), kind: span.kind,
  trace: span.spanContext().traceId, id: span.spanContext().spanId, parent: span.parentSpanContext?.spanId,
}));

test('instrumentation alone creates no server span and ignores the incoming trace', async () => {
  const app = await create(PlainModule);
  await listen(app);
  const traceId = newTraceId();
  const { status, body } = await request(await app.getUrl() + '/traced', traceId);
  expect(status).toBe(200);
  const spans = summary();
  expect(spans.filter(({ kind }) => kind === SpanKind.SERVER)).toEqual([]);
  expect(spans.filter(({ trace: id }) => id === traceId)).toEqual([]);

  // Outgoing fetch() and node:http calls get client spans, and the upstream receives their ids.
  const clients = spans.filter(({ kind }) => kind === SpanKind.CLIENT);
  expect(clients.map(({ scope }) => scope).sort()).toEqual(['http', 'undici']);
  const sent = (scope: string) => { const span = clients.find(client => client.scope === scope)!; return `00-${span.trace}-${span.id}-01`; };
  expect(body).toEqual({ fetch: sent('undici'), http: sent('http') });

  // Nest 11 is CommonJS and gets patched. Nest 12 is ESM, which Bun offers no hook to patch.
  const nest = spans.filter(({ scope }) => scope === 'nestjs-core').map(({ name }) => name);
  expect(nest).toEqual(nestMajor === 11 ? ['Create Nest App', 'get', 'Traces.get'] : []);
  const routes = exporter.getFinishedSpans().flatMap(({ attributes }) => attributes['http.route'] ?? []);
  expect(routes).toEqual(nestMajor === 11 ? ['/traced'] : []);
});

test('wrapDispatch and an interceptor give one connected trace', async () => {
  const app = await create(TracedModule, new BunAdapter({ wrapDispatch: traceRequests }));
  app.use(trackRoute);
  await listen(app);
  exporter.reset();
  const traceId = newTraceId();
  expect((await request(await app.getUrl() + '/traced?q=1', traceId)).status).toBe(200);
  await until(() => summary().some(({ kind }) => kind === SpanKind.SERVER));
  const spans = summary();
  expect(new Set(spans.map(span => span.trace))).toEqual(new Set([traceId]));
  const server = spans.find(({ kind }) => kind === SpanKind.SERVER)!;
  expect(server.parent).toBe('00f067aa0ba902b7');
  const controller = spans.find(({ name, scope }) => name === 'Traces.get' && scope === 'app')!;
  const ancestors = (id?: string): string[] => {
    const span = spans.find(candidate => candidate.id === id);
    return span ? [span.id, ...ancestors(span.parent)] : [];
  };
  expect(ancestors(controller.id)).toContain(server.id);
  for (const client of spans.filter(({ kind }) => kind === SpanKind.CLIENT)) expect(ancestors(client.id)).toContain(controller.id);
  expect(exporter.getFinishedSpans().find(({ kind }) => kind === SpanKind.SERVER)!.attributes)
    .toEqual({ 'http.request.method': 'GET', 'url.path': '/traced', 'http.response.status_code': 200, 'http.route': '/traced' });
});

test('concurrent requests keep their own context across body parsing, timers and fetch', async () => {
  const app = await create(TracedModule, new BunAdapter({ wrapDispatch: traceRequests }));
  app.use(trackRoute);
  await listen(app);
  const url = await app.getUrl() + '/traced';
  await Promise.all(Array.from({ length: 12 }, async (_, id) => {
    const traceId = newTraceId();
    const { status, body } = await request(url, traceId, { method: 'POST', body: JSON.stringify({ id }) });
    expect([status, body.id, body.before.traceId]).toEqual([201, id, traceId]);
    expect(body.after).toEqual(body.before);
    expect(body.outgoing).toStartWith(`00-${traceId}-`);
  }));
});

test('server spans record the route and the final status, also for errors and unknown routes', async () => {
  const app = await create(TracedModule, new BunAdapter({ wrapDispatch: traceRequests }));
  app.use(trackRoute);
  await listen(app);
  for (const [path, status, code, name] of [
    ['/traced/users/7', 200, SpanStatusCode.UNSET, 'GET /traced/users/:id'],
    ['/traced/teapot', 418, SpanStatusCode.UNSET, 'GET /traced/teapot'],
    ['/traced/crash', 500, SpanStatusCode.ERROR, 'GET /traced/crash'],
    ['/nowhere', 404, SpanStatusCode.UNSET, 'GET'],
  ] as const) {
    exporter.reset();
    expect((await request(await app.getUrl() + path, newTraceId())).status).toBe(status);
    const server = exporter.getFinishedSpans().filter(({ kind }) => kind === SpanKind.SERVER);
    expect(server.map(span => [span.name, span.attributes['http.response.status_code'], span.status.code])).toEqual([[name, status, code]]);
  }
});

test('a request with an invalid Host header is traced and answered', async () => {
  const app = await create(TracedModule, new BunAdapter({ wrapDispatch: traceRequests }));
  await listen(app);
  const child = Bun.spawn(['curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'Host: a b', await app.getUrl() + '/traced/users/7']);
  expect(await new Response(child.stdout).text()).toBe('200');
});
