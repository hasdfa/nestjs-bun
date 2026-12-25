import { expect, test } from 'bun:test';
import { Controller, Get, Ip, Module } from '@nestjs/common';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

const seen = (name: string): Handler => (req, res, next) => {
  res.setHeader(name, JSON.stringify([req.url, req.originalUrl, req.path, 'baseUrl' in req]));
  next();
};

@Controller()
class Routes {
  @Get('api/users/:id') user() { return 'user'; }
  @Get('ip') ip(@Ip() ip: string) { return ip; }
}

@Module({ controllers: [Routes] })
class MountedModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(seen('x-module')).forRoutes('api');
  }
}

// MIGRATING-FROM-NODE.md tells Express and Fastify users that the mount path is not stripped.
test('mounted middleware sees the full request URL and no baseUrl', async () => {
  const app = await create(MountedModule);
  app.use('/api', seen('x-mounted'));
  const response = await (await listen(app))('/api/users/1?x=1');
  const full = ['/api/users/1?x=1', '/api/users/1?x=1', '/api/users/1', false];
  expect(JSON.parse(response.headers.get('x-mounted')!)).toEqual(full);
  expect(JSON.parse(response.headers.get('x-module')!)).toEqual(full);
});

test('mounted middleware runs for its path and below, not for a longer name', async () => {
  const app = await create(MountedModule);
  app.use('/api/', seen('x-mounted'));
  const call = await listen(app);
  for (const [path, runs] of [['/api', true], ['/api/', true], ['/api?x=1', true], ['/api/users', true], ['/apis', false], ['/ap', false], ['/x/api', false]] as const) {
    expect([path, (await call(path)).headers.has('x-mounted')]).toEqual([path, runs]);
  }
});

test('middleware can define req.ip for @Ip(), while assignment throws', async () => {
  let assignment: unknown;
  const app = await create(MountedModule);
  app.use(((req, _res, next) => {
    try {
      Object.assign(req, { ip: '203.0.113.9' });
    } catch (error) {
      assignment = error;
    }
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) Object.defineProperty(req, 'ip', { value: forwarded, configurable: true });
    next();
  }) satisfies Handler);
  const call = await listen(app);
  expect(await (await call('/ip', { headers: { 'x-forwarded-for': '198.51.100.7' } })).text()).toBe('198.51.100.7');
  expect(await (await call('/ip')).text()).toBe('127.0.0.1');
  expect(assignment).toBeInstanceOf(TypeError);
});
