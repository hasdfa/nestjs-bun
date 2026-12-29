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

test('the first subscription connects when the offline queue is disabled', async () => {
  const url = redisUrl();
  const options = { enableOfflineQueue: false };
  const client = new Bun.RedisClient(url, options);
  const pubSub = new RedisPubSub(client, { url, options });
  const received = Promise.withResolvers<string>();
  try {
    await pubSub.subscribe('unqueued', received.resolve);
    await client.connect();
    expect(await client.publish('unqueued', 'hello')).toBe(1);
    expect(await received.promise).toBe('hello');
  } finally {
    await pubSub.close();
    client.close();
  }
});

test('closing pub/sub ends a first subscription that cannot connect', async () => {
  const unused = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const url = `redis://127.0.0.1:${unused.port}`;
  unused.stop(true);
  const options = { enableOfflineQueue: false, maxRetries: 2_147_483_647 };
  const client = new Bun.RedisClient(url, options);
  const pubSub = new RedisPubSub(client, { url, options });
  const subscribed = pubSub.subscribe('unreachable', () => {}).then(() => 'subscribed', () => 'rejected');
  await Bun.sleep(20);
  await pubSub.close();
  client.close();
  expect(await subscribed).toBe('rejected');
}, 3000);

test('pattern listeners receive the concrete channel and share one subscription', async () => {
  const url = redisUrl();
  const client = new Bun.RedisClient(url);
  const pubSub = new RedisPubSub(client, { url });
  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const received: string[][] = [];
  const secondOnly = Promise.withResolvers<string>();
  const both = Promise.withResolvers<void>();
  try {
    const first = await pubSub.psubscribe('ps.*', (message, channel, pattern) => {
      received.push([message, channel, pattern]);
      if (message === 'throw') throw new Error('expected pattern handler failure');
    });
    const second = await pubSub.psubscribe('ps.*', message => {
      if (message === 'hello') both.resolve();
      if (message === 'again') secondOnly.resolve(message);
    });
    expect(await client.send('PUBSUB', ['NUMPAT'])).toBe(1);
    expect(await pubSub.publish('other.a', 'ignored')).toBe(0);
    expect(await pubSub.publish('ps.a', 'throw')).toBe(1);
    expect(await pubSub.publish('ps.a', 'hello')).toBe(1);
    await both.promise;
    expect(received).toEqual([['throw', 'ps.a', 'ps.*'], ['hello', 'ps.a', 'ps.*']]);
    expect(errors).toHaveBeenCalledTimes(1);

    await first();
    expect(await pubSub.publish('ps.a', 'again')).toBe(1);
    expect(await secondOnly.promise).toBe('again');
    expect(received).toHaveLength(2);
    await second();
    expect(await client.send('PUBSUB', ['NUMPAT'])).toBe(0);
  } finally {
    errors.mockRestore();
    await pubSub.close();
    client.close();
  }
});

test('a pattern that is not well-formed Unicode leaves the shared socket connected', async () => {
  const url = redisUrl();
  const client = new Bun.RedisClient(url);
  const pubSub = new RedisPubSub(client, { url });
  const received: string[] = [];
  try {
    await pubSub.psubscribe('healthy.*', message => { received.push(message); });
    const delivered = Promise.withResolvers<string>();
    const unsubscribe = await pubSub.psubscribe('odd\ud800*', message => delivered.resolve(message));
    await pubSub.publish('healthy.a', 'still here');
    await pubSub.publish('odd\ud800.a', 'odd');
    expect(await delivered.promise).toBe('odd');
    expect(received).toEqual(['still here']);
    await unsubscribe();
    expect(await client.send('PUBSUB', ['NUMPAT'])).toBe(1);
  } finally {
    await pubSub.close();
    client.close();
  }
});

test('pattern subscriptions resubscribe after a reconnect', async () => {
  const url = redisUrl();
  const client = new Bun.RedisClient(url);
  const pubSub = new RedisPubSub(client, { url });
  const received = Promise.withResolvers<string>();
  try {
    await pubSub.psubscribe('reconnect.*', received.resolve);
    const subscriber = await pubSub.connectPatterns();
    const reconnected = Promise.withResolvers<void>();
    subscriber.onconnect = reconnected.resolve;
    expect(await client.send('CLIENT', ['KILL', 'TYPE', 'pubsub'])).toBe(1);
    await reconnected.promise;
    expect(await client.send('PUBSUB', ['NUMPAT'])).toBe(1);
    await pubSub.publish('reconnect.a', 'back');
    expect(await received.promise).toBe('back');
  } finally {
    await pubSub.close();
    client.close();
  }
});

