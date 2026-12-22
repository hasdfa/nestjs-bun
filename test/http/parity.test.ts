import { expect, test } from 'bun:test';
import * as common from '@nestjs/common';
import {
  Body, Controller, Get, Header, HttpException, Module, Post, Req, RequestMethod, Res,
  StreamableFile, Version, VERSION_NEUTRAL, VersioningType,
} from '@nestjs/common';
import type {
  MiddlewareConsumer, NestModule, VersioningOptions,
} from '@nestjs/common';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { BunAdapter, BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';
import { features, nestMajor } from '../nest.js';

const { apps, create } = httpApps();

@Controller()
class Versions {
  @Version('2')
  @Get('greeting')
  v2() { return 'v2'; }

  @Version(['1', VERSION_NEUTRAL])
  @Get('greeting')
  v1() { return 'v1'; }
}

@Controller({ host: ':tenant.example.test' })
class Tenant {
  @Get('tenant')
  show(@Req() req: BunRequestWrapper & { hosts: Record<string, string> }) { return req.hosts.tenant; }
}

@Controller()
class Fallback {
  @Get('tenant')
  show() { return 'public'; }
}

@Module({ controllers: [Versions, Tenant, Fallback] })
class VersionModule {}

const versionCases: {
  name: string;
  options: VersioningOptions;
  path: string;
  headers?: HeadersInit;
}[] = [
  { name: 'URI', options: { type: VersioningType.URI }, path: '/v2/greeting' },
  { name: 'header', options: { type: VersioningType.HEADER, header: 'X-Version' }, path: '/greeting', headers: { 'x-version': '2' } },
  {
    name: 'media type', options: { type: VersioningType.MEDIA_TYPE, key: 'v=' }, path: '/greeting',
    headers: { accept: 'text/html;title="x;y,z", application/json; charset=utf-8;v="2"' },
  },
  {
    name: 'custom', options: { type: VersioningType.CUSTOM, extractor: req => (req as BunRequestWrapper).headers['x-version'].split(',') },
    path: '/greeting', headers: { 'x-version': '3,2' },
  },
];

for (const { name, options, path, headers } of versionCases) {
  test(`${name} versioning selects the matching handler`, async () => {
    const app = await create(VersionModule);
    app.enableVersioning(options);
    const call = await listen(app);
    expect(await (await call(path, { headers })).text()).toBe('v2');
    if (options.type !== VersioningType.CUSTOM) expect(await (await call('/greeting')).text()).toBe('v1');
  });
}

test('host filtering populates the host parameters and falls through on a mismatch', async () => {
  const call = await listen(await create(VersionModule));
  expect(await (await call('/tenant', { headers: { host: 'acme.example.test:8080' } })).text()).toBe('acme');
  expect(await (await call('/tenant', { headers: { host: 'other.test' } })).text()).toBe('public');
});

@Controller()
class Parity {
  @Get('api')
  root() { return 'root'; }

  @Get('api/items')
  items() { return 'items'; }

  @Post('api/items')
  post(@Body() body: unknown) { return body; }

  @Get('manual')
  manual(@Res() res: BunResponseWrapper) { res.status(202).setHeader('x-manual', 'yes').json({ ok: true }); }

  @Get('passthrough')
  passthrough(@Res({ passthrough: true }) res: BunResponseWrapper) {
    res.setHeader('x-manual', 'yes');
    return 'automatic';
  }

  @Get('raw-end')
  rawEnd(@Res() res: BunResponseWrapper) { res.raw.end(); }

  @Get('file')
  @Header('content-disposition', 'inline; filename="controller.txt"')
  file() {
    return new StreamableFile(Buffer.from('file contents'), { disposition: 'attachment; filename="file.txt"', type: 'text/plain' });
  }

  @Get('file-error')
  @Header('content-encoding', 'gzip')
  @Header('cache-control', 'public, max-age=3600')
  @Header('etag', '"old-file"')
  @Header('content-security-policy', "default-src 'none'")
  fileError() {
    return new StreamableFile(new Readable({
      read() { this.destroy(new Error('read failed')); },
    }), { length: 10 }).setErrorHandler((error, res) => {
      res.statusCode = 500;
      res.send(error.message);
    });
  }

  @Get('web-response')
  webResponse() {
    return new Response('web', { status: 201, headers: { 'content-type': 'text/plain', 'x-web': 'yes' } });
  }
}

@Module({ controllers: [Parity] })
class ParityModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    const exact: Handler = (_req, res, next) => {
      res.setHeader('x-exact', 'yes');
      next();
    };
    const mounted: Handler = (req, res, next) => {
      res.setHeader('x-mounted', 'yes');
      res.setHeader('x-body-after', String(req.body !== undefined));
      next();
    };
    consumer.apply(exact).forRoutes({ path: '/api', method: RequestMethod.GET });
    consumer.apply(mounted).forRoutes('/api');
  }
}

