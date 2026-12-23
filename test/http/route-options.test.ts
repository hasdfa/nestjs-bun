import { expect, test } from 'bun:test';
import { Catch, Controller, Get, Header, HttpException, Module, Options, Post, Put, Req, RequestMethod } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { BunAdapter, BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';
import { inject } from '../../src/testing/inject.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

@Controller()
class Routes {
  @Post('raw')
  async raw(@Req() req: BunRequestWrapper) {
    return { used: req.native.bodyUsed, bytes: await req.native.text(), parsed: req.body };
  }

  @Put('raw')
  put(@Req() req: BunRequestWrapper) { return this.parsed(req); }

  @Post('parsed')
  parsed(@Req() req: BunRequestWrapper) {
    return { parsed: req.body, raw: req.rawBody?.toString(), used: req.native.bodyUsed };
  }

  @Get('ready/')
  ready() { return { ok: true }; }

  @Options('ready')
  options() { return 'options'; }

  @Get('peer')
  peer(@Req() req: BunRequestWrapper) { return { ip: req.ip, remote: req.socket.remoteAddress }; }

  @Get('type')
  @Header('content-type', 'application/problem+json')
  typed() { return { detail: 'test' }; }

  @Get('item/:key')
  item() { return 'ok'; }
}

@Module({ controllers: [Routes] })
class App {}

@Catch(HttpException)
class Filter {
  catch(error: HttpException, host: ArgumentsHost) {
    const status = error.getStatus();
    host.switchToHttp().getResponse<BunResponseWrapper>().status(status).setHeader('x-filter', 'yes').json({ status });
  }
}

const headers = { 'content-type': 'application/json' };
const request = (path: string, method = 'GET') => new Request('http://localhost' + path, { method });

for (const configured of [false, true]) {
  test('parser exclusion leaves JSON unread with ' + (configured ? 'useBodyParser' : 'automatic parsing'), async () => {
    const adapter = new BunAdapter({
      shouldParseBody: (method, path) => method !== 'POST' || path !== '/raw',
    });
    if (configured) adapter.useBodyParser('json', true, { limit: 3 });
    const app = await create(App, adapter, { rawBody: true });
    const call = await listen(app);
    const raw = await call('/raw?foo=bar', { method: 'POST', headers, body: '{invalid' });
    expect(await raw.json()).toEqual({ used: false, bytes: '{invalid' });
    for (const [path, method] of [['/raw', 'PUT'], ['/parsed', 'POST']]) {
      const parsed = await call(path, { method, headers, body: '123' });
      expect(await parsed.json()).toEqual({ used: true, parsed: 123, raw: '123' });
      expect((await call(path, { method, headers, body: '{' })).status).toBe(400);
      if (configured) expect((await call(path, { method, headers, body: '1234' })).status).toBe(413);
    }
    const binary = await call('/parsed', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: '123' });
    expect(await binary.json()).toEqual({ used: false });
  });
}

test('the parser rejects excess bytes through Nest while the listener enforces its own ceiling', async () => {
  const adapter = new BunAdapter({ serve: { maxRequestBodySize: 64 } });
  adapter.useBodyParser('json', false, { limit: 32 });
  const app = await create(App, adapter);
  app.useGlobalFilters(new Filter());
  const call = await listen(app);
  for (const size of [32, 33, 64, 65]) {
    const data = JSON.stringify('a'.repeat(size - 2));
    const fixed = await call('/parsed', { method: 'POST', headers, body: data });
    expect(fixed.status).toBe(size <= 32 ? 201 : 413);
    expect(fixed.headers.has('x-filter')).toBe(size > 32 && size <= 64);
    const stream = () => new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(data.slice(0, 20)));
        await Bun.sleep(5);
        controller.enqueue(new TextEncoder().encode(data.slice(20)));
        controller.close();
      },
    });
    const chunked = await call('/parsed', { method: 'POST', headers, body: stream() });
    expect(chunked.status).toBe(size <= 32 ? 201 : 413);
    expect(chunked.headers.has('x-filter')).toBe(size > 32 && size <= 64);
    const streamed = await inject(app, new Request('http://localhost/parsed', { method: 'POST', headers, body: stream() }));
    expect(streamed.status).toBe(size <= 32 ? 201 : 413);
    expect(streamed.headers.has('x-filter')).toBe(size > 32);
  }
});

test('globalNotFound sends misses through the filter while preserving explicit OPTIONS', async () => {
  const adapter = new BunAdapter({ globalNotFound: true, jsonContentType: 'application/json; charset=utf-8' });
  const app = await create(App, adapter);
  app.setGlobalPrefix('api', { exclude: [{ path: 'peer', method: RequestMethod.GET }] });
  app.useGlobalFilters(new Filter());
  const call = await listen(app);
  for (const [path, method] of [['/api/missing', 'GET'], ['/outside', 'GET'], ['/peer', 'POST'], ['/api/ready', 'PUT'], ['/outside', 'OPTIONS']]) {
    const response = await call(path, { method });
    expect(response.status).toBe(404);
    expect(response.headers.get('x-filter')).toBe('yes');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toEqual({ status: 404 });
  }
  expect(await (await call('/api/ready', { method: 'OPTIONS' })).text()).toBe('options');
  expect((await call('/api/type')).headers.get('content-type')).toBe('application/problem+json');
  for (const method of ['GET', 'HEAD']) {
    const response = await call('/api/ready', { method });
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.text()).toBe(method === 'HEAD' ? '' : '{"ok":true}');
  }
  const empty = await new BunResponseWrapper('GET', undefined, 'application/json').status(204).json({}).result();
  expect(await empty.text()).toBe('');
});

