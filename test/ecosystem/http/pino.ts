import { expect, test } from 'bun:test';
import { Controller, Get, HttpException, Module, Post, Body, Sse, StreamableFile } from '@nestjs/common';
import { LoggerModule, PinoLogger } from 'nestjs-pino';
import { Readable } from 'node:stream';
import { interval, map } from 'rxjs';
import { BunAdapter } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';
import { open, until } from './client.js';

const { create } = httpApps();

type Line = {
  msg: string; level: number; responseTime?: number;
  req?: { id: number; method: string; url: string; remoteAddress: string; remotePort: number };
  res?: { statusCode: number | null; headers: Record<string, string> };
  err?: { message: string };
};
let lines: Line[] = [];
const entered = { slow: 0 };

@Controller()
class Logged {
  constructor(private readonly logger: PinoLogger) {}

  @Get('ok')
  async ok() { await Bun.sleep(40); this.logger.info('inside'); return { ok: true }; }

  @Post('echo')
  echo(@Body() body: unknown) { this.logger.info('echo'); return body; }

  @Get('missing')
  missing() { throw new HttpException('gone', 410); }

  @Get('crash')
  crash() { throw new Error('boom'); }

  @Get('file')
  file() {
    async function* chunks() {
      yield Buffer.from('a');
      await Bun.sleep(60);
      yield Buffer.from('b');
    }
    return new StreamableFile(Readable.from(chunks()));
  }

  @Get('slow')
  async slow() { entered.slow++; await Bun.sleep(300); return 'late'; }

  @Sse('events')
  events() { return interval(10).pipe(map(data => ({ data: { data } }))); }
}

@Module({
  imports: [LoggerModule.forRoot({ pinoHttp: [{}, { write: (line: string) => { lines.push(JSON.parse(line)); } }] })],
  controllers: [Logged],
})
class LoggedModule {}

async function start(adapter?: BunAdapter) {
  lines = [];
  const app = await create(LoggedModule, adapter);
  const call = await listen(app);
  lines = [];
  return { app, call };
}

const completions = () => lines.filter(line => line.responseTime !== undefined);
async function completion() {
  await until(() => completions().length);
  await Bun.sleep(30);
  expect(completions()).toHaveLength(1);
  return completions()[0];
}

test('a request logs once on completion with status, time and request fields', async () => {
  const { call } = await start();
  await (await call('/ok?q=1')).text();
  const line = await completion();
  expect(line).toMatchObject({
    msg: 'request completed', level: 30, req: { method: 'GET', url: '/ok?q=1', remoteAddress: '127.0.0.1' },
    res: { statusCode: 200 },
  });
  expect(line.req!.remotePort).toBeGreaterThan(0);
  expect(line.res!.headers['content-type']).toContain('application/json');
  expect(line.responseTime).toBeGreaterThanOrEqual(38);
  expect(line.responseTime).toBeLessThan(300);
  // The request-scoped logger carries the same request id.
  expect(lines.find(({ msg }) => msg === 'inside')?.req?.id).toBe(line.req!.id);
});

test('POST, thrown HTTP errors, crashes and 404 log their final status', async () => {
  for (const [path, status, init] of [
    ['/echo', 201, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }],
    ['/missing', 410], ['/nowhere', 404], ['/crash', 500],
  ] as [string, number, RequestInit?][]) {
    const { call } = await start();
    expect((await call(path, init)).status).toBe(status);
    const line = await completion();
    expect([path, line.res!.statusCode, line.msg]).toEqual([path, status, status === 500 ? 'request errored' : 'request completed']);
  }
});

test('a streamed response logs after its last chunk', async () => {
  const { call } = await start();
  const response = await call('/file');
  expect(completions()).toHaveLength(0);
  expect(await response.text()).toBe('ab');
  const line = await completion();
  expect(line.msg).toBe('request completed');
  expect(line.responseTime).toBeGreaterThanOrEqual(55);
});

test('a client abort before the response logs once as aborted', async () => {
  const { app } = await start();
  entered.slow = 0;
  const connection = await open(await app.getUrl(), '/slow');
  await until(() => entered.slow);
  connection.disconnect();
  const line = await completion();
  expect(line).toMatchObject({ msg: 'request aborted', res: { statusCode: null } });
  expect(line.responseTime).toBeLessThan(250);
  await Bun.sleep(320);
  expect(completions()).toHaveLength(1);
});

test('a client abort during a stream logs once as aborted', async () => {
  const { app } = await start();
  const connection = await open(await app.getUrl(), '/events');
  await until(() => connection.received().includes('data:'));
  expect(completions()).toHaveLength(0);
  connection.disconnect();
  expect(await completion()).toMatchObject({ msg: 'request aborted', res: { statusCode: 200 } });
});
