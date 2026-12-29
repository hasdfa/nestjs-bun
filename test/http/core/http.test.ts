import { expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  Body, Catch, Controller, Get, Module, Param, Post, Put, Query, Req,
  RequestMethod, Version, VersioningType,
} from '@nestjs/common';
import type {
  ArgumentsHost, ExceptionFilter, MiddlewareConsumer, NestModule,
} from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:tls';
import { WsAdapter } from '@nestjs/platform-ws';
import { WebSocketGateway } from '@nestjs/websockets';
import { BunAdapter, BunRequestWrapper, BunResponseWrapper } from '../../../src/http/index.js';
import { inject } from '../../../src/testing/inject.js';
import type { Handler } from '../../../src/http/router.js';

import { httpApps, listen } from '../../helpers.js';
import { nestAtLeast, nestMajor } from '../../nest.js';

const { apps, create } = httpApps();

function request(path: string, init?: RequestInit) {
  return new Request('http://localhost' + path, init);
}

@Controller()
class TestController {
  @Get('health')
  health(@Req() req: BunRequestWrapper) { return { ok: true, ip: req.ip, url: req.originalUrl }; }

  @Get('users/me')
  me() { return 'me'; }

  @Post('users/:id')
  user(@Param('id') id: string, @Query('q') q: string) { return { id, q }; }

  @Put('users/:id')
  put(@Param('id') id: string) { return id; }

  @Get('reports')
  reports() { return 'reports'; }

  @Get('reports/{*path}')
  report(@Param('path') path: string[]) { return path; }

  @Post('body')
  body(@Body() body: unknown, @Req() req: BunRequestWrapper) {
    return { body, raw: Buffer.isBuffer(req.rawBody), rawText: req.rawBody?.toString() };
  }

  @Post('form')
  async form(@Req() req: BunRequestWrapper) {
    return (await req.native.formData()).get('name');
  }

  @Get('exception')
  exception() { throw new RangeError('example'); }
}

@Module({ controllers: [TestController] })
class TestModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    const tag: Handler = (_req, res, next) => {
      res.setHeader('x-middleware', 'visited');
      next();
    };
    consumer.apply(tag).exclude('health', 'reports').forRoutes(TestController);
  }
}

@Module({})
class EmptyModule {}

test('the HTTP shim rejects Node request and upgrade listeners but emits lifecycle events', async () => {
  const app = await create(EmptyModule);
  const server = app.getHttpAdapter().getHttpServer() as ReturnType<BunAdapter['getHttpServer']>;
  for (const add of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const) {
    for (const event of ['request', 'upgrade'] as const) {
      expect(() => server[add](event, () => {})).toThrow(/BunWsAdapter.*Socket\.IO gateways their own port/);
    }
  }
  expect(() => EventEmitter.prototype.on.call(server, 'request', () => {})).toThrow(/BunWsAdapter/);
  expect(server.listenerCount('request') + server.listenerCount('upgrade')).toBe(0);
  const events: string[] = [];
  for (const event of ['listening', 'error', 'close']) {
    server.on(event, () => { events.push(event); });
  }
  await listen(app);
  server.emit('error', new Error('test'));
  await server.close();
  expect(events).toEqual(['listening', 'error', 'close']);
});

test('the stock WsAdapter cannot attach to the shared Bun HTTP port', async () => {
  @WebSocketGateway()
  class SharedGateway {}
  @Module({ providers: [SharedGateway] })
  class GatewayModule {}
  const app = await create(GatewayModule);
  app.useWebSocketAdapter(new WsAdapter(app));
  await expect(app.init()).rejects.toThrow(/upgrade.*BunWsAdapter/);
});

test('real HTTP smoke, method collisions, verbs, params, query and trailing slash', async () => {
  const app = await create(TestModule);
  const call = await listen(app);
  expect(await app.getUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await (await call('/health?q=a')).json()).toEqual({ ok: true, url: '/health?q=a', ip: '127.0.0.1' });
  expect(await (await call('/users/me/')).text()).toBe('me');
  const post = await call('/users/me?q=hello+world', { method: 'POST' });
  expect(post.status).toBe(201);
  expect(await post.json()).toEqual({ id: 'me', q: 'hello world' });
  expect(await (await call('/users/other', { method: 'PUT' })).text()).toBe('other');
});

