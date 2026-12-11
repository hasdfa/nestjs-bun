import { expect, test } from 'bun:test';
import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  ClientRedis, Ctx, EventPattern, MessagePattern, Payload, RedisContext, RpcException, Transport,
} from '@nestjs/microservices';
import { concat, lastValueFrom, map, of, take, timeout, timer, toArray } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';

import { redisUrl } from '../helpers.js';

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

      @MessagePattern('error')
      error() { throw new RpcException('expected'); }

      @EventPattern('event')
      event(@Payload() data: string, @Ctx() rawContext: unknown) {
        const context = rawContext as RedisContext;
        event.resolve({ data, channel: context.getChannel(), metadata: context.getMetadata() });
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

      const metadata = { trace: pairing, tenant: 'demo' };
      client.setOnDispatchHook(packet => { packet.metadata = metadata; });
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
