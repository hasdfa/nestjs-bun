import { expect, spyOn, test } from 'bun:test';
import { Controller, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  ClientRedis, Ctx, EventPattern, MessagePattern, Payload, RedisContext, RpcException, ServerRedis, Transport,
} from '@nestjs/microservices';
import { concat, lastValueFrom, map, of, take, timeout, timer, toArray } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';

import { redisUrl } from '../helpers.js';
import { nestAtLeast, nestMajor } from '../nest.js';

for (const pairing of ['stock client ↔ Bun server', 'Bun client ↔ stock server'] as const) {
  test(pairing + ' streams overlapping replies, handles cancellation and errors, and carries event metadata', async () => {
    const url = redisUrl();
    const parsed = new URL(url);
    const stockOptions = { host: parsed.hostname, port: Number(parsed.port), password: decodeURIComponent(parsed.password) };
    const event = Promise.withResolvers<{ data: string; channel: string; metadata: unknown }>();

    @Controller()
    class TransportController {
      @MessagePattern('sequence')
      sequence(@Payload() data: string) {
        return concat(of(`${data}:1`), timer(35).pipe(map(() => `${data}:2`)), of(`${data}:3`));
      }

      @MessagePattern('transport-echo')
      echo(@Payload() data: string) { return data; }

      @MessagePattern('error')
      error() { throw new RpcException('expected'); }

      @EventPattern('event')
      event(@Payload() data: string, @Ctx() rawContext: unknown) {
        const context = rawContext as RedisContext;
        event.resolve({ data, channel: context.getChannel(), metadata: nestMajor >= 12 ? context.getMetadata() : undefined });
      }
    }

    @Module({ controllers: [TransportController] })
    class TransportModule {}
    const options = { logger: false, abortOnError: false } as const;
    const bunServer = pairing.startsWith('stock') ? new BunRedisServer({ url }) : undefined;
    const server = await NestFactory.createMicroservice(TransportModule, bunServer
      ? { ...options, strategy: bunServer }
      : { ...options, transport: Transport.REDIS, options: stockOptions });
    const client = bunServer ? new ClientRedis(stockOptions) : new BunRedisClient({ url });
    const inspect = new Bun.RedisClient(url);
    try {
      await Promise.all([server.listen(), client.connect()]);
      expect(await lastValueFrom(client.send<string>('transport-echo', 'plain reply').pipe(timeout(2500))))
        .toBe('plain reply');
      const request = (name: string) => client.send<string>('sequence', name).pipe(timeout(2500));
      const [left, right, early] = await Promise.all([
        lastValueFrom(request('left').pipe(toArray())),
        lastValueFrom(request('right').pipe(toArray())),
        lastValueFrom(request('early').pipe(take(1))),
      ]);
      expect(left).toEqual(['left:1', 'left:2', 'left:3']);
      expect(right).toEqual(['right:1', 'right:2', 'right:3']);
      expect(early).toBe('early:1');
      // Capture the rejection without running Bun's synchronous promise matcher during socket I/O.
      const [next, failed] = await Promise.all([
        lastValueFrom(request('reopen').pipe(toArray())),
        lastValueFrom(client.send('error', 'test').pipe(timeout(2500))).then(
          value => ({ value }),
          (error: unknown) => ({ error }),
        ),
      ]);
      expect(next).toEqual(['reopen:1', 'reopen:2', 'reopen:3']);
      expect(failed).toMatchObject({ error: { status: 'error', message: 'expected' } });

      const metadata = nestMajor >= 12 ? { trace: pairing, tenant: 'demo' } : undefined;
      if (metadata) client.setOnDispatchHook(packet => { packet.metadata = metadata; });
      await lastValueFrom(client.emit('event', 'payload').pipe(timeout(2500)));
      expect(await event.promise).toEqual({ data: 'payload', channel: 'event', metadata });
    } finally {
      await client.close();
      await server.close();
    }
    try {
      expect(await inspect.send('PUBSUB', ['NUMSUB', 'sequence', 'sequence.reply', 'event', 'error']))
        .toEqual(['sequence', 0, 'sequence.reply', 0, 'event', 0, 'error', 0]);
    } finally {
      inspect.close();
    }
  });
}