test('a middleware exclusion covers both slash forms, unless a wildcard route also answers the slash form', async () => {
  const call = await listen(await create(TestModule));
  for (const [path, text, visited] of [
    ['/health', undefined, null], ['/health/', undefined, null], ['/reports', 'reports', null], ['/reports/', 'reports', nestAtLeast('11.2.10') ? 'visited' : null],
  ] as const) {
    const response = await call(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware')).toBe(visited);
    if (text) expect(await response.text()).toBe(text);
  }
  const report = await call('/reports/2025');
  expect(report.headers.get('x-middleware')).toBe('visited');
  expect(await report.json()).toEqual(['2025']);
});

test('dispatcher injection returns the routing response without a listener', async () => {
  const app = await create(TestModule);
  const res = await inject(app, request('/health'));
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/json;charset=utf-8');
  expect(await res.json()).toEqual({ ok: true, url: '/health' });
});

test('JSON replies keep explicit media types, preserve header access and omit bodies for HEAD', async () => {
  const normal = new BunResponseWrapper('GET').send(42);
  const response = await normal.result();
  const [mediaType, parameter] = response.headers.get('content-type')!.split(';');
  expect([mediaType, parameter.trim()]).toEqual(['application/json', 'charset=utf-8']);
  expect(await response.text()).toBe('42');
  expect(normal.getHeader('Content-Type')).toBe('application/json;charset=utf-8');

  const custom = new BunResponseWrapper('GET').setHeader('Content-Type', 'application/problem+json').json({ error: true });
  expect((await custom.result()).headers.get('content-type')).toBe('application/problem+json');
  expect(await (await custom.result()).json()).toEqual({ error: true });

  const head = await new BunResponseWrapper('HEAD').json({ hidden: true }).result();
  expect(head.headers.get('content-type')).toBe('application/json;charset=utf-8');
  expect(await head.text()).toBe('');
  const empty = await new BunResponseWrapper('GET').json(undefined).result();
  expect(await empty.text()).toBe('');
});

test('JSON, URL-encoded and text parsing preserve a raw Buffer and reject malformed or over-limit bodies', async () => {
  const adapter = new BunAdapter({ serve: { maxRequestBodySize: 64 } });
  adapter.useBodyParser('json', true, { limit: 32 });
  const call = await listen(await create(TestModule, adapter, { rawBody: true }));
  const post = (body: string, contentType: string) => call('/body', {
    method: 'POST', headers: { 'content-type': contentType }, body,
  });
  for (const [type, body, parsed] of [
    ['application/json', '{"hello":true}', { hello: true }],
    ['application/x-www-form-urlencoded', 'name=a&name=b', { name: ['a', 'b'] }],
    ['text/plain', 'hello', 'hello'],
  ] as const) {
    const response = await post(body, type);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ body: parsed, raw: true, rawText: body });
  }
  expect((await post('{', 'application/json')).status).toBe(400);
  expect((await post(JSON.stringify('a'.repeat(40)), 'application/json')).status).toBe(413);
  expect((await post('a'.repeat(70), 'text/plain')).status).toBe(413);
});

test('fixed-length native JSON preserves decoding and malformed-body errors without retaining raw bytes', async () => {
  const adapter = new BunAdapter();
  adapter.useBodyParser('json', false, { limit: 32 });
  const app = await create(TestModule, adapter);
  const call = await listen(app);
  const headers = { 'content-type': 'application/json' };
  const post = (body: string | Uint8Array<ArrayBuffer>) => call('/body', { method: 'POST', headers, body });
  const bom = await post('\uFEFF{"hello":true}');
  expect(bom.status).toBe(201);
  expect(await bom.json()).toEqual({ body: { hello: true }, raw: false });
  const invalidUtf8 = await post(Uint8Array.of(...new TextEncoder().encode('{"name":"'), 0xff, 34, 125));
  expect(await invalidUtf8.json()).toEqual({ body: { name: '\uFFFD' }, raw: false });
  const malformed = await post('{');
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ message: 'Invalid request body' });
  const injected = await inject(app, request('/body', {
    method: 'POST', headers: { ...headers, 'content-length': '1' }, body: JSON.stringify('a'.repeat(40)),
  }));
  expect(injected.status).toBe(413);
});

