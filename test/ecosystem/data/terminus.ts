import { afterEach, expect, test } from 'bun:test';
import { Controller, Get, Injectable, Module } from '@nestjs/common';
import type { NestApplication } from '@nestjs/core';
import { HealthCheck, HealthCheckService, HealthIndicatorService, TerminusModule, TypeOrmHealthIndicator } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BunAdapter } from '../../../src/http/index.js';
import { BunRedisModule, InjectRedis } from '../../../src/redis/index.js';
import { httpApps, listen } from '../../helpers.js';
import { nestMajor } from './nest.js';
import { database, redis, until } from './services.js';

const { create } = httpApps();
const postgres = await database();
const { url } = redis(2);
let live = true;
afterEach(() => { live = true; });

@Injectable()
class RedisHealth {
  constructor(@InjectRedis() private readonly client: Bun.RedisClient, private readonly health: HealthIndicatorService) {}

  async pingCheck<Key extends string>(key: Key) {
    const indicator = this.health.check(key);
    try {
      return indicator.up({ reply: await this.client.ping() });
    } catch {
      return indicator.down('Redis is unreachable');
    }
  }
}

@Controller()
class Health {
  constructor(
    private readonly health: HealthCheckService, private readonly indicator: HealthIndicatorService,
    private readonly typeorm: TypeOrmHealthIndicator, private readonly redis: RedisHealth,
  ) {}

  @Get('ready')
  @HealthCheck()
  ready() { return this.health.check([() => this.typeorm.pingCheck('postgres'), () => this.redis.pingCheck('redis')]); }

  @Get('live')
  @HealthCheck()
  live() {
    const worker = this.indicator.check('worker');
    return this.health.check([() => live ? worker.up() : worker.down({ message: 'stalled' })]);
  }

  @Get('work')
  work() { return 'done'; }
}

function healthModule(gracefulShutdownTimeoutMs: number) {
  @Module({
    imports: [
      TerminusModule.forRoot({ logger: false, gracefulShutdownTimeoutMs }),
      TypeOrmModule.forRoot({ type: 'postgres', url: postgres.url, retryAttempts: 0 }),
      BunRedisModule.forRoot({ url }),
    ],
    controllers: [Health],
    providers: [RedisHealth],
  })
  class HealthModule {}
  return HealthModule;
}

test('healthy checks answer 200 and failing checks answer 503 with their details', async () => {
  const call = await listen(await create(healthModule(0)));
  const healthy = await call('/live');
  expect(healthy.status).toBe(200);
  expect(healthy.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
  expect(await healthy.json()).toEqual({
    status: 'ok', info: { worker: { status: 'up' } }, error: {}, details: { worker: { status: 'up' } },
  });
  live = false;
  const unhealthy = await call('/live');
  expect(unhealthy.status).toBe(503);
  const worker = { status: 'down', message: 'stalled' };
  expect(await unhealthy.json()).toEqual({ status: 'error', info: {}, error: { worker }, details: { worker } });
});

test('Postgres and Redis indicators follow the real connections', async () => {
  const app = await create(healthModule(0));
  const call = await listen(app);
  const healthy = await call('/ready');
  expect([healthy.status, await healthy.json()]).toMatchObject([200, {
    status: 'ok', details: { postgres: { status: 'up' }, redis: { status: 'up', reply: 'PONG' } },
  }]);
  await app.get(DataSource).destroy();
  const unhealthy = await call('/ready');
  expect([unhealthy.status, await unhealthy.json()]).toMatchObject([503, {
    status: 'error', info: { redis: { status: 'up' } }, error: { postgres: { status: 'down' } },
  }]);
});

test('during the graceful shutdown wait, checks answer 503 while other routes still work', async () => {
  const app = await create(healthModule(400), undefined, { forceCloseConnections: false });
  const call = await listen(app);
  const closing = (app as NestApplication).close('SIGTERM');
  await until(async () => (await call('/live')).status === 503);
  expect(await (await call('/live')).json()).toMatchObject({ status: 'shutting_down', details: { worker: { status: 'up' } } });
  expect(await (await call('/work')).text()).toBe('done');
  await closing;
  await expect(call('/work')).rejects.toThrow();
});

test('drainTimeoutMs refuses every route from the start of the wait on Nest 12', async () => {
  const app = await create(healthModule(400), new BunAdapter({ drainTimeoutMs: 2_000 }), { forceCloseConnections: false });
  const call = await listen(app);
  const closing = (app as NestApplication).close('SIGTERM');
  await until(async () => (await call('/live')).status === 503);
  // Nest 11 has no beforeClose hook, so the adapter starts draining only after the wait.
  expect((await call('/work')).status).toBe(nestMajor === 11 ? 200 : 503);
  const reply = await (await call('/live')).text();
  if (nestMajor === 11) expect(JSON.parse(reply)).toMatchObject({ status: 'shutting_down' });
  else expect(reply).toBe('Service Unavailable');
  await closing;
});