test('pattern subscription reports Redis authentication errors and permits retry', async () => {
  const url = new URL(redisUrl());
  url.password = 'wrong-password';
  const client = new Bun.RedisClient(redisUrl());
  const connection = { url: url.href };
  const pubSub = new RedisPubSub(client, connection);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const error: unknown = await pubSub.psubscribe('auth.*', () => {}).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('WRONGPASS');
    }
  } finally {
    await pubSub.close();
    client.close();
  }
});

test('close rejects a pending pattern subscription and closes its socket', async () => {
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const server = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: { open: () => opened.resolve(), data: () => received.resolve(), close: () => closed.resolve() },
  });
  const client = new Bun.RedisClient(redisUrl());
  const pubSub = new RedisPubSub(client, { url: 'redis://127.0.0.1:' + server.port });
  try {
    const pending = pubSub.psubscribe('pending.*', () => {}).catch((error: unknown) => error);
    await Promise.all([opened.promise, received.promise]);
    await pubSub.close();
    expect(await pending).toBeInstanceOf(Error);
    expect((await pending as Error).message).toContain('closed');
    await closed.promise;
  } finally {
    await pubSub.close();
    server.stop(true);
    client.close();
  }
});

test('manually built RedisPubSub requires a resolved endpoint only for patterns', async () => {
  const client = new Bun.RedisClient(redisUrl());
  const exact = new RedisPubSub(client);
  const unresolved = new RedisPubSub(client, { url: 'redis://template', sentinel: { name: 'primary', sentinels: [] } });
  const connect = spyOn(Bun, 'connect');
  try {
    await expect(exact.psubscribe('manual.*', () => {})).rejects.toThrow('needs the connection options');
    await expect(unresolved.psubscribe('manual.*', () => {})).rejects.toThrow('needs a resolved endpoint');
    expect(connect).not.toHaveBeenCalled();

    const received = Promise.withResolvers<string>();
    const unsubscribe = await exact.subscribe('manual.exact', received.resolve);
    await exact.publish('manual.exact', 'hello');
    expect(await received.promise).toBe('hello');
    await unsubscribe();
  } finally {
    connect.mockRestore();
    await exact.close();
    await unresolved.close();
    client.close();
  }
});

test('pattern default endpoint matches Bun precedence and preserves the startup database', async () => {
  const startup = new URL(redisUrl());
  expect(startup.port).not.toBe('6379');
  startup.pathname = '/1';
  const changed = new URL('/2', startup);
  const { REDIS_URL: _redis, VALKEY_URL: _valkey, ...env } = process.env;
  for (const [valkey, rewrite] of [[undefined, false], ['redis://127.0.0.1:1', false], [undefined, true]] as const) {
    const child = Bun.spawn([process.execPath, 'run', import.meta.dir + '/default-endpoint.ts'], {
      env: { ...env, REDIS_URL: startup.href, VALKEY_URL: valkey, REDIS_TEST_REWRITE: rewrite ? changed.href : undefined },
      stderr: 'pipe',
      stdout: 'pipe',
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, stdout, stderr }).toEqual({ exit: 0, stdout: 'pattern:hello\n', stderr: '' });
  }
});

test('manual drain ignores later deliveries, warns once on timeout and leaves the publisher open', async () => {
  const url = redisUrl();
  const client = new Bun.RedisClient(url);
  const topics = new RedisPubSub(client, { url });
  const active = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const seen: string[] = [];
  const handle = async (value: string) => {
    seen.push(value);
    if (seen.length === 2) active.resolve();
    await resume.promise;
  };
  const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  try {
    expect(() => topics.drain(-1)).toThrow(RangeError);
    await topics.subscribe('drain.start', handle);
    await topics.psubscribe('drain.*', handle);
    await topics.publish('drain.start', 'first');
    await active.promise;
    const pending = topics.drain(30);
    expect(topics.drain()).toBe(pending);
    await topics.publish('drain.start', 'late');
    await pending;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['first', 'first']);
    resume.resolve();
    await topics.close();
    expect(await client.send('PING', [])).toBe('PONG');
  } finally {
    warn.mockRestore();
    resume.resolve();
    await topics.close();
    client.close();
  }
});