test('reply subscriptions survive repeated last-request cleanup while other patterns subscribe', async () => {
  const url = redisUrl();
  const options = new URL(url);
  @Controller()
  class Echo {
    @MessagePattern('churn')
    primary(@Payload() data: number) { return data; }

    @MessagePattern('parallel')
    other(@Payload() data: number) { return -data; }
  }
  @Module({ controllers: [Echo] })
  class EchoModule {}
  const server = await NestFactory.createMicroservice(EchoModule, {
    logger: false, abortOnError: false, transport: Transport.REDIS,
    options: { host: options.hostname, port: Number(options.port), password: decodeURIComponent(options.password) },
  });
  const client = new BunRedisClient({ url });
  const send = (pattern: string, value: number) => lastValueFrom(client.send<number>(pattern, value).pipe(timeout(1500)));
  try {
    await server.listen();
    for (let i = 1; i <= 60; i++) {
      expect(await send('churn', i)).toBe(i);
      expect(await Promise.all([send('parallel', i), send('churn', i + 1)])).toEqual([-i, i + 1]);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('Bun server matches stock Redis processing hooks for a streamed reply', async () => {
  const url = redisUrl();
  const parsed = new URL(url);
  const options = { host: parsed.hostname, port: Number(parsed.port), password: decodeURIComponent(parsed.password) };

  @Controller()
  class HookController {
    @MessagePattern('hook-sequence')
    sequence() { return of(1, 2, 3); }
  }
  @Module({ controllers: [HookController] })
  class HookModule {}

  async function check(strategy: ServerRedis | BunRedisServer) {
    const calls = { starts: 0, ends: 0 };
    strategy.setOnProcessingStartHook?.((_transport, _context, run) => {
      calls.starts++;
      return run();
    });
    strategy.setOnProcessingEndHook?.(() => { calls.ends++; });
    const app = await NestFactory.createMicroservice(HookModule, { strategy, logger: false, abortOnError: false });
    const client = new ClientRedis(options);
    try {
      await app.listen();
      expect(await lastValueFrom(client.send('hook-sequence', {}).pipe(timeout(2500), toArray()))).toEqual([1, 2, 3]);
      return calls;
    } finally {
      await client.close();
      await app.close();
    }
  }

  const stock = new ServerRedis(options);
  const expected = await check(stock);
  expect(expected).toEqual(nestAtLeast('11.1.4')
    ? { starts: 1, ends: nestMajor >= 12 ? 1 : 3 }
    : { starts: 0, ends: 0 });
  expect(await check(new BunRedisServer({ url }))).toEqual(expected);
});

const stockConcreteReplies = typeof Reflect.get(ServerRedis.prototype, 'assertWildcardChannelLength') === 'function';

for (const stockServer of [false, true]) {
  const pairing = stockServer ? 'Bun client ↔ stock wildcard server' : 'stock client ↔ Bun wildcard server';
  test.skipIf(stockServer && !stockConcreteReplies)(pairing + ' streams replies and gives exact handlers priority', async () => {
    const url = redisUrl();
    const parsed = new URL(url);
    const stockOptions = { host: parsed.hostname, port: Number(parsed.port), password: decodeURIComponent(parsed.password) };
    const placed = Promise.withResolvers<unknown>();
    const events: string[] = [];
    const wildcardRequests: string[] = [];
    const exactRequests: string[] = [];

    @Controller()
    class WildcardController {
      @MessagePattern('users.*')
      users(@Payload() data: string, @Ctx() context: RedisContext) {
        wildcardRequests.push(context.getChannel());
        return of(data, context.getChannel());
      }

      @MessagePattern('users.exact')
      exact(@Payload() data: string, @Ctx() context: RedisContext) {
        exactRequests.push(context.getChannel());
        return data;
      }

      @EventPattern('users.?xact')
      exactEvent(@Ctx() context: RedisContext) {
        events.push(context.getChannel());
      }

      @EventPattern('orders.*')
      order(@Ctx() context: RedisContext) {
        placed.resolve(nestMajor >= 12 ? context.getMetadata() : undefined);
      }
    }

    @Module({ controllers: [WildcardController] })
    class WildcardModule {}
    const strategy = stockServer
      ? new ServerRedis({ ...stockOptions, wildcards: true })
      : new BunRedisServer({ url, wildcards: true });
    const server = await NestFactory.createMicroservice(WildcardModule, { strategy, logger: false, abortOnError: false });
    const client = stockServer ? new BunRedisClient({ url }) : new ClientRedis(stockOptions);
    const reply = (channel: string) => lastValueFrom(client.send<string>(channel, 'hello').pipe(timeout(1500), toArray()));
    try {
      await server.listen();
      expect(await reply('users.created')).toEqual(['hello', 'users.created']);
      expect(await reply('users.exact')).toEqual(['hello']);
      const metadata = nestMajor >= 12 ? { trace: pairing } : undefined;
      if (metadata) client.setOnDispatchHook(packet => { packet.metadata = metadata; });
      await lastValueFrom(client.emit('orders.placed', 'payload').pipe(timeout(1500)));
      expect(await placed.promise).toEqual(metadata);
      expect(wildcardRequests).toEqual(['users.created']);
      expect(exactRequests).toEqual(['users.exact']);
      expect(events).toEqual(['users.exact']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test.skipIf(stockServer && !stockConcreteReplies)(pairing + ' bounds wildcard request channels', async () => {
    const url = redisUrl();
    const parsed = new URL(url);
    const stockOptions = { host: parsed.hostname, port: Number(parsed.port), password: decodeURIComponent(parsed.password) };
    const longExact = 'exact.channel.longer.than.16';
    const longEvent = 'ev.' + 'x'.repeat(40);
    const longRequest = 'rq.' + 'x'.repeat(40);
    const received = Promise.withResolvers<string>();

    @Controller()
    class LengthController {
      @EventPattern('ev.*')
      event(@Ctx() context: RedisContext) { received.resolve(context.getChannel()); }

      @MessagePattern('rq.*')
      wildcard(@Ctx() context: RedisContext) { return context.getChannel(); }

      @MessagePattern(longExact)
      exact(@Ctx() context: RedisContext) { return context.getChannel(); }
    }

    @Module({ controllers: [LengthController] })
    class LengthModule {}
    const channels: unknown[] = [];
    const deserializer = {
      deserialize(packet: unknown, options?: Record<string, unknown>) {
        channels.push(options?.channel);
        return packet;
      },
    };
    const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      for (const limit of [16, 0]) {
        const options = { wildcards: true, maxWildcardChannelLength: limit, deserializer };
        const strategy = stockServer
          ? new ServerRedis({ ...stockOptions, ...options })
          : new BunRedisServer({ url, ...options });
        const server = await NestFactory.createMicroservice(LengthModule, { strategy, logger: false, abortOnError: false });
        const client = new ClientRedis(stockOptions);
        const reply = (channel: string, ms: number) => lastValueFrom(client.send(channel, {}).pipe(timeout(ms)));
        try {
          await server.listen();
          if (limit) {
            await lastValueFrom(client.emit(longEvent, {}).pipe(timeout(1500)));
            expect(await received.promise).toBe(longEvent);
            expect(await reply(longExact, 1500)).toBe(longExact);
            const error: unknown = await reply(longRequest, 300).catch((error: unknown) => error);
            expect(error).toBeInstanceOf(Error);
            expect((error as Error).name).toBe('TimeoutError');
            expect(Bun.inspect(errors.mock.calls)).toContain('exceeds the maximum allowed 16 characters');
          } else {
            expect(await reply(longRequest, 1500)).toBe(longRequest);
          }
          expect(channels.at(-1)).toBe('rq.*');
        } finally {
          await client.close();
          await server.close();
        }
      }
    } finally {
      errors.mockRestore();
    }
  });
}

test('request ids are numbers or short strings', async () => {
  const url = redisUrl();
  const strategy = new BunRedisServer({ url });
  const handled: unknown[] = [];
  strategy.addHandler('packet-id', async (value: unknown) => { handled.push(value); return value; }, false);
  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const publisher = new Bun.RedisClient(url);
  const subscriber = await publisher.duplicate();
  const replies: unknown[] = [];
  const last = Promise.withResolvers<void>();
  try {
    await new Promise<void>((resolve, reject) => void strategy.listen(error => error ? reject(error) : resolve()));
    await subscriber.subscribe('packet-id.reply', message => {
      const { id, response } = JSON.parse(message) as { id: unknown; response: unknown };
      replies.push([id, response]);
      if (id === 'last') last.resolve();
    });
    const ids = ['x'.repeat(257), null, { nested: true }, 7, 'y'.repeat(256), 'last'];
    for (const [data, id] of ids.entries()) {
      await publisher.publish('packet-id', JSON.stringify({ id, pattern: 'packet-id', data }));
    }
    await last.promise;
    expect(handled).toEqual([3, 4, 5]);
    expect(replies).toEqual([[7, 3], ['y'.repeat(256), 4], ['last', 5]]);
    expect(errors).toHaveBeenCalledTimes(3);
  } finally {
    errors.mockRestore();
    subscriber.close();
    publisher.close();
    await strategy.close();
  }
});

test('sharing wildcard server options leaves the Bun client on its exact subscriber', async () => {
  const url = redisUrl();
  const options = { url, wildcards: true };
  const strategy = new BunRedisServer(options);
  strategy.addHandler('share.*', async (value: string) => value, false);
  const client = new BunRedisClient(options);
  const admin = new Bun.RedisClient(url);
  const clients = async () => Number(String(await admin.send('INFO', ['clients'])).match(/connected_clients:(\d+)/)?.[1]);
  try {
    await new Promise<void>((resolve, reject) => void strategy.listen(error => error ? reject(error) : resolve()));
    const before = await clients();
    const patterns = await admin.send('PUBSUB', ['NUMPAT']);
    await client.connect();
    expect(await clients() - before).toBe(2);
    expect(await admin.send('PUBSUB', ['NUMPAT'])).toBe(patterns);
    expect(client.unwrap<[Bun.RedisClient, Bun.RedisClient]>()[1]).toBeInstanceOf(Bun.RedisClient);
    expect(strategy.unwrap<[Bun.RedisClient, undefined]>()[1]).toBeUndefined();
    expect(await lastValueFrom(client.send('share.a', 'hello').pipe(timeout(1500)))).toBe('hello');
  } finally {
    admin.close();
    await client.close();
    await strategy.close();
  }
});

for (const reconnect of [false, true]) {
  test('wildcard server ' + (reconnect ? 'announces resubscribe on reconnect' : 'reports a lost subscriber'), async () => {
    const url = redisUrl();
    const strategy = new BunRedisServer({ url, wildcards: true, options: reconnect ? {} : { maxRetries: 0 } });
    strategy.addHandler('lifecycle.*', async (value: string) => value, false);
    const client = new BunRedisClient({ url });
    const admin = new Bun.RedisClient(url);
    const disconnected = Promise.withResolvers<void>();
    const lifecycle = Promise.withResolvers<string>();
    const status = strategy.status.subscribe(value => { if (value === 'disconnected') disconnected.resolve(); });
    try {
      await new Promise<void>((resolve, reject) => void strategy.listen(error => error ? reject(error) : resolve()));
      strategy.on(reconnect ? 'ready' : 'close', client => lifecycle.resolve(client));
      expect(await admin.send('CLIENT', ['KILL', 'TYPE', 'pubsub'])).toBe(1);
      expect(await lifecycle.promise).toBe('sub');
      expect(strategy.unwrap<[Bun.RedisClient]>()[0].connected).toBe(true);
      if (reconnect) {
        expect(await lastValueFrom(client.send('lifecycle.a', 'hello').pipe(timeout(1500)))).toBe('hello');
      } else {
        await disconnected.promise;
      }
    } finally {
      status.unsubscribe();
      admin.close();
      await client.close();
      await strategy.close();
    }
  });
}
