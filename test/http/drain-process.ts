import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from '../../src/http/index.js';

const gate = Promise.withResolvers<void>();
const shared = { calls: 0, closed: false };

@Module({
  providers: [
    { provide: 'shared', useValue: shared },
    { provide: 'gate', useValue: { beforeApplicationShutdown: () => gate.promise } },
  ],
})
class App {}

async function start(name: string) {
  const adapter = new BunAdapter({ drainTimeoutMs: 2000 });
  const app = await NestFactory.create(App, adapter, { logger: false, abortOnError: false });
  adapter.get('/', (_, res) => res.end(name + ++app.get<typeof shared>('shared').calls));
  adapter.get('/slow', async (_, res) => {
    console.log('entered');
    await gate.promise;
    res.end(shared.closed ? 'closed' : 'ok');
  });
  adapter.get('/sse', (_, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.raw.write('data: ready\n\n');
  });
  adapter.getHttpServer().registerUpgrade('/ws', () => ({ open() {}, close() {}, message() {} }));
  await app.listen(0, '127.0.0.1');
  return { app, adapter, url: await app.getUrl() };
}

const ports = await Promise.all(['site', 'admin', 'ops'].map(start));
let closing: Promise<void> | undefined;
async function shutdown() {
  for (const { adapter } of ports) adapter.beginDrain();
  const stopped = Promise.all(ports.map(({ app }) => app.close()));
  console.log('draining');
  await Bun.stdin.stream().getReader().read();
  gate.resolve();
  await stopped;
  shared.closed = true;
  console.log('closed');
}
process.on('SIGTERM', () => { closing ??= shutdown(); });
console.log(ports.map(p => p.url).join(' '));
