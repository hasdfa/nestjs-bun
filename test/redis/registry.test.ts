import { expect, test } from 'bun:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { redisUrl } from '../helpers.js';
import { BunRedisModule, RedisPubSub, getRedisPubSubToken, getRedisToken } from '../../src/redis/index.js';

const options = { logger: false, abortOnError: false } as const;

for (const name of [undefined, 'cache']) {
  test(`Redis rejects duplicate ${name ?? 'default'} connections across sync and async registrations`, async () => {
    @Module({
      imports: [
        BunRedisModule.forRoot({ name }),
        BunRedisModule.forRootAsync({ name, useFactory: async () => ({}) }),
      ],
    })
    class Duplicate {}
    await expect(NestFactory.createApplicationContext(Duplicate, options))
      .rejects.toThrow(`Duplicate Bun Redis connection "${name ?? 'default'}"`);
  });
}

test('Redis connection names are scoped to one application', async () => {
  @Module({ imports: [BunRedisModule.forRoot({ name: 'cache' })] })
  class App {}
  const first = await NestFactory.createApplicationContext(App, options);
  try {
    const second = await NestFactory.createApplicationContext(App, options);
    await second.close();
  } finally {
    await first.close();
  }
});

test('shutdown lets an active Redis handler finish using its publisher', async () => {
  @Module({ imports: [BunRedisModule.forRoot({ url: redisUrl() })] })
  class App {}
  const app = await NestFactory.createApplicationContext(App, options);
  const pubSub = app.get(RedisPubSub);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let completed = false;
  try {
    await pubSub.subscribe('shutdown_test', async () => {
      started.resolve();
      await resume.promise;
      await pubSub.publish('shutdown_result', 'done');
      completed = true;
    });
    await pubSub.publish('shutdown_test', 'start');
    await started.promise;
  } finally {
    const closing = app.close();
    await Bun.sleep(30);
    resume.resolve();
    await closing;
  }
  expect(completed).toBe(true);
});

test('getRedisToken and getRedisPubSubToken inject module clients into a factory', async () => {
  const inject = [getRedisToken(), getRedisToken('cache'), getRedisPubSubToken(), getRedisPubSubToken('cache')];
  @Module({
    imports: [BunRedisModule.forRoot({ url: redisUrl() }), BunRedisModule.forRoot({ name: 'cache', url: redisUrl() })],
    providers: [{ provide: 'clients', inject, useFactory: (...clients: unknown[]) => clients }],
  })
  class App {}
  const app = await NestFactory.createApplicationContext(App, options);
  try {
    const [main, cache, pubSub, cachePubSub] = app.get<[Bun.RedisClient, Bun.RedisClient, RedisPubSub, RedisPubSub]>('clients');
    expect([await main.ping(), await cache.ping()]).toEqual(['PONG', 'PONG']);
    expect(main).not.toBe(cache);
    expect(pubSub).toBe(app.get(RedisPubSub));
    expect(cachePubSub).toBeInstanceOf(RedisPubSub);
    expect(cachePubSub).not.toBe(pubSub);
  } finally {
    await app.close();
  }
});