test('the default parser leaves multipart body unread for native formData()', async () => {
  const call = await listen(await create(TestModule));
  const body = new FormData();
  body.set('name', 'Bun');
  const response = await call('/form', { method: 'POST', body });
  expect(response.status).toBe(201);
  expect(await response.text()).toBe('Bun');
});

test('body parsing follows the supplied body even on GET', async () => {
  const adapter = new BunAdapter();
  adapter.useBodyParser('json', false);
  adapter.get('/body', (req: BunRequestWrapper, res: BunResponseWrapper) => res.json(req.body));
  const app = await create(EmptyModule, adapter);
  const response = await inject(app, request('/body', {
    method: 'GET', headers: { 'content-type': 'application/json' }, body: '{"get":true}',
  }));
  expect(await response.json()).toEqual({ get: true });
});

@Catch(RangeError)
class RangeFilter implements ExceptionFilter<RangeError> {
  catch(error: RangeError, host: ArgumentsHost) {
    host.switchToHttp().getResponse<BunResponseWrapper>().status(422).json({ message: error.message });
  }
}

test('exception filters and prefix-aware not-found handling', async () => {
  const app = await create(TestModule);
  app.useGlobalFilters(new RangeFilter());
  app.setGlobalPrefix('api', { exclude: [{ path: 'health', method: RequestMethod.GET }] });
  const call = await listen(app);
  const exception = await call('/api/exception');
  expect(exception.status).toBe(422);
  expect(await exception.json()).toEqual({ message: 'example' });
  expect((await call('/health')).status).toBe(200);
  expect(await (await call('/api/missing')).json()).toMatchObject({ statusCode: 404, message: 'Cannot GET /api/missing' });
  const outside = await call('/missing');
  expect(outside.status).toBe(404);
  if (nestMajor >= 12) expect(await outside.text()).toBe('');
  else expect(await outside.json()).toMatchObject({ statusCode: 404, message: 'Cannot GET /missing' });
  const excludedPath = await call('/health', { method: 'POST' });
  expect(await excludedPath.json()).toMatchObject({ statusCode: 404, message: 'Cannot POST /health' });
});

test('wildcards resolve in registration order and retain percent-encoded separators inside their segments', async () => {
  const adapter = new BunAdapter();
  adapter.get('/files/*path', (req: BunRequestWrapper, res: BunResponseWrapper) => res.json(req.params.path));
  adapter.get('/files/known', (_req, res: BunResponseWrapper) => res.send('known'));
  adapter.get('/can-be-empty{/*path}', (req: BunRequestWrapper, res: BunResponseWrapper) => res.json(req.params));
  const call = await listen(await create(EmptyModule, adapter));
  expect(await (await call('/files/known')).json()).toEqual(['known']);
  expect(await (await call('/files/a%2Fb/c%252Fd/')).json()).toEqual(['a/b', 'c%2Fd']);
  expect((await call('/files/')).status).toBe(404);
  expect(await (await call('/can-be-empty/')).json()).toEqual({});
  expect((await call('/files/%FF')).status).toBe(400);
});

@Controller()
class VersionController {
  @Version('1')
  @Get('match/:first')
  first(@Param('first') first: string) { return { first }; }

  @Version('2')
  @Get('match/:second')
  second(@Param('second') second: string) { return { second }; }

  @Version('3')
  @Get('match/*path')
  wildcard(@Param('path') path: string[]) { return { path }; }
}

@Module({ controllers: [VersionController] })
class VersionModule {}

