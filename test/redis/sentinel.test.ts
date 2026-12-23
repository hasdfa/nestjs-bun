import { expect, spyOn, test } from 'bun:test';
import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { EventPattern, MessagePattern, Payload } from '@nestjs/microservices';
import { lastValueFrom, timeout } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';
import { BunRedisModule, RedisPubSub } from '../../src/redis/index.js';
import type { BunRedisConnectionOptions } from '../../src/redis/index.js';
import { masterUrl, resolveSentinel } from '../../src/redis/sentinel.js';

const sentinelUrl = process.env.PLATFORM_BUN_TEST_SENTINEL ?? '';
const dataUrl = process.env.PLATFORM_BUN_TEST_SENTINEL_DATA ?? '';
const name = process.env.PLATFORM_BUN_TEST_SENTINEL_NAME ?? 'mymaster';
const config = { url: dataUrl, sentinel: { name, sentinels: [sentinelUrl] } };
const malformed = 'redis://:topsecret@host:notaport';
const settings = { logger: false, abortOnError: false } as const;

async function application(options: BunRedisConnectionOptions = config) {
  @Module({ imports: [BunRedisModule.forRoot(options)] })
  class AppModule {}
  return NestFactory.createApplicationContext(AppModule, settings);
}

async function replicaInfo(sentinel: Bun.RedisClient) {
  const [replica] = await sentinel.send('SENTINEL', ['REPLICAS', name]) as Record<string, string>[];
  return replica;
}

async function setupNodes(sentinel: Bun.RedisClient) {
  const master = await sentinel.send('SENTINEL', ['GET-MASTER-ADDR-BY-NAME', name]) as [string, string];
  const fields = await replicaInfo(sentinel);
  const replica = { host: fields.ip, port: fields.port };
  return {
    master,
    primary: new Bun.RedisClient(masterUrl(dataUrl, ...master)),
    replica,
    secondary: new Bun.RedisClient(masterUrl(dataUrl, replica.host, replica.port)),
  };
}

async function waitFor(condition: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await condition()) return;
    await Bun.sleep(200);
  }
  throw new Error('Sentinel fixture did not converge');
}

test('Sentinel validates configuration and reports credential-safe errors', async () => {
  expect(masterUrl('rediss://u:p@x:6379/2', '2001:db8::1', '6380')).toBe('rediss://u:p@[2001:db8::1]:6380/2');
  expect(masterUrl('redis://u:p@x:6379/2', '10.0.0.5', '6380')).toBe('redis://u:p@10.0.0.5:6380/2');
  const construct = spyOn(Bun, 'RedisClient');
  const sentinel = { name, sentinels: [malformed] };
  try {
    for (const [options, message] of [
      [{ sentinel }, 'requires a data-node URL'],
      [{ url: 'redis+unix:///tmp/redis.sock', sentinel }, 'TCP'],
      [{ url: 'redis://template', sentinel: { name, sentinels: [] } }, 'at least one Sentinel'],
      [{ url: malformed, sentinel }, 'not a valid URL'],
      [{ url: 'redis://template', sentinel }, 'sentinels[0]: failed'],
    ] as const) {
      // Clone the tuple literals into the public mutable option shape.
      const error: unknown = await resolveSentinel({
        ...options,
        sentinel: { name, sentinels: [...options.sentinel.sentinels] },
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain('topsecret');
      expect(Bun.inspect(error)).not.toContain('topsecret');
    }
    expect(construct).not.toHaveBeenCalled();
  } finally {
    construct.mockRestore();
  }
});

test.skipIf(!sentinelUrl)('the module skips failed Sentinels and connects to the master with data credentials', async () => {
  const app = await application({ url: dataUrl, sentinel: { name, sentinels: [malformed, 'redis://127.0.0.1:1', sentinelUrl] } });
  try {
    const client = app.get<Bun.RedisClient>('nestjs-bun.redis:');
    await client.set('sentinel', 'hello');
    expect(await client.get('sentinel')).toBe('hello');
    expect(await client.send('ROLE', [])).toMatchObject(['master', expect.anything(), expect.anything()]);
  } finally {
    await app.close();
  }
});

test.skipIf(!sentinelUrl)('the module rejects a replica still reported as master by Sentinel', async () => {
  const sentinel = new Bun.RedisClient(sentinelUrl);
  const monitoring = new BunRedisClient({ ...config, sentinelFailover: true });
  try {
    const { master, primary, replica, secondary } = await setupNodes(sentinel);
    const waitForReplica = () => waitFor(async () => {
      const info: unknown = await secondary.send('INFO', ['replication']);
      return typeof info === 'string' && info.includes('master_link_status:up\r\n');
    });
    try {
      await Promise.all([primary.connect(), secondary.connect()]);
      expect(await primary.send('ROLE', [])).toMatchObject(['master', expect.anything(), expect.anything()]);
      await waitForReplica();
      await monitoring.connect();
      const [old] = monitoring.unwrap<[Bun.RedisClient]>();
      try {
        await primary.send('REPLICAOF', [replica.host, replica.port]);
        await secondary.send('REPLICAOF', master);
        await expect(application().then(app => app.close())).rejects.toThrow('is a slave, not a master');
        await waitFor(async () => !old.connected);
        await expect(monitoring.connect()).rejects.toThrow('disconnected');
      } finally {
        await primary.send('REPLICAOF', ['NO', 'ONE']);
        await secondary.send('REPLICAOF', master);
        await waitForReplica();
      }
    } finally {
      primary.close();
      secondary.close();
    }
  } finally {
    await monitoring.close();
    sentinel.close();
  }
}, 75_000);

test.skipIf(!sentinelUrl)('the module pattern socket uses the resolved master endpoint', async () => {
  const app = await application();
  const sentinel = new Bun.RedisClient(sentinelUrl);
  const { primary, secondary } = await setupNodes(sentinel);
  try {
    const received = Promise.withResolvers<string>();
    const pubSub = app.get(RedisPubSub);
    await pubSub.psubscribe('s.*', received.resolve);
    expect(await primary.send('PUBSUB', ['NUMPAT'])).toBe(1);
    expect(await secondary.send('PUBSUB', ['NUMPAT'])).toBe(0);
    await primary.publish('s.a', 'from master');
    expect(await received.promise).toBe('from master');
  } finally {
    await app.close();
    primary.close();
    secondary.close();
    sentinel.close();
  }
});

test.skipIf(!sentinelUrl)('an unknown Sentinel master fails bootstrap without exposing credentials', async () => {
  const error: unknown = await application({ ...config, sentinel: { ...config.sentinel, name: 'nope' } })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('discovery failed for "nope"');
  expect((error as Error).message).toContain(new URL(sentinelUrl).host);
  for (const url of [sentinelUrl, dataUrl]) {
    expect((error as Error).message).not.toContain(new URL(url).password);
    expect(Bun.inspect(error)).not.toContain(new URL(url).password);
  }
});

function silentServer(open = () => {}) {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open, data() {} } });
  return { url: 'redis://127.0.0.1:' + listener.port, [Symbol.dispose]: () => listener.stop(true) };
}

