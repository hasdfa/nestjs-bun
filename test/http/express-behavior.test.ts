import { expect, test } from 'bun:test';
import { deflateSync, brotliCompressSync, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { Body, Catch, Controller, Get, Header, Head, Module, Next, Param, Post, Redirect, StreamableFile } from '@nestjs/common';
import type { ArgumentsHost, HttpException, MiddlewareConsumer } from '@nestjs/common';
import { BunAdapter } from '../../src/http/index.js';
import type { BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';
import type { Next as NextFunction } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();
const mark = (name: string) => (_req: unknown, res: BunResponseWrapper, next: NextFunction) => {
  res.setHeader(`x-${name}`, 'yes');
  next();
};

@Controller()
class Routes {
  @Get(['a', 'b/c', 'ab']) mounted() { return 'ok'; }
  @Get('item/:id') skip(@Next() next: NextFunction) { next('route'); }
  @Get('item/fixed') fallback() { return 'fallback'; }
  @Get('optional{/:id/}') optional(@Param('id') id?: string) { return { id }; }
  @Get('redirect') @Redirect('/café menu?a=%20b', 307) redirect() {}
  @Get('csv') @Header('content-type', 'text/csv') csv() { throw new Error('failed'); }
  @Get('missing') missing() {
    return new StreamableFile(new Readable({ read() { this.destroy(new Error('missing')); } }))
      .setErrorHandler((_error, res) => { res.statusCode = 404; res.send('missing'); });
  }
  @Get('invalid') invalid() { return new StreamableFile(Readable.from([42])); }
  @Get('file') file() { return new StreamableFile(Buffer.from('file')); }
  @Head('unused') unused() {}
  @Post('body') body(@Body() body: unknown) { return { body }; }
}
@Catch()
class RawFilter {
  catch(error: HttpException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const raw = http.getRequest<BunRequestWrapper>().rawBody?.toString();
    http.getResponse<BunResponseWrapper>().status(error.getStatus?.() ?? 500).json({ raw, message: error.message });
  }
}

test('app.use() accepts lists and regular expressions', async () => {
  @Module({ controllers: [Routes] }) class App {}
  const app = await create(App);
  app.use(['/a', '/b'], mark('list'));
  app.use(/^\/b/, mark('expression'));
  app.use([mark('first'), mark('second')]);
  const call = await listen(app);
  const marks = async (path: string) => {
    const { headers } = await call(path);
    return ['list', 'expression', 'first', 'second'].filter(name => headers.has(`x-${name}`));
  };
  expect(await marks('/a')).toEqual(['list', 'first', 'second']);
  expect(await marks('/b/c')).toEqual(['list', 'expression', 'first', 'second']);
  expect(await marks('/ab')).toEqual(['first', 'second']);
});

test("next('route') and optional groups with a slash reach their routes", async () => {
  @Module({ controllers: [Routes] }) class App {}
  const call = await listen(await create(App));
  expect(await (await call('/item/fixed')).text()).toBe('fallback');
  expect(await (await call('/optional/a/')).json()).toEqual({ id: 'a' });
  expect(await (await call('/optional')).json()).toEqual({});
});

test('middleware bound to a controller covers its root route with strict slashes', async () => {
  @Controller('items') class Items { @Get() list() { return 'items'; } @Get(':id') one() { return 'one'; } }
  @Module({ controllers: [Items] })
  class App { configure(consumer: MiddlewareConsumer) { consumer.apply(mark('guard')).forRoutes(Items); } }
  const call = await listen(await create(App, new BunAdapter({ strictTrailingSlash: true })));
  for (const path of ['/items', '/items/1']) {
    const response = await call(path);
    expect([path, response.status, response.headers.get('x-guard')]).toEqual([path, 200, 'yes']);
  }
});

test('an origin that is not set does not open CORS', async () => {
  @Module({ controllers: [Routes] }) class App {}
  for (const [options, expected] of [
    [{ origin: undefined }, null], [{ origin: '' }, null], [{ origin: (_: unknown, done: Function) => done(null, '') }, null], [{}, '*'], [undefined, '*'],
  ] as const) {
    const app = await create(App);
    app.enableCors(options as Parameters<typeof app.enableCors>[0]);
    const response = await (await listen(app))('/ab', { headers: { origin: 'https://example.com' } });
    expect([response.status, response.headers.get('access-control-allow-origin')]).toEqual([200, expected]);
  }
});

test('only credentials: true allows credentials', async () => {
  @Module({ controllers: [Routes] }) class App {}
  for (const [credentials, expected] of [[true, 'true'], ['false', null], [undefined, null]] as const) {
    const app = await create(App);
    app.enableCors({ origin: true, credentials } as Parameters<typeof app.enableCors>[0]);
    const response = await (await listen(app))('/ab', { headers: { origin: 'https://example.com' } });
    expect(response.headers.get('access-control-allow-credentials')).toBe(expected);
  }
});

test('an async origin check that fails behind a CORS delegate answers the request', async () => {
  @Module({ controllers: [Routes] }) class App {}
  const app = await create(App);
  const origin = async () => { throw new Error('test'); };
  app.enableCors((_: unknown, done: Function) => done(null, { origin }));
  const response = await (await listen(app))('/ab', { signal: AbortSignal.timeout(2000) });
  expect(response.status).toBe(500);
});

test('bodies with a compression, a charset or many fields', async () => {
  @Module({ controllers: [Routes] }) class App {}
  const app = await create(App, new BunAdapter(), { rawBody: true });
  app.useGlobalFilters(new RawFilter());
  const plain = await listen(await create(App));
  const call = await listen(app);
  const post = async (send: typeof call, type: string, body: BodyInit, encoding?: string) => {
    const response = await send('/body', { method: 'POST', headers: { 'content-type': type, ...(encoding && { 'content-encoding': encoding }) }, body });
    return [response.status, (await response.json() as { body?: unknown; message?: string }).body];
  };
  const json = 'application/json';
  const form = 'application/x-www-form-urlencoded';
  for (const send of [call, plain]) {
    for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync]] as const) {
      expect(await post(send, json, compress('{"x":"é"}'), encoding)).toEqual([201, { x: 'é' }]);
    }
    expect(await post(send, json, gzipSync(JSON.stringify('a'.repeat(2 * 1024 * 1024))), 'gzip')).toEqual([413, undefined]);
    expect(await post(send, json, 'not gzip', 'gzip')).toEqual([400, undefined]);
    expect(await post(send, json, '{}', 'example')).toEqual([415, undefined]);
    expect(await post(send, json, '{}', 'identity')).toEqual([201, {}]);
    expect(await post(send, json + '; charset=example', '{}')).toEqual([415, undefined]);
    expect(await post(send, json + '; charset="UTF-8"', '{"x":"é"}')).toEqual([201, { x: 'é' }]);
    expect(await post(send, json + '; charset=utf-16le', Buffer.from('{"x":"é"}', 'utf16le'))).toEqual([201, { x: 'é' }]);
    expect(await post(send, form + '; charset=iso-8859-1', Buffer.from('x=caf%E9+\xe9&y=1', 'latin1'))).toEqual([201, { x: 'café é', y: '1' }]);
    expect(await post(send, form, 'a=1&'.repeat(999) + 'b=2')).toEqual([201, { a: Array(999).fill('1'), b: '2' }]);
    expect(await post(send, form, 'a=1&'.repeat(1000) + 'b=2')).toEqual([413, undefined]);
  }
  const invalid = await call('/body', { method: 'POST', headers: { 'content-type': json }, body: '{"x":}' });
  expect(await invalid.json()).toEqual({ raw: '{"x":}', message: 'Invalid request body' });
});