test('remoteAddress is the transport peer and absent during injection', async () => {
  const app = await create(App);
  const remote = { headers: { 'x-forwarded-for': '192.0.2.1' } };
  expect(await (await inject(app, new Request('http://localhost/peer', remote))).json()).toEqual({});
  const call = await listen(app);
  expect(await (await call('/peer', remote)).json()).toEqual({ ip: '127.0.0.1', remote: '127.0.0.1' });
  const ipv6 = await create(App);
  try {
    await ipv6.listen(0, '::1');
  } catch (error) {
    if (error instanceof Error && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  const port = (ipv6.getHttpServer() as ReturnType<BunAdapter['getHttpServer']>).bun!.port;
  expect(await (await fetch('http://[::1]:' + port + '/peer', remote)).json()).toEqual({ ip: '::1', remote: '::1' });
});

test('strict paths preserve slash differences in the adapter and respect Nest route normalization', async () => {
  const adapter = new BunAdapter({ strictTrailingSlash: true });
  const app = await create(App, adapter);
  app.setGlobalPrefix('api');
  expect(adapter.getRouteMatchingOptions()).toMatchObject({ ignoreTrailingSlash: false, removesTrailingSlash: false });
  const mark = (name: string): Handler => (_req, res, next) => { res.appendHeader('x-order', name); next(); };
  adapter.use('/raw/', mark('auth'));
  adapter.use('/raw', mark('limit'));
  adapter.get('/raw', (_req, res) => res.send('plain'));
  adapter.get('/raw/', (_req, res) => res.send('slash'));
  adapter.get('/raw/{*rest}', (req, res) => res.json(req.params));
  adapter.get('/files/{*rest}', (req, res) => res.json(req.params));
  const call = await listen(app);
  expect((await call('/api/ready?q=1')).status).toBe(200);
  expect((await call('/api/ready/?q=1')).status).toBe(404);
  for (const [path, body] of [['/raw', 'plain'], ['/raw/?q=1', 'slash'], ['/raw/nested', '{"rest":["nested"]}']]) {
    const response = await call(path);
    expect(response.headers.get('x-order')).toBe('auth, limit');
    expect(await response.text()).toBe(body);
  }
  expect((await call('/files')).status).toBe(404);
  expect(await (await call('/files/?q=1')).json()).toEqual({});
});

test('parameter limits count decoded UTF-16 units and allow fallback routes', async () => {
  const adapter = new BunAdapter();
  const limit = '😸'.repeat(50);
  const over = limit + 'a';
  adapter.get('/raw/:value', (_req, res) => res.send('named'));
  expect((await adapter.dispatch(request('/raw/' + limit))).status).toBe(200);
  expect((await adapter.dispatch(request('/raw/' + over))).status).toBe(414);
  adapter.get('/raw/*rest', (req, res) => res.json(req.params.rest));
  expect(await (await adapter.dispatch(request('/raw/' + over))).json()).toEqual([over]);
  const app = await create(App, adapter);
  app.useGlobalFilters(new Filter());
  const response = await inject(app, request('/item/' + over));
  expect(response.status).toBe(414);
  expect(response.headers.get('x-filter')).toBe('yes');
});

test('explicit HEAD wins in both orders, preserving middleware, ALL, and GET fallback', async () => {
  const adapter = new BunAdapter({ preferExplicitHead: true });
  const mark = (name: string) => (_req: BunRequestWrapper, res: BunResponseWrapper, next?: Function) => {
    res.appendHeader('x-chain', name);
    next?.();
  };
  const end = (name: string) => (_req: BunRequestWrapper, res: BunResponseWrapper) => res.appendHeader('x-chain', name).send('body');
  adapter.use(mark('before'));
  adapter.all('/a/:id', mark('all'));
  adapter.get('/a/:id', end('get'));
  adapter.use(mark('between'));
  adapter.head('/a/:id', end('head'));
  adapter.head('/b', end('head'));
  adapter.get('/b', end('get'));
  adapter.get('/c', end('get'));
  adapter.get('/d/:id', end('get'));
  adapter.head('/d/:id', mark('head'));
  for (const [path, expected] of [['/a/one', 'before, all, between, head'], ['/b', 'before, between, head'],
    ['/c', 'before, between, get'], ['/d/one', 'before, between, head, get']]) {
    const response = await adapter.dispatch(request(path, 'HEAD'));
    expect(response.headers.get('x-chain')).toBe(expected);
    expect(await response.text()).toBe('');
  }
  expect((await adapter.dispatch(request('/a/one'))).headers.get('x-chain')).toBe('before, all, get');
});

test('static cache policy applies to conditional and range responses, with a separate SPA route', async () => {
  const directory = await mkdtemp('./test-cache-');
  try {
    await Bun.write(directory + '/app.fa12.js', 'script');
    await Bun.write(directory + '/index.html', '<main>App</main>');
    const adapter = new BunAdapter({ strictTrailingSlash: true });
    const app = await create(App, adapter);
    adapter.useStaticAssets(directory, {
      prefix: '/assets/',
      async setHeaders(res, filename, req) {
        res.setHeader('cache-control', filename.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable');
        if (req.query.fail) {
          res.setHeader('content-encoding', 'gzip');
          throw new Error('cache policy failed');
        }
      },
    });
    adapter.get('/app/{*page}', (req, res) => {
      if (!req.native.headers.get('accept')?.includes('text/html')) return res.status(404).end();
      return res.setHeader('cache-control', 'no-cache').commit(Bun.file(directory + '/index.html'));
    });
    const call = await listen(app);
    const file = await call('/assets/app.fa12.js');
    expect(file.headers.get('cache-control')).toContain('immutable');
    const failed = await call('/assets/app.fa12.js?fail=1');
    expect(failed.status).toBe(500);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(failed.headers.has('content-encoding')).toBe(false);
    expect(failed.headers.has('etag')).toBe(false);
    const conditional = await call('/assets/app.fa12.js', { headers: { 'if-none-match': file.headers.get('etag')! } });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get('cache-control')).toContain('immutable');
    const range = await call('/assets/app.fa12.js', { headers: { range: 'bytes=1-3' } });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe('cri');
    expect(range.headers.get('cache-control')).toContain('immutable');
    expect((await call('/assets/index.html')).headers.get('cache-control')).toBe('no-cache');
    for (const method of ['GET', 'HEAD']) {
      const page = await call('/app/deep/link', { method, headers: { accept: 'text/html' } });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(method === 'GET' ? '<main>App</main>' : '');
    }
    for (const path of ['/assets/missing.js', '/api/missing', '/assets/app.fa12.js/']) {
      const missing = await call(path, { headers: { accept: 'text/html' } });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ statusCode: 404 });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('direct replies preserve web status and cookies, with an explicit status override', async () => {
  const adapter = new BunAdapter();
  adapter.get('/web', (_req, res) => {
    res.status(201).setHeader('x-earlier', 'yes').setHeader('x-web', 'old').appendHeader('set-cookie', 'a=1');
    const headers = new Headers({ 'x-web': 'new' });
    headers.append('set-cookie', 'b=2');
    headers.append('set-cookie', 'c=3');
    return adapter.reply(res, new Response('hello', { status: 202, headers }));
  });
  const call = await listen(await create(App, adapter));
  const web = await call('/web');
  expect(web.status).toBe(202);
  expect(web.headers.get('x-earlier')).toBe('yes');
  expect(web.headers.get('x-web')).toBe('new');
  expect(web.headers.getSetCookie()).toEqual(['a=1', 'b=2', 'c=3']);
  expect(await web.text()).toBe('hello');

  const res = new BunResponseWrapper('GET');
  adapter.reply(res, new Response('first', { status: 202 }), 203);
  adapter.reply(res, new Response('second', { status: 206 }));
  const result = await res.result();
  expect(result.status).toBe(203);
  expect(await result.text()).toBe('first');
  const used = new Response('used');
  await used.text();
  expect(() => adapter.reply(new BunResponseWrapper('GET'), used)).toThrow('already used or locked');
  const locked = new Response('locked');
  const reader = locked.body!.getReader();
  expect(() => adapter.reply(new BunResponseWrapper('GET'), locked)).toThrow('already used or locked');
  reader.releaseLock();
});

test('direct web replies cancel unneeded bodies and stop streaming on request abort', async () => {
  const adapter = new BunAdapter();
  for (const [method, code] of [['HEAD', 202], ['GET', 204], ['GET', 205], ['GET', 304], ['GET', 200]] as const) {
    const controller = new AbortController();
    const res = new BunResponseWrapper(method, controller.signal);
    const cancelled = Promise.withResolvers<void>();
    const stream = new ReadableStream({
      start(c) { c.enqueue(Uint8Array.of(42)); },
      cancel() { cancelled.resolve(); },
    });
    adapter.reply(res, new Response(stream, { headers: { 'content-length': '1' } }), code);
    const response = await res.result();
    expect(response.status).toBe(code);
    expect(response.headers.get('content-length')).toBe(code === 204 || code === 205 ? null : '1');
    if (code === 200) {
      expect((await response.body!.getReader().read()).value).toEqual(Uint8Array.of(42));
      controller.abort();
    } else expect(await response.text()).toBe('');
    await cancelled.promise;
  }
});
