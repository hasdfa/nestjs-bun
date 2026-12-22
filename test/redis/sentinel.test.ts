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
      try {
        await primary.send('REPLICAOF', [replica.host, replica.port]);
        await secondary.send('REPLICAOF', master);
        await expect(application().then(app => app.close())).rejects.toThrow('is a slave, not a master');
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

test.skipIf(!sentinelUrl)('only a fresh Sentinel connection discovers a promoted master', async () => {
  const sentinel = new Bun.RedisClient(sentinelUrl);
  const oldApp = await application();
  try {
    const original = oldApp.get<Bun.RedisClient>('nestjs-bun.redis:');
    await original.set('sentinel-failover', 'before');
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
  } finally {
    await oldApp.close();
    sentinel.close();
  }
}, 60_000);