test('version filter next() crosses patterns and each layer sees its own parameter names', async () => {
  const app = await create(VersionModule);
  app.enableVersioning({ type: VersioningType.HEADER, header: 'X-Version' });
  const call = await listen(app);
  for (const [version, result] of [['1', { first: 'item' }], ['2', { second: 'item' }], ['3', { path: ['item'] }]] as const) {
    expect(await (await call('/match/item', { headers: { 'x-version': version } })).json()).toEqual(result);
  }
});

test('GET, HEAD and ALL layers honor registration order and HEAD drops the body', async () => {
  const adapter = new BunAdapter();
  const tag = (name: string) => (_req: BunRequestWrapper, res: BunResponseWrapper, next?: Function) => {
    res.appendHeader('x-chain', name);
    next?.();
  };
  adapter.get('/chain', tag('get'));
  adapter.head('/chain', tag('head'));
  adapter.all('/chain', tag('all'));
  adapter.all('/chain', (_req, res: BunResponseWrapper) => res.send('body'));
  const call = await listen(await create(EmptyModule, adapter));
  for (const [method, effects, body] of [
    ['GET', 'get, all', 'body'], ['HEAD', 'get, head, all', ''], ['POST', 'all', 'body'],
  ]) {
    const response = await call('/chain', { method });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-chain')).toBe(effects);
    expect(await response.text()).toBe(body);
  }
});

test('dynamic path length is enforced and static and dynamic matching are case-sensitive', async () => {
  const adapter = new BunAdapter({ maxParamLength: 3 });
  const call = await listen(await create(TestModule, adapter));
  expect((await call('/users/abcd', { method: 'PUT' })).status).toBe(414);
  expect((await call('/USERS/abc', { method: 'PUT' })).status).toBe(404);
  expect((await call('/HEALTH')).status).toBe(404);
});

test('parameter length limits leave wildcards and middleware parameters unrestricted', async () => {
  const adapter = new BunAdapter({ maxParamLength: 3 });
  const app = await create(EmptyModule, adapter);
  app.use('/files/*path', (_req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.setHeader('x-wildcard-middleware', 'matched');
    next();
  });
  app.use('/files/:name', (req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.setHeader('x-middleware-name', String(req.params.name));
    next();
  });
  adapter.get('/files/*path', (req: BunRequestWrapper, res: BunResponseWrapper) => res.json(req.params.path));
  const call = await listen(app);
  const name = 'x'.repeat(150);
  const result = await call('/files/' + name);
  expect(result.status).toBe(200);
  expect(result.headers.get('x-wildcard-middleware')).toBe('matched');
  expect(result.headers.get('x-middleware-name')).toBe(name);
  expect(await result.json()).toEqual([name]);
});

test('registering after listen uses the live table and invalidates a prior lookup', async () => {
  const adapter = new BunAdapter();
  const call = await listen(await create(EmptyModule, adapter, { bodyParser: false }));
  expect((await call('/late')).status).toBe(404);
  adapter.get('/late', (_req, res: BunResponseWrapper) => res.send('late'));
  expect(await (await call('/late/')).text()).toBe('late');
});

test('cached buckets still match middleware per URL and refresh after registration', async () => {
  const adapter = new BunAdapter();
  const app = await create(TestModule, adapter);
  app.use('/users/custom', (_req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.setHeader('x-cached-mount', 'matched');
    next();
  });
  const call = await listen(app);
  expect((await call('/users/custom', { method: 'PUT' })).headers.get('x-cached-mount')).toBe('matched');
  expect((await call('/users/other', { method: 'PUT' })).headers.get('x-cached-mount')).toBeNull();
  expect(await (await call('/users/me')).text()).toBe('me');
  expect((await call('/users/no-route')).status).toBe(404);
  adapter.get('/users/no-route', (_req, res: BunResponseWrapper) => res.send('registered'));
  expect(await (await call('/users/no-route')).text()).toBe('registered');
  expect((await call('/unknown')).status).toBe(404);
});

test('bind failure rejects Nest listen()', async () => {
  const occupied = new BunAdapter();
  await listen(await create(EmptyModule, occupied));
  const app = await create(EmptyModule);
  await expect(app.listen(occupied.getHttpServer().bun!.port!, '127.0.0.1')).rejects.toThrow();
});

