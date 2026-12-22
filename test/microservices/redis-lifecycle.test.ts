import { expect, spyOn, test } from 'bun:test';
import { Observable, lastValueFrom, timeout, timer, take, toArray } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';
import { RedisPubSub } from '../../src/redis/index.js';
import { redisUrl } from '../helpers.js';

function listen(server: BunRedisServer) {
  return new Promise<void>((resolve, reject) => void server.listen(error => error ? reject(error) : resolve()));
}

test('reconnect restores live exact listeners once and never revives unsubscribed channels', async () => {
  const admin = new Bun.RedisClient(redisUrl());
  const restored = Promise.withResolvers<void>();
  const pubSub = new RedisPubSub(admin, undefined, ready => restored.resolve(ready));
  const messages: string[] = [];
  try {
    const first = await pubSub.subscribe('exact', message => messages.push('first:' + message));
    const received = Promise.withResolvers<void>();
    await pubSub.subscribe('exact', message => {
      messages.push('second:' + message);
      received.resolve();
    });
    const off = await pubSub.subscribe('gone', () => {});
    await off();
    await first();
    await first();
    await pubSub.subscribe('other', message => messages.push('other:' + message));
    expect(await admin.send('CLIENT', ['KILL', 'TYPE', 'pubsub'])).toBe(1);
    await restored.promise;
    expect(await admin.publish('gone', 'ignored')).toBe(0);
    expect(await admin.publish('exact', 'one')).toBe(1);
    await received.promise;
    await pubSub.subscribe('exact', message => messages.push('new:' + message));
    await admin.publish('exact', 'two');
    const done = Promise.withResolvers<void>();
    await pubSub.subscribe('other', () => done.resolve());
    await admin.publish('other', 'last');
    await done.promise;
    expect(messages).toEqual(['second:one', 'second:two', 'new:two', 'other:last']);
  } finally {
    await pubSub.close();
    admin.close();
  }
});

test('both transports report exact subscriber recovery, reject interrupted RPCs and handle new ones', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url });
  const client = new BunRedisClient({ url });
  const admin = new Bun.RedisClient(url);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  let calls = 0;
  server.addHandler('recover', async (value: string) => {
    calls++;
    started.resolve();
    return value === 'slow' ? finish.promise : value;
  });
  const states: string[][] = [[], []];
  const subscriptions = [server, client].map((transport, index) =>
    transport.status.subscribe(state => states[index].push(state)));
  try {
    await listen(server);
    await client.connect();
    const reconnects = [server, client].map(transport => new Promise<void>(resolve => {
      transport.on('ready', link => { if (link === 'sub') resolve(); });
    }));
    const interrupted = lastValueFrom(client.send('recover', 'slow')).catch((error: unknown) => error);
    await started.promise;
    expect(await admin.send('CLIENT', ['KILL', 'TYPE', 'pubsub'])).toBe(2);
    await Promise.all(reconnects);
    expect(await interrupted).toMatchObject({ message: 'Redis client disconnected during request' });
    finish.resolve('old');
    expect(await lastValueFrom(client.send('recover', 'new').pipe(timeout(1500)))).toBe('new');
    expect(calls).toBe(2);
    for (const log of states) expect(log).toEqual(['connected', 'disconnected', 'connected']);
  } finally {
    finish.resolve('old');
    for (const subscription of subscriptions) subscription.unsubscribe();
    admin.close();
    await client.close();
    await server.close();
  }
});

