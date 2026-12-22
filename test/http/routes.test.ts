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