test('middleware registration position, mount and exact match, plus delayed next(error)', async () => {
  const app = await create(ParityModule);
  app.use(((req, res, next) => {
    res.setHeader('x-body-before', String(req.body !== undefined));
    if (req.originalUrl === '/later-error') {
      setTimeout(() => next(new HttpException('delayed', 418)), 5);
      return;
    }
    next();
  }) satisfies Handler);
  const call = await listen(app);
  const root = await call('/api');
  expect(root.headers.get('x-exact')).toBe('yes');
  expect(root.headers.get('x-mounted')).toBe('yes');
  const items = await call('/api/items');
  expect(items.headers.get('x-exact')).toBeNull();
  expect(items.headers.get('x-mounted')).toBe('yes');
  const post = await call('/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(post.headers.get('x-body-before')).toBe('false');
  expect(post.headers.get('x-body-after')).toBe('true');
  const error = await call('/later-error');
  expect(error.status).toBe(418);
  expect(await error.json()).toMatchObject({ message: 'delayed' });
});

test('manual response, passthrough and raw end without a write', async () => {
  const call = await listen(await create(ParityModule));
  const manual = await call('/manual');
  expect(manual.status).toBe(202);
  expect(manual.headers.get('x-manual')).toBe('yes');
  expect(await manual.json()).toEqual({ ok: true });
  const passthrough = await call('/passthrough');
  expect(passthrough.headers.get('x-manual')).toBe('yes');
  expect(await passthrough.text()).toBe('automatic');
  const ended = await call('/raw-end');
  expect(ended.status).toBe(200);
  expect(await ended.text()).toBe('');
});

test('StreamableFile overrides, HEAD, and failure before headers', async () => {
  const call = await listen(await create(ParityModule));
  const file = await call('/file');
  expect(file.headers.get('content-disposition')).toBe('inline; filename="controller.txt"');
  expect(file.headers.get('content-type')).toBe('text/plain');
  expect(file.headers.get('content-length')).toBe('13');
  expect(await file.text()).toBe('file contents');
  const head = await call('/file', { method: 'HEAD' });
  expect(head.headers.get('content-length')).toBe('13');
  expect(await head.text()).toBe('');
  const failed = await call('/file-error');
  expect(failed.status).toBe(500);
  expect(failed.headers.get('cache-control')).toBe('no-store');
  expect(failed.headers.get('content-encoding')).toBeNull();
  expect(failed.headers.get('etag')).toBeNull();
  expect(failed.headers.get('content-security-policy')).toBe("default-src 'none'");
  expect(await failed.text()).toBe('read failed');
});

test.if(nestMajor >= 12)('controller can return a web Response', async () => {
  const call = await listen(await create(ParityModule));
  const web = await call('/web-response');
  expect(web.status).toBe(201);
  expect(web.headers.get('x-web')).toBe('yes');
  expect(await web.text()).toBe('web');
});

test('aborting a StreamableFile request destroys its Node stream', async () => {
  const closed = Promise.withResolvers<void>();
  const stream = new Readable({
    read() { this.push(Buffer.from('start')); this._read = () => {}; },
  });
  stream.once('close', closed.resolve);
  const adapter = new BunAdapter();
  adapter.get('/slow-file', (_req, res: BunResponseWrapper) => adapter.reply(res, new StreamableFile(stream)));
  const call = await listen(await create(ParityModule, adapter));
  const abort = new AbortController();
  const response = await call('/slow-file', { signal: abort.signal });
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('start');
  abort.abort();
  await closed.promise;
  expect(stream.destroyed).toBe(true);
});

test('static layer honors order, missing files, ETag and range, and stays within the directory', async () => {
  const directory = await mkdtemp('./test-static-');
  try {
    await Bun.write(directory + '/file.txt', 'abcdef');
    await Bun.write(directory + '/private.txt', 'private');
    await Bun.write(directory + '/.hidden', 'hidden');
    await symlink('.hidden', directory + '/alias.txt');
    await symlink('../package.json', directory + '/escape.json');
    await symlink('loop.txt', directory + '/loop.txt');
    const adapter = new BunAdapter();
    const app = await create(ParityModule, adapter);
    app.use('/public/private.txt', (_req: BunRequestWrapper, res: BunResponseWrapper) => res.status(403).end());
    adapter.useStaticAssets(directory, { prefix: '/public' });
    adapter.get('/public/later', (_req, res: BunResponseWrapper) => res.send('fallback'));
    const call = await listen(app);
    expect((await call('/public/private.txt')).status).toBe(403);
    expect(await (await call('/public/later')).text()).toBe('fallback');
    expect((await call('/public/escape.json')).status).toBe(404);
    expect((await call('/public/%2e%2e%2fpackage.json')).status).toBe(404);
    expect((await call('/public/file.txt%00')).status).toBe(404);
    expect((await call('/public/%2ehidden')).status).toBe(404);
    expect((await call('/public/alias.txt')).status).toBe(404);
    expect((await call('/public/' + 'n'.repeat(300))).status).toBe(404);
    expect((await call('/public/loop.txt')).status).toBe(404);
    const full = await call('/public/file.txt');
    expect(await full.text()).toBe('abcdef');
    const tag = full.headers.get('etag');
    expect(tag).toBeTruthy();
    const head = await call('/public/file.txt', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('6');
    expect(head.headers.get('etag')).toBe(tag);
    expect(await head.text()).toBe('');
    const conditional = await call('/public/file.txt', { headers: { 'if-none-match': tag! } });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe('');
    const range = await call('/public/file.txt', { headers: { range: 'bytes=1-3' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 1-3/6');
    expect(await range.text()).toBe('bcd');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CORS delegates choose options per request and redirects flow through the adapter', async () => {
  const adapter = new BunAdapter();
  const app = await create(ParityModule, adapter);
  app.enableCors((req: BunRequestWrapper, done: (error: Error | null, options: { origin: boolean }) => void) => {
    done(null, { origin: req.query.cors === 'on' });
  });
  adapter.get('/redirect', (_req, res: BunResponseWrapper) => adapter.redirect(res, 307, '/api'));
  const call = await listen(app);
  const headers = { origin: 'https://app.example.test' };
  expect((await call('/api?cors=on', { headers })).headers.get('access-control-allow-origin')).toBe(headers.origin);
  expect((await call('/api?cors=off', { headers })).headers.get('access-control-allow-origin')).toBeNull();
  const redirect = await call('/redirect', { redirect: 'manual' });
  expect(redirect.status).toBe(307);
  expect(redirect.headers.get('location')).toBe('/api');
});

test('CORS preflight reflects request headers and sends the configured origin', async () => {
  const app = await create(ParityModule);
  app.enableCors({ origin: [/\.example\.test$/], credentials: true, methods: ['GET', 'POST'], maxAge: 100 });
  const call = await listen(app);
  const response = await call('/api/items', {
    method: 'OPTIONS',
    headers: { origin: 'https://app.example.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-one,x-two' },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
  expect(response.headers.get('access-control-allow-methods')).toBe('GET,POST');
  expect(response.headers.get('access-control-allow-headers')).toBe('x-one,x-two');
  expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  expect(response.headers.get('access-control-max-age')).toBe('100');
  expect(response.headers.get('vary')).toBe('Origin, Access-Control-Request-Headers');
  expect((await call('/api/items', { headers: { origin: 'https://other.test' } })).headers.has('access-control-allow-origin')).toBe(false);
});

test('helmet and cookie-parser work with the wrapper', async () => {
  const secret = 'disposable-test-secret';
  const signed = 's:alice.' + createHmac('sha256', secret).update('alice').digest('base64').replace(/=+$/, '');
  const adapter = new BunAdapter();
  @Module({})
  class EmptyModule {}
  const app = await create(EmptyModule, adapter);
  app.use(helmet());
  app.use(cookieParser(secret));
  adapter.get('/cookies', (req: BunRequestWrapper & { cookies?: unknown; signedCookies?: unknown }, res: BunResponseWrapper) => {
    res.json({ cookies: req.cookies, signed: req.signedCookies });
  });
  const call = await listen(app);
  const response = await call('/cookies', {
    headers: { cookie: 'theme=dark; user=' + encodeURIComponent(signed) },
  });
  expect(await response.json()).toEqual({ cookies: { theme: 'dark' }, signed: { user: 'alice' } });
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.has('content-security-policy')).toBe(true);
});

test.if(features.cookies)('cookie decorators read parsed cookies and setCookie keeps separate Set-Cookie fields', async () => {
  const { Cookies, SignedCookies } = common;
  @Controller()
  class CookieController {
    @Get('cookies')
    cookies(@Cookies('theme') theme: string, @SignedCookies('user') user: string) { return { theme, user }; }
  }
  @Module({ controllers: [CookieController] })
  class CookieModule {}
  const secret = 'disposable-test-secret';
  const signed = 's:alice.' + createHmac('sha256', secret).update('alice').digest('base64').replace(/=+$/, '');
  const adapter = new BunAdapter();
  const app = await create(CookieModule, adapter);
  app.use(cookieParser(secret));
  adapter.get('/set-cookies', (_req, res: BunResponseWrapper) => {
    adapter.setCookie(res, 'a', '1');
    adapter.setCookie(res, 'b', '2');
    res.end('cookies');
  });
  const call = await listen(app);
  const response = await call('/cookies', {
    headers: { cookie: 'theme=dark; user=' + encodeURIComponent(signed) },
  });
  expect(await response.json()).toEqual({ theme: 'dark', user: 'alice' });
  expect((await call('/set-cookies')).headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
});

test.if(nestMajor >= 12)('a request during an in-progress shutdown hook receives 503', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class ShutdownGate {
    async beforeApplicationShutdown() {
      entered.resolve();
      await release.promise;
    }
  }
  @Module({ controllers: [Parity], providers: [ShutdownGate] })
  class ShutdownModule {}
  const app = await create(ShutdownModule, new BunAdapter(), { return503OnClosing: true });
  const call = await listen(app);
  apps.splice(apps.indexOf(app), 1);
  const closing = app.close();
  try {
    await entered.promise;
    const response = await call('/api');
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Service Unavailable');
  } finally {
    release.resolve();
    await closing;
  }
});