test('deeply nested JSON is refused, because Bun can take seconds to stringify it', async () => {
  @Module({ controllers: [Routes] }) class App {}
  const nested = (levels: number) => '['.repeat(levels) + ']'.repeat(levels);
  for (const rawBody of [false, true]) {
    const call = await listen(await create(App, new BunAdapter(), { rawBody }));
    const post = async (body: string) => (await call('/body', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status;
    expect(await post(nested(5_000))).toBe(201);
    expect(await post(nested(5_001))).toBe(400);
    expect(await post(`{"text":"\\"${'['.repeat(12_000)}"}`)).toBe(201);
    expect(await post(JSON.stringify(Array(6_000).fill({})))).toBe(201);
  }
});

test('redirects, error replies and files that fail', async () => {
  @Module({ controllers: [Routes] }) class App {}
  const call = await listen(await create(App));
  expect((await call('/redirect', { redirect: 'manual' })).headers.get('location')).toBe('/caf%C3%A9%20menu?a=%20b');
  const csv = await call('/csv');
  expect([csv.status, csv.headers.get('content-type')]).toEqual([500, 'application/json;charset=utf-8']);
  for (const method of ['GET', 'HEAD']) {
    expect((await call('/missing', { method })).status).toBe(404);
    expect((await call('/file', { method })).status).toBe(200);
  }
  expect((await call('/invalid')).status).toBe(400);
});

test('a file that fails late reaches its error handler with the response', async () => {
  const failures: unknown[] = [];
  @Controller()
  class Late {
    @Get('late') late() {
      let sent = false;
      const stream = new Readable({
        read() {
          if (sent) return void this.destroy(new Error('late'));
          sent = true;
          this.push('first');
        },
      });
      return new StreamableFile(stream).setErrorHandler((error, res) => { failures.push([error.message, res.headersSent]); });
    }
  }
  @Module({ controllers: [Late] }) class App {}
  const call = await listen(await create(App));
  await call('/late').then(response => response.text()).catch(() => {});
  expect(failures).toEqual([['late', true]]);
});
