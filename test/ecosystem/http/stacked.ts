import { expect, test } from 'bun:test';
import { Controller, Get, Module, Session, UseGuards } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import compression from 'compression';
import session from 'express-session';
import { LoggerModule } from 'nestjs-pino';
import { gunzipSync } from 'node:zlib';
import { httpApps, listen } from '../../helpers.js';
import { cookieHeader, until } from './client.js';

const { create } = httpApps();
const text = 'compressible '.repeat(500);
const lines: { responseTime?: number; res?: { statusCode: number; headers: Record<string, unknown> } }[] = [];

@Controller()
class Stacked {
  @UseGuards(ThrottlerGuard)
  @Get()
  get(@Session() state: { visits?: number }) {
    state.visits = (state.visits ?? 0) + 1;
    return { visits: state.visits, text };
  }
}

@Module({
  imports: [
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 10 }]),
    LoggerModule.forRoot({ pinoHttp: [{}, { write: (line: string) => { lines.push(JSON.parse(line)); } }] }),
  ],
  controllers: [Stacked],
})
class StackedModule {}

test('logging, compression, sessions and throttling compose on one response', async () => {
  const app = await create(StackedModule);
  app.use(compression());
  app.use(session({ secret: 'disposable-test-secret', resave: false, saveUninitialized: false }));
  const call = await listen(app);
  lines.length = 0;
  let cookie = '';
  for (const visits of [1, 2, 3]) {
    const response = await call('/', { headers: { 'accept-encoding': 'gzip', cookie }, decompress: false } as BunFetchRequestInit);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('x-ratelimit-remaining')).toBe(String(10 - visits));
    expect(JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString())).toEqual({ visits, text });
    cookie ||= cookieHeader(response);
    expect(cookie).toStartWith('connect.sid=');
  }
  const completions = () => lines.filter(line => line.responseTime !== undefined);
  await until(() => completions().length === 3);
  expect(completions().map(line => line.res!.statusCode)).toEqual([200, 200, 200]);
  expect(completions()[0].res!.headers['content-encoding']).toBe('gzip');
});
