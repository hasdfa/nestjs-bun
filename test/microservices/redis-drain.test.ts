import { expect, spyOn, test } from 'bun:test';
import { Controller, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MessagePattern } from '@nestjs/microservices';
import { Observable, Subject, defer, lastValueFrom, timeout, toArray } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';
import { redisUrl } from '../helpers.js';
import { nestAtLeast } from '../nest.js';

function listen(server: BunRedisServer) {
  return new Promise<void>((resolve, reject) => void server.listen(error => error ? reject(error) : resolve()));
}

test('Redis server validates its graceful shutdown deadline', () => {
  for (const gracePeriod of [-1, 0.1, NaN, Infinity, 2_147_483_648]) {
    expect(() => new BunRedisServer({ gracefulShutdown: true, gracePeriod })).toThrow('gracePeriod');
  }
});

for (const wildcards of [false, true]) {
  test('drains queued replies including delayed Redis publishes, wildcards=' + wildcards, async () => {
    const url = redisUrl();
    const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 2500, wildcards });
    const client = new BunRedisClient({ url });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const stream = new Subject<number>();
    const subscribed = Promise.withResolvers<void>();
    let calls = 0;
    let closed = false;
    server.addHandler(wildcards ? 'drain.*' : 'drain.values', async () => {
      calls++;
      started.resolve();
      await resume.promise;
      return defer(() => { subscribed.resolve(); return stream; });
    });
    try {
      await listen(server);
      const [publisher] = server.unwrap<[Bun.RedisClient]>();
      const publish = publisher.publish.bind(publisher);
      const delay = spyOn(publisher, 'publish').mockImplementationOnce(async (channel, content) => {
        blocked.resolve();
        await unblock.promise;
        return publish(channel, content);
      });
      const result = lastValueFrom(client.send('drain.values', 1).pipe(timeout(3000), toArray()));
      await started.promise;
      const closing = Promise.all([server.close(), server.close()]).then(() => { closed = true; });
      await lastValueFrom(client.emit('drain.values', 2));
      resume.resolve();
      await subscribed.promise;
      expect(closed).toBe(false);
      stream.next(1);
      await blocked.promise;
      stream.next(2);
      stream.complete();
      await Bun.sleep(20);
      expect(closed).toBe(false);
      unblock.resolve();
      await closing;
      expect(await result).toEqual([1, 2]);
      expect(calls).toBe(1);
      delay.mockRestore();
      await listen(server);
      expect(server.unwrap<[Bun.RedisClient]>()[0].connected).toBe(true);
    } finally {
      unblock.resolve();
      resume.resolve();
      stream.complete();
      await client.close();
      await server.close();
    }
  });
}

test('drain waits for asynchronous deserialization, error reply and event teardown', async () => {
  const url = redisUrl();
  const parsing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const event = new Subject<void>();
  const started = Promise.withResolvers<void>();
  const error = new Subject<void>();
  const server = new BunRedisServer({
    url, gracefulShutdown: true, gracePeriod: 2000,
    deserializer: { async deserialize(packet: unknown, options?: Record<string, unknown>) {
      if (options?.channel === 'broken') {
        parsing.resolve();
        await resume.promise;
      }
      return packet;
    } },
  });
  const client = new BunRedisClient({ url });
  server.addHandler('notify', async () => event, true);
  server.addHandler('broken', async () => defer(() => { started.resolve(); return error; }));
  try {
    await listen(server);
    await lastValueFrom(client.emit('notify', 1));
    const reply = lastValueFrom(client.send('broken', 1).pipe(timeout(2500))).catch((failure: unknown) => failure);
    await parsing.promise;
    const closing = server.close();
    resume.resolve();
    await started.promise;
    error.error('expected failure');
    expect(await reply).toBe('expected failure');
    expect(event.observed).toBe(true);
    event.complete();
    await closing;
    expect(server.unwrap<[undefined]>()[0]).toBeUndefined();
  } finally {
    resume.resolve();
    event.complete();
    error.complete();
    await client.close();
    await server.close();
  }
});

test('grace period expires once and cancels open streams without accepting more work', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 100 });
  const client = new BunRedisClient({ url });
  const active = Promise.withResolvers<void>();
  let teardowns = 0;
  server.addHandler('forever', async () => new Observable(() => {
    active.resolve();
    return () => { teardowns++; };
  }));
  const warning = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  await listen(server);
  const subscription = client.send('forever', 0).subscribe();
  try {
    await active.promise;
    const start = performance.now();
    const closing = server.close();
    await expect(listen(server)).rejects.toThrow('closing');
    await Promise.all([closing, server.close()]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(80);
    expect(teardowns).toBe(1);
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
    subscription.unsubscribe();
    await client.close();
    await server.close();
  }
});