test.skipIf(!sentinelUrl)('Sentinel discovery times out on a silent peer and tries the next one', async () => {
  using silent = silentServer();
  const connection = { url: dataUrl, sentinel: { name, sentinels: [silent.url, sentinelUrl], options: { connectionTimeout: 300 } } };
  const started = performance.now();
  const app = await application(connection);
  await app.close();
  expect(performance.now() - started).toBeGreaterThanOrEqual(275);
  const stalled = performance.now();
  const error: unknown = await application({
    ...connection, sentinel: { ...connection.sentinel, sentinels: [silent.url] },
  }).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('timed out');
  expect(performance.now() - stalled).toBeLessThan(1000);
});

test.skipIf(!sentinelUrl)('transport close cancels Sentinel discovery before contacting another peer', async () => {
  const opened = Promise.withResolvers<void>();
  using silent = silentServer(opened.resolve);
  let hits = 0;
  using second = silentServer(() => { hits++; });
  const client = new BunRedisClient({
    url: dataUrl, sentinel: { name, sentinels: [silent.url, second.url], options: { connectionTimeout: 5000 } },
  });
  const pending = client.connect().catch((error: unknown) => error);
  try {
    await opened.promise;
    await Bun.sleep(200);
    const start = performance.now();
    await client.close();
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Redis Sentinel discovery closed');
    expect(performance.now() - start).toBeLessThan(500);
    await Bun.sleep(300);
    expect(hits).toBe(0);
  } finally {
    await client.close();
  }
});

test.skipIf(!sentinelUrl)('the wildcard transport serves requests and events through Sentinel', async () => {
  const received = Promise.withResolvers<string>();

  @Controller()
  class SentinelController {
    @MessagePattern('users.*')
    request(@Payload() data: string) { return data; }

    @EventPattern('ev')
    event(@Payload() data: string) { received.resolve(data); }
  }

  @Module({ controllers: [SentinelController] })
  class TransportModule {}
  const server = await NestFactory.createMicroservice(TransportModule, {
    ...settings, strategy: new BunRedisServer({ ...config, wildcards: true }),
  });
  const client = new BunRedisClient(config);
  try {
    await server.listen();
    expect(await lastValueFrom(client.send('users.created', 'request').pipe(timeout(1500)))).toBe('request');
    await lastValueFrom(client.emit('ev', 'event').pipe(timeout(1500)));
    expect(await received.promise).toBe('event');
  } finally {
    await client.close();
    await server.close();
  }
});

