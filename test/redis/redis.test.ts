import { expect, spyOn, test } from 'bun:test';
import { Injectable, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunRedisModule, InjectRedis, InjectRedisPubSub, RedisPubSub } from '../../src/redis/index.js';

import { redisUrl } from '../helpers.js';

test('named and asynchronous Redis injection, pub/sub handler errors, and shutdown', async () => {
  const config = Symbol('redis config');
  @Module({ providers: [{ provide: config, useFactory: redisUrl }], exports: [config] })
  class ConfigModule {}
  @Injectable()
  class Store {
    constructor(
      @InjectRedis() readonly main: Bun.RedisClient,
      @InjectRedis('other') readonly other: Bun.RedisClient,
      readonly pubSub: RedisPubSub,
      @InjectRedisPubSub('other') readonly otherPubSub: RedisPubSub,
    ) {}
  }
  @Module({
    imports: [
      BunRedisModule.forRoot({ url: redisUrl() }),
      BunRedisModule.forRootAsync({
        name: 'other', imports: [ConfigModule], inject: [config], useFactory: async (url: string) => ({ url }),
      }),
    ],
    providers: [Store],
  })
  class AppModule {}

  const app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
  const { main, other, pubSub, otherPubSub } = app.get(Store);
  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const received = Promise.withResolvers<string>();
  const subscriber = await otherPubSub.connect();
  try {
    await other.set('example', 'hello');
    expect(await main.get('example')).toBe('hello');
    expect(main).not.toBe(other);
    expect(subscriber).not.toBe(other);
    const unsubscribe = await otherPubSub.subscribe('events', (message, channel) => {
      if (message === 'throw') throw new Error('sync failure');
      if (message === 'reject') return Promise.reject(new Error('async failure'));
      received.resolve(`${channel}:${message}`);
    });
    expect(await pubSub.publish('events', 'throw')).toBe(1);
    expect(await pubSub.publish('events', 'reject')).toBe(1);
    expect(await pubSub.publish('events', 'hello')).toBe(1);
    expect(await received.promise).toBe('events:hello');
    expect(errors).toHaveBeenCalledTimes(2);
    await unsubscribe();
    expect(await pubSub.publish('events', 'after unsubscribe')).toBe(0);
    await otherPubSub.subscribe('events', () => {});
  } finally {
    errors.mockRestore();
    await app.close();
  }
  expect(subscriber.connected).toBe(false);
  expect(main.connected).toBe(false);
  expect(other.connected).toBe(false);
  await expect(otherPubSub.connect()).rejects.toThrow('closed');
});
