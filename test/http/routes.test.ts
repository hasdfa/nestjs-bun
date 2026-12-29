import { expect, test } from 'bun:test';
import { Controller, Get, Module, RequestMethod } from '@nestjs/common';
import { BunAdapter, type BunRequestWrapper, type BunResponseWrapper } from '../../src/http/index.js';
import { inject } from '../../src/testing/inject.js';
import { httpApps } from '../helpers.js';

const { create } = httpApps();

for (const [pattern, found, missing] of [
  ['a/*', ['/a/', '/a/x', '/a/x/y'], ['/a']],
  ['*', ['/', '/a', '/a/x'], []],
  ['a/*/b', ['/a/x/b'], ['/a/x/c']],
  ['ab*cd', ['/abcd', '/abXcd', '/abXYZ'], ['/ax']],
] as const) {
  test(`dispatch honors the Nest route pattern ${pattern}`, async () => {
    @Controller()
    class Routes {
      @Get(pattern)
      get() { return 'matching route'; }
    }
    @Module({ controllers: [Routes] })
    class RoutesModule {}
    const app = await create(RoutesModule);
    for (const path of found) {
      const response = await inject(app, new Request('http://localhost' + path));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('matching route');
    }
    for (const path of missing) {
      expect((await inject(app, new Request('http://localhost' + path))).status).toBe(404);
    }
  });
}

test('registration rejects legacy optional parameters', async () => {
  @Controller()
  class Routes {
    @Get('f/:id?')
    get() { return 'unreachable'; }
  }
  @Module({ controllers: [Routes] })
  class RoutesModule {}
  const app = await create(RoutesModule);
  await expect(app.init()).rejects.toThrow('Unexpected ?');
});

test('optional wildcard middleware and routes preserve the empty trailing segment', async () => {
  const adapter = new BunAdapter();
  adapter.use('/a/{*rest}', (_req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.setHeader('x-matched', 'yes');
    next();
  });
  adapter.get('/a/{*rest}', (req, res) => res.json(req.params));
  for (const path of ['/a/', '/a/?q=test', '/a/x/', '/a']) {
    const response = await adapter.dispatch(new Request('http://localhost' + path));
    expect(response.headers.get('x-matched')).toBe(path === '/a' ? null : 'yes');
    expect(response.status).toBe(path === '/a' ? 404 : 200);
    if (response.ok) expect(await response.json()).toEqual(path === '/a/x/' ? { rest: ['x'] } : {});
  }
});

test('not-found exclusions match a trailing slash before a query', async () => {
  const adapter = new BunAdapter();
  adapter.setNotFoundHandler((_req: BunRequestWrapper, res: BunResponseWrapper) =>
    res.status(404).end('excluded'), '/api', [{ path: 'a/*', method: RequestMethod.ALL }]);
  for (const path of ['/a/', '/a/?q=test', '/a/x', '/a']) {
    const response = await adapter.dispatch(new Request('http://localhost' + path));
    expect(await response.text()).toBe(path === '/a' ? '' : 'excluded');
  }
});

test('single trailing parameters decode after splitting and stay isolated per request', async () => {
  const adapter = new BunAdapter({ maxParamLength: 3 });
  adapter.setErrorHandler((error: { getStatus(): number }, _req: unknown, res: BunResponseWrapper) =>
    res.status(error.getStatus()).end());
  adapter.get('/team/:id', (req, res) => {
    expect(Object.getPrototypeOf(req.params)).toBeNull();
    res.json(req.params);
    req.params.extra = 'previous';
  });
  const call = (path: string) => adapter.dispatch(new Request('http://localhost/team/' + path));
  for (const [path, value] of [['a%2Fb', 'a/b'], ['a+1/', 'a+1'], ['%25?q=1', '%']]) {
    expect(await (await call(path)).json()).toEqual({ id: value });
  }
  for (const path of ['', 'a/b', 'a//']) expect((await call(path)).status).toBe(404);
  expect((await call('%GG')).status).toBe(400);
  expect((await call('abcd')).status).toBe(414);
});

test('native GET cache tracks registrations and still matches overlapping routes in order', async () => {
  const adapter = new BunAdapter();
  adapter.initHttpServer({});
  adapter.registerParserMiddleware();
  adapter.get('/team/:name', (req, res, next) => {
    res.setHeader('x-team', String(req.params.name));
    next?.();
  });
  adapter.get('/team/all', (_req, _res, next) => next?.());
  const server = adapter.listen(0, '127.0.0.1');
  try {
    const url = new URL('/team/all', server.bun!.url);
    expect((await fetch(url)).status).toBe(404);
    adapter.get('/team/all', (req, res) => res.json(req.params));
    for (const suffix of ['', '/?x=1']) {
      const result = await fetch(url.href + suffix);
      expect(result.headers.get('x-team')).toBe('all');
      expect(await result.json()).toEqual({});
    }
  } finally {
    await server.close();
  }
});

test('nested route buckets retain ancestor order and isolate sibling mounts across cache hits', async () => {
  const adapter = new BunAdapter();
  const calls: string[] = [];
  const record = (name: string) => (_req: BunRequestWrapper, _res: BunResponseWrapper, next: () => void) => {
    calls.push(name);
    next();
  };
  adapter.use('/api/v1/users', record('users'));
  adapter.get('/api/:version/*rest', (_req, _res, next) => { calls.push('broad'); next?.(); });
  adapter.use('/api/v1', record('v1'));
  adapter.use('/api/v1/us:tail', record('partial'));
  adapter.use(['/api/v1/users', '/api/v1/posts'], record('either'));
  adapter.get('/api/v1/users/:id', (_req, res) => res.end());
  adapter.get('/api/v1/posts/new', (_req, res) => res.end());
  for (const [path, expected] of [
    ['users/1', ['users', 'broad', 'v1', 'partial', 'either']],
    ['posts/new', ['broad', 'v1', 'either']],
    ['users/2', ['users', 'broad', 'v1', 'partial', 'either']],
  ] as const) {
    calls.length = 0;
    expect((await adapter.dispatch(new Request('http://localhost/api/v1/' + path))).status).toBe(200);
    expect(calls).toEqual([...expected]);
  }
});