test('Unix socket listen reports a Unix getUrl and serves a real request', async () => {
  const app = await create(TestModule);
  const path = `http-${crypto.randomUUID().slice(0, 8)}.sock`;
  try {
    await app.listen(path);
    expect(await app.getUrl()).toBe('http+unix://' + encodeURIComponent(path));
    const response = await fetch('http://localhost/health', { unix: path });
    expect(response.status).toBe(200);
  } finally {
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    await rm(path, { force: true });
  }
});

test('Nest httpsOptions serves a real TLS request and reports https in getUrl', async () => {
  const directory = await mkdtemp('./test-tls-');
  try {
    const keyPath = directory + '/key.pem';
    const certPath = directory + '/cert.pem';
    const generated = Bun.spawnSync([
      'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', keyPath, '-out', certPath,
    ]);
    expect(generated.exitCode).toBe(0);
    const [key, cert] = await Promise.all([Bun.file(keyPath).text(), Bun.file(certPath).text()]);
    const app = await create(TestModule, new BunAdapter(), { httpsOptions: { key, cert } });
    const report: Handler = (req, res, next) => {
      res.setHeader('x-encrypted', String(req.socket.encrypted));
      next();
    };
    app.use(report);
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    expect(url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(url + '/health', { tls: { ca: cert } });
    expect(response.status).toBe(200);
    // Bun reports a relative URL for this Host.
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const socket = connect({ host: '127.0.0.1', port: Number(new URL(url).port), ca: cert }).on('error', reject);
    socket.once('data', reply => { socket.destroy(); resolve(reply.toString()); });
    socket.write('GET /health HTTP/1.1\r\nHost: a/b\r\n\r\n');
    expect((await promise).toLowerCase()).toContain('x-encrypted: true');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('chunked requests stop reading as soon as the parser limit is exceeded', async () => {
  const adapter = new BunAdapter();
  adapter.useBodyParser('json', false, { limit: 64 });
  const app = await create(TestModule, adapter);
  const chunk = new Uint8Array(48).fill(32);
  let produced = 0;
  const cancelled = Promise.withResolvers<void>();
  const body = new ReadableStream({
    pull(controller) {
      produced++;
      if (produced > 200) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() { cancelled.resolve(); },
  });
  const response = await inject(app, request('/body', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  }));
  expect(response.status).toBe(413);
  await cancelled.promise;
  expect(produced).toBeLessThan(5);

  const call = await listen(app);
  expect((await call('/body', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '',
  })).status).toBe(201);
  const chunked = await call('/body', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    }),
  });
  expect(chunked.status).toBe(413);
});

test('unsupported httpsOptions keys throw before binding', () => {
  const adapter = new BunAdapter();
  expect(() => adapter.initHttpServer({ httpsOptions: { requestCert: true } })).toThrow('httpsOptions.requestCert');
  expect(adapter.getHttpServer()).toBeUndefined();
});

test('empty TLS options do not fall back to plain HTTP', () => {
  for (const tls of [{}, { key: undefined, cert: undefined }]) {
    expect(() => new BunAdapter().initHttpServer({ httpsOptions: tls })).toThrow('TLS options are empty');
    expect(() => new BunAdapter({ serve: { tls } }).initHttpServer({})).toThrow('TLS options are empty');
  }
});

test('an empty port or socket path keeps the requested hostname', async () => {
  const serve = spyOn(Bun, 'serve').mockImplementation((() => ({ stop() {} })) as unknown as typeof Bun.serve);
  try {
    for (const [port, unix, expected] of [['', undefined, undefined], [0, '', 0]] as const) {
      const adapter = new BunAdapter({ serve: { unix } });
      adapter.initHttpServer({ forceCloseConnections: true });
      adapter.listen(port, '127.0.0.1');
      await adapter.close();
      const options = serve.mock.lastCall![0] as { port?: number; hostname?: string; unix?: string };
      expect([options.port, options.hostname, options.unix]).toEqual([expected, '127.0.0.1', undefined]);
    }
  } finally {
    serve.mockRestore();
  }
});