function listen(server: BunRedisServer) {
  return new Promise<void>((resolve, reject) => void server.listen(error => error ? reject(error) : resolve()));
}

test('automatic failover requires Sentinel on both transports', async () => {
  const options = { sentinelFailover: true };
  await expect(new BunRedisClient(options).connect()).rejects.toThrow('sentinelFailover requires sentinel');
  await expect(listen(new BunRedisServer(options))).rejects.toThrow('sentinelFailover requires sentinel');
});

test.skipIf(!sentinelUrl)('closing during a stalled duplicate is bounded and closes the late subscriber', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<Bun.RedisClient>();
  const client = new BunRedisClient({ ...config, sentinelFailover: true });
  const late = new Bun.RedisClient(sentinelUrl);
  await late.connect();
  const duplicate = spyOn(Bun.RedisClient.prototype, 'duplicate').mockImplementationOnce(() => {
    started.resolve();
    return resume.promise;
  });
  const states: string[] = [];
  const status = client.status.subscribe(value => states.push(value));
  try {
    const pending = client.connect().catch((error: unknown) => error);
    await started.promise;
    const start = performance.now();
    const closing = client.close();
    await client.connect();
    await closing;
    expect(performance.now() - start).toBeLessThan(1500);
    expect(states.at(-1)).toBe('connected');
    expect(await pending).toBeInstanceOf(Error);
    resume.resolve(late);
    await waitFor(async () => !late.connected);
  } finally {
    duplicate.mockRestore();
    resume.resolve(late);
    status.unsubscribe();
    late.close();
    await client.close();
  }
});

test.skipIf(!sentinelUrl)('monitor keeps a working connection during a Sentinel outage and cancels pending probes', async () => {
  const opened = Promise.withResolvers<void>();
  using silent = silentServer(opened.resolve);
  const sentinels = [sentinelUrl];
  const client = new BunRedisClient({
    url: dataUrl, sentinel: { name, sentinels, options: { connectionTimeout: 5000 } }, sentinelFailover: true,
  });
  try {
    await client.connect();
    const [original] = client.unwrap<[Bun.RedisClient]>();
    sentinels[0] = silent.url;
    await opened.promise;
    await client.connect();
    expect(client.unwrap<[Bun.RedisClient]>()[0]).toBe(original);
    const start = performance.now();
    await client.close();
    expect(performance.now() - start).toBeLessThan(750);
    expect(original.connected).toBe(false);
  } finally {
    await client.close();
  }
});

test.skipIf(!sentinelUrl)('failed or stalled replacement subscriptions are retried before reporting ready', async () => {
  const server = new BunRedisServer({ ...config, sentinelFailover: true, options: { connectionTimeout: 500 } });
  const client = new BunRedisClient(config);
  const states: string[] = [];
  const status = server.status.subscribe(value => states.push(value));
  const closes: string[] = [];
  server.on('close', link => closes.push(link));
  const subscribe = RedisPubSub.prototype.subscribe;
  const stalled = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let attempts = 0;
  let firstAttemptCloses: string[] = [];
  server.addHandler('retry', async (value: string) => value);
  const probe = spyOn(RedisPubSub.prototype, 'subscribe').mockImplementation(async function (this: RedisPubSub, key, handler) {
    if (key === 'retry') {
      attempts++;
      if (attempts === 2) {
        firstAttemptCloses = [...closes];
        throw new Error('registration failed');
      }
      if (attempts === 3) {
        entered.resolve();
        await stalled.promise;
      }
    }
    return subscribe.call(this, key, handler);
  });
  try {
    await listen(server);
    const [publisher, subscriber] = server.unwrap<[Bun.RedisClient, Bun.RedisClient]>();
    await publisher.send('CLIENT', ['KILL', 'ID', String(await subscriber.send('CLIENT', ['ID']))]);
    await entered.promise;
    expect(states).toEqual(['connected', 'disconnected']);
    expect(firstAttemptCloses).toEqual(['sub', 'pub']);
    await expect(listen(server)).rejects.toThrow('disconnected');
    await waitFor(async () => states.length === 3);
    expect(attempts).toBe(4);
    expect(states.at(-1)).toBe('connected');
    expect(await lastValueFrom(client.send('retry', 'ok').pipe(timeout(1500)))).toBe('ok');
  } finally {
    stalled.resolve();
    probe.mockRestore();
    status.unsubscribe();
    await Promise.all([client.close(), server.close()]);
  }
}, 15_000);