test('pending limit, timeout, cancellation and streaming inactivity reset', async () => {
  const url = redisUrl();
  expect(() => new BunRedisClient({ requestTimeoutMs: -1 })).toThrow('requestTimeoutMs');
  expect(() => new BunRedisClient({ maxPendingRequests: 0 })).toThrow('maxPendingRequests');
  const server = new BunRedisServer({ url });
  const client = new BunRedisClient({ url, maxPendingRequests: 1, requestTimeoutMs: 200 });
  server.addHandler('finite', async () => timer(20, 80).pipe(take(5)));
  try {
    await listen(server);
    await client.connect();
    const first = lastValueFrom(client.send('absent', {})).catch((error: unknown) => error);
    const excess = await lastValueFrom(client.send('finite', {})).catch((error: unknown) => error);
    expect(excess).toMatchObject({ message: 'Redis maxPendingRequests exceeded' });
    expect(await first).toMatchObject({ message: 'Redis request timed out after 200 ms' });
    const cancelled = client.send('absent', {}).subscribe();
    await Bun.sleep(20);
    cancelled.unsubscribe();
    expect(await lastValueFrom(client.send('finite', {}).pipe(toArray()))).toEqual([0, 1, 2, 3, 4]);
    const [admin] = client.unwrap<[Bun.RedisClient]>();
    expect(await admin.send('PUBSUB', ['NUMSUB', 'absent.reply'])).toEqual(['absent.reply', 0]);
  } finally {
    await client.close();
    await server.close();
  }
});

test('closing a Redis server tears down active streams and prevents late subscriptions', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url });
  const client = new BunRedisClient({ url });
  const active = Promise.withResolvers<void>();
  const event = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let opened = 0;
  let closed = 0;
  server.addHandler('event', async () => new Observable(() => {
    opened++;
    event.resolve();
    return () => { closed++; };
  }), true);
  server.addHandler('stream', async (late: boolean) => {
    if (late) {
      delayed.resolve();
      await resume.promise;
    }
    return new Observable(() => {
      opened++;
      active.resolve();
      return () => { closed++; };
    });
  });
  try {
    await listen(server);
    const a = client.send('stream', false).subscribe();
    const b = client.send('stream', true).subscribe();
    await lastValueFrom(client.emit('event', 'start'));
    await Promise.all([active.promise, delayed.promise, event.promise]);
    await server.close();
    expect(closed).toBe(2);
    resume.resolve();
    await Bun.sleep(20);
    expect(opened).toBe(2);
    a.unsubscribe();
    b.unsubscribe();
  } finally {
    resume.resolve();
    await client.close();
    await server.close();
  }
});

test('stalled subscription setup cannot build an unbounded queue of timed-out calls', async () => {
  const client = new BunRedisClient({ url: redisUrl(), maxPendingRequests: 1, requestTimeoutMs: 30 });
  const resume = Promise.withResolvers<void>();
  const original = RedisPubSub.prototype.subscribe;
  const subscribe = spyOn(RedisPubSub.prototype, 'subscribe').mockImplementation(async function (this: RedisPubSub, key, handler) {
    await resume.promise;
    return original.call(this, key, handler);
  });
  const request = (channel: string) => lastValueFrom(client.send(channel, 1)).catch((error: unknown) => error);
  try {
    await client.connect();
    expect(await request('stalled')).toMatchObject({ message: 'Redis request timed out after 30 ms' });
    expect(await request('stalled')).toMatchObject({ message: 'Redis request timed out after 30 ms' });
    expect(await request('other')).toMatchObject({ message: 'Redis reply subscription cleanup backlog exceeded' });
    expect(subscribe).toHaveBeenCalledTimes(1);
  } finally {
    subscribe.mockRestore();
    resume.resolve();
    await client.close();
  }
});

test('a permanently lost subscriber rejects listen until explicitly closed and reopened', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url, options: { autoReconnect: false } });
  const admin = new Bun.RedisClient(url);
  const closed = Promise.withResolvers<void>();
  server.addHandler('retry', async (value: string) => value);
  try {
    await listen(server);
    server.on('close', link => { if (link === 'sub') closed.resolve(); });
    expect(await admin.send('CLIENT', ['KILL', 'TYPE', 'pubsub'])).toBe(1);
    await closed.promise;
    const failure = await listen(server).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: 'Redis server is disconnected' });
    await server.close();
    await listen(server);
    expect(await admin.send('PUBSUB', ['NUMSUB', 'retry'])).toEqual(['retry', 1]);
  } finally {
    admin.close();
    await server.close();
  }
});
