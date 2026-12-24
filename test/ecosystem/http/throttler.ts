import { expect, test } from 'bun:test';
import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { SkipThrottle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { request } from 'node:http';
import { httpApps, listen } from '../../helpers.js';

const { create } = httpApps();

@Controller()
class Limited {
  @Get()
  limited() { return 'ok'; }

  @SkipThrottle()
  @Get('open')
  open() { return 'open'; }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 2 }])],
  controllers: [Limited],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
class ThrottledModule {}

function statusFrom(localAddress: string, url: string) {
  return new Promise<number>((resolve, reject) => {
    request(url, { localAddress, agent: false }, response => {
      response.resume();
      resolve(response.statusCode!);
    }).on('error', reject).end();
  });
}

test('limits count down in headers and end in 429 with Retry-After', async () => {
  const call = await listen(await create(ThrottledModule));
  for (const remaining of ['1', '0']) {
    const response = await call('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-ratelimit-limit')).toBe('2');
    expect(response.headers.get('x-ratelimit-remaining')).toBe(remaining);
    expect(Number(response.headers.get('x-ratelimit-reset'))).toBeGreaterThan(0);
  }
  const blocked = await call('/');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(await blocked.json()).toMatchObject({ statusCode: 429 });
  expect((await call('/open')).status).toBe(200);
});

test('each client address has its own budget and forwarding headers are ignored', async () => {
  const app = await create(ThrottledModule);
  const call = await listen(app);
  const url = await app.getUrl();
  for (const expected of [200, 200, 429]) {
    expect((await call('/', { headers: { 'x-forwarded-for': crypto.randomUUID() } })).status).toBe(expected);
  }
  // Linux routes all of 127/8 to loopback, so this is a second client.
  expect(await statusFrom('127.0.0.2', url)).toBe(200);
  expect(await statusFrom('127.0.0.1', url)).toBe(429);
});