test.skipIf(!sentinelUrl)('opted-in transports follow a promoted master while a module stays pinned', async () => {
  const sentinel = new Bun.RedisClient(sentinelUrl);
  const oldApp = await application();
  const options = { ...config, sentinelFailover: true };
  const server = new BunRedisServer(options);
  const wildcard = new BunRedisServer({ ...options, wildcards: true });
  const draining = new BunRedisServer({ ...options, gracefulShutdown: true, gracePeriod: 45_000 });
  const afterPromotion = new BunRedisServer({ ...options, gracefulShutdown: true });
  const eventAccepted = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let drainCalls = 0;
  let closed = false;
  for (const transport of [draining, afterPromotion]) {
    transport.setOnProcessingStartHook?.((_id, _context, run) => { void run(); });
  }
  afterPromotion.addHandler('drain-event', async () => {
    eventAccepted.resolve();
    await finish.promise;
  }, true);
  draining.addHandler('draining', async () => {
    drainCalls++;
    accepted.resolve();
    await finish.promise;
    return 'stale';
  });
  const client = new BunRedisClient({ ...options, maxPendingRequests: 1 });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  server.addHandler('echo', async (data: string) => {
    calls.push(data);
    if (data === 'pending') {
      started.resolve();
      await release.promise;
    }
    return data;
  });
  wildcard.addHandler('wild.*', async (value: string) => value);
  const transports = [server, wildcard, client, afterPromotion];
  const states = transports.map(() => [] as string[]);
  const subscriptions = transports.map((transport, index) => transport.status.subscribe(state => states[index].push(state)));
  try {
    const original = oldApp.get<Bun.RedisClient>('nestjs-bun.redis:');
    await original.set('sentinel-failover', 'before');
    await Promise.all([listen(server), listen(wildcard), listen(draining), listen(afterPromotion), client.connect()]);
    const [oldPublisher] = draining.unwrap<[Bun.RedisClient]>();
    await oldPublisher.publish('drain-event', JSON.stringify({ pattern: 'drain-event', data: 1 }));
    await eventAccepted.promise;
    const drainPublish = spyOn(oldPublisher, 'publish');
    await oldPublisher.publish('draining', JSON.stringify({ pattern: 'draining', id: 'old', data: 1 }));
    await accepted.promise;
    const closing = draining.close().then(() => { closed = true; });
    const old = transports.map(transport => transport.unwrap<[Bun.RedisClient]>()[0]);
    const deferred = server.getHandlerByPattern('echo')!;
    const interrupted = lastValueFrom(client.send('echo', 'pending')).catch((error: unknown) => error);
    await started.promise;
    await sentinel.send('SENTINEL', ['FAILOVER', name]);
    await waitFor(async () => (await original.send('ROLE', []) as unknown[])[0] === 'slave');
    const error: unknown = await original.set('sentinel-failover', 'old').catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('READONLY');

    const freshApp = await application();
    try {
      const fresh = freshApp.get<Bun.RedisClient>('nestjs-bun.redis:');
      await fresh.set('sentinel-failover', 'new');
      expect(await fresh.get('sentinel-failover')).toBe('new');
    } finally {
      await freshApp.close();
    }
    await waitFor(async () => states.every(log => log.includes('disconnected') && log.at(-1) === 'connected'));
    await waitFor(async () => !oldPublisher.connected);
    let eventClosed = false;
    const eventClosing = afterPromotion.close().then(() => { eventClosed = true; });
    await Bun.sleep(20);
    expect(eventClosed).toBe(false);
    expect(closed).toBe(false);
    finish.resolve();
    await Promise.all([closing, eventClosing]);
    expect(drainCalls).toBe(1);
    expect(drainPublish).toHaveBeenCalledTimes(1);
    drainPublish.mockRestore();
    expect(await interrupted).toMatchObject({ message: 'Redis client disconnected during request' });
    release.resolve();
    for (const previous of old) expect(previous.connected).toBe(false);
    for (const transport of [server, wildcard, client]) {
      const [publisher] = transport.unwrap<[Bun.RedisClient]>();
      expect((await publisher.send('ROLE', []) as unknown[])[0]).toBe('master');
    }
    expect(await lastValueFrom(client.send('echo', 'fresh').pipe(timeout(1500)))).toBe('fresh');
    expect(await lastValueFrom(client.send('wild.echo', 'fresh').pipe(timeout(1500)))).toBe('fresh');
    await deferred('stale');
    expect(calls).toEqual(['pending', 'fresh']);
  } finally {
    release.resolve();
    finish.resolve();
    await draining.close();
    for (const subscription of subscriptions) subscription.unsubscribe();
    await Promise.all(transports.map(transport => transport.close()));
    await oldApp.close();
    sentinel.close();
  }
}, 75_000);
