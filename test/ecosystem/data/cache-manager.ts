import { beforeEach, expect, test } from 'bun:test';
import KeyvRedis from '@keyv/redis';
import { CACHE_MANAGER, CacheInterceptor, CacheKey, CacheModule, CacheTTL } from '@nestjs/cache-manager';
import { Controller, Get, HttpCode, Inject, Module, Param, Post, Sse, StreamableFile, UseInterceptors } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { Keyv } from 'keyv';
import { of } from 'rxjs';
import { httpApps, listen } from '../../helpers.js';
import { nestMajor } from './nest.js';
import { redis, until } from './services.js';

const { create } = httpApps();
const server = redis(5);
let calls = 0;
beforeEach(async () => { calls = 0; await server.flush(); });

@Controller()
@UseInterceptors(CacheInterceptor)
class Cached {
  constructor(@Inject(CACHE_MANAGER) private readonly cache: Cache) {}

  @Get('json/:id') @HttpCode(202) json(@Param('id') id: string) { return { id, calls: ++calls }; }
  @Get('text') text() { return `call ${++calls}`; }
  @CacheTTL(500) @Get('short') short() { return { calls: ++calls }; }
  @CacheKey('named') @Get('named') named() { return { calls: ++calls }; }
  @Post('json') post() { return { calls: ++calls }; }
  @Get('file') file() { return new StreamableFile(Buffer.from(`file ${++calls}`)); }
  @Get('web') web() { return new Response(`web ${++calls}`); }
  @Sse('events') events() { return of({ data: `event ${++calls}` }); }
  @Post('evict') async evict() { await this.cache.del('named'); return {}; }
}

@Module({ imports: [CacheModule.register()], controllers: [Cached] })
class MemoryModule {}

@Module({
  imports: [CacheModule.registerAsync({ useFactory: () => ({ stores: [new Keyv({ store: new KeyvRedis(server.url) })] }) })],
  controllers: [Cached],
})
class RedisModule {}

for (const [name, module] of [['memory', MemoryModule], ['Redis', RedisModule]] as const) {
  // The interceptor replies without waiting for the store, so a test has to.
  const start = async () => {
    const app = await create(module);
    const cache = app.get<Cache>(CACHE_MANAGER);
    const has = async (key: string) => await cache.get(key) !== undefined;
    return { call: await listen(app), stored: (key: string) => until(() => has(key)), expired: (key: string) => until(async () => !await has(key)) };
  };

  test(`${name}: CacheInterceptor replays GET replies per URL`, async () => {
    const { call, stored } = await start();
    const read = async (path: string) => {
      const response = await call(path);
      return { status: response.status, type: response.headers.get('content-type'), cache: response.headers.get('x-cache'), body: await response.text() };
    };
    for (const path of ['/json/a', '/json/a?page=2', '/text']) {
      const first = await read(path);
      expect(first).toMatchObject({ status: path === '/text' ? 200 : 202, cache: 'MISS' });
      await stored(path);
      expect(await read(path)).toEqual({ ...first, cache: 'HIT' });
    }
    expect(calls).toBe(3);
  });

  test(`${name}: TTL, custom keys and eviction`, async () => {
    const { call, stored, expired } = await start();
    const count = async (path: string) => (await (await call(path)).json() as { calls: number }).calls;
    expect(await count('/short')).toBe(1);
    await stored('/short');
    expect(await count('/short')).toBe(1);
    await expired('/short');
    expect(await count('/short')).toBe(2);
    expect(await count('/named')).toBe(3);
    await stored('named');
    expect(await count('/named?other=url')).toBe(3);
    await call('/evict', { method: 'POST' });
    expect(await count('/named')).toBe(4);
  });
}

test('POST, files, web responses and event streams are not cached', async () => {
  const call = await listen(await create(MemoryModule));
  const text = async (path: string, method = 'GET') => (await call(path, { method })).text();
  expect([await text('/json', 'POST'), await text('/json', 'POST')]).toEqual(['{"calls":1}', '{"calls":2}']);
  expect([await text('/file'), await text('/file')]).toEqual(['file 3', 'file 4']);
  expect([await text('/events'), await text('/events')].map(body => body.match(/event \d/)?.[0])).toEqual(['event 5', 'event 6']);
  // Nest 11 does not send a web Response returned by a controller.
  if (nestMajor === 12) expect([await text('/web'), await text('/web')]).toEqual(['web 7', 'web 8']);
});

test('close disconnects the Redis store', async () => {
  const app = await create(RedisModule);
  const call = await listen(app);
  await (await call('/text')).text();
  expect(await server.connections()).toBeGreaterThan(0);
  await app.close();
  await until(async () => await server.connections() === 0);
});