for (const event of [true, false]) {
  test.skipIf(!nestAtLeast('11.1.4'))('deferred processing hooks stop at the deadline, event=' + event, async () => {
    const url = redisUrl();
    const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 60 });
    const client = new BunRedisClient({ url });
    const deferred = Promise.withResolvers<() => Promise<unknown>>();
    server.setOnProcessingStartHook((_transport, _context, run) => { deferred.resolve(run); });
    let calls = 0;
    server.addHandler('deferred', async () => { calls++; }, event);
    await listen(server);
    const request = event ? undefined : client.send('deferred', 1).subscribe();
    try {
      if (event) await lastValueFrom(client.emit('deferred', 1));
      const run = await deferred.promise;
      const start = performance.now();
      await server.close();
      expect(performance.now() - start).toBeGreaterThanOrEqual(45);
      await run();
      expect(calls).toBe(0);
    } finally {
      request?.unsubscribe();
      await client.close();
      await server.close();
    }
  });
}

test('late promise resolving to a stream cannot subscribe after graceful close and reopen', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 50 });
  const client = new BunRedisClient({ url });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let subscriptions = 0;
  server.addHandler('late', async () => {
    started.resolve();
    await resume.promise;
    return new Observable(() => { subscriptions++; });
  });
  await listen(server);
  const subscription = client.send('late', 0).subscribe();
  try {
    await started.promise;
    await server.close();
    await listen(server);
    resume.resolve();
    await Bun.sleep(20);
    expect(subscriptions).toBe(0);
  } finally {
    resume.resolve();
    subscription.unsubscribe();
    await client.close();
    await server.close();
  }
});

test.skipIf(!nestAtLeast('12.6.0'))('a rejected handler still drains its delayed Nest error publication', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 2000 });
  const client = new BunRedisClient({ url });
  const running = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const publishing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  server.addHandler('reject', async () => {
    running.resolve();
    await resume.promise;
    throw new Error('test failure');
  });
  const log = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  try {
    await listen(server);
    const [publisher] = server.unwrap<[Bun.RedisClient]>();
    const publish = publisher.publish.bind(publisher);
    const delay = spyOn(publisher, 'publish').mockImplementationOnce(async (channel, content) => {
      publishing.resolve();
      await release.promise;
      return publish(channel, content);
    });
    const error = lastValueFrom(client.send('reject', {}).pipe(timeout(2500))).catch((failure: unknown) => failure);
    await running.promise;
    const closing = server.close();
    resume.resolve();
    await publishing.promise;
    await Bun.sleep(20);
    expect(publisher.connected).toBe(true);
    release.resolve();
    await closing;
    expect(await error).toMatchObject({ status: 'error' });
    delay.mockRestore();
  } finally {
    resume.resolve();
    release.resolve();
    log.mockRestore();
    await client.close();
    await server.close();
  }
});

test('Nest app.close waits for an accepted request and the caller receives its response', async () => {
  const url = redisUrl();
  const running = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  @Controller()
  class Handler {
    @MessagePattern('accepted')
    work() {
      running.resolve();
      return result.promise;
    }
  }
  @Module({ controllers: [Handler] })
  class AppModule {}
  const strategy = new BunRedisServer({ url, gracefulShutdown: true });
  const app = await NestFactory.createMicroservice(AppModule, { strategy, logger: false, abortOnError: false });
  const client = new BunRedisClient({ url });
  let closing: Promise<void> | undefined;
  try {
    await app.listen();
    const response = lastValueFrom(client.send('accepted', 1).pipe(timeout(2000)));
    await running.promise;
    closing = app.close();
    result.resolve('finished');
    await closing;
    expect(await response).toBe('finished');
  } finally {
    result.resolve('finished');
    await client.close();
    await (closing ?? app.close());
  }
});

test.skipIf(!nestAtLeast('11.1.4'))('a failed processing hook cannot drop work it already started', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url, gracefulShutdown: true, gracePeriod: 1500 });
  const client = new BunRedisClient({ url });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const log = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  server.setOnProcessingStartHook((_transport, _context, run) => {
    void run();
    throw new Error('test hook failure');
  });
  server.addHandler('detached', async () => {
    started.resolve();
    await resume.promise;
    return 'sent';
  });
  try {
    await listen(server);
    const result = lastValueFrom(client.send('detached', 1).pipe(timeout(2000)));
    await started.promise;
    const closing = server.close();
    await Bun.sleep(20);
    expect(server.unwrap<[Bun.RedisClient]>()[0]?.connected).toBe(true);
    resume.resolve();
    await closing;
    expect(await result).toBe('sent');
  } finally {
    resume.resolve();
    log.mockRestore();
    await client.close();
    await server.close();
  }
});
