import 'reflect-metadata';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Controller, Get, Module, Param, Query, Version, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { BunRequestWrapper, BunResponseWrapper } from '../src/http/index.js';

@Controller()
class Parity {
  @Get('text') text() { return 'hello'; }
  @Get('json') json() { return { hello: true }; }
  @Get('params/:id') param(@Param('id') id: string, @Query('q') q: string) { return { id, q }; }
  @Get('users/:id') user(@Param('id') id: string) { return { id }; }
  @Get('gateway') http() { return 'HTTP on a gateway path'; }
  @Version('1') @Get('version/:name') one(@Param('name') name: string) { return { name }; }
  @Version('2') @Get('version/*path') two(@Param('path') path: string[]) { return { path }; }
}

@WebSocketGateway({ path: '/gateway' })
class Gateway {
  @SubscribeMessage('echo') echo() { return 'websocket'; }
}

@Module({ controllers: [Parity], providers: [Gateway] })
class AppModule {}

const locations = [resolve('dist'), resolve(process.env.PLATFORM_BUN_NATIVE_DIST ?? 'bench/.artifacts/native')];
type ResponseRecord = { path: string; method: string; status: number; headers: Record<string, string>; body: string };
const results: ResponseRecord[][] = [];
for (const [index, path] of locations.entries()) {
  const { BunAdapter }: typeof import('../src/http/index.js') = await import(pathToFileURL(path + '/http/index.js').href);
  const { BunWsAdapter }: typeof import('../src/ws/index.js') = await import(pathToFileURL(path + '/ws/index.js').href);
  const adapter = new BunAdapter({ maxParamLength: 10 });
  const promoted: string[] = [];
  const router = adapter.getInstance<{ dispatch(...args: unknown[]): unknown }>();
  const dispatch = router.dispatch;
  router.dispatch = function (...args) {
    if (args[2]) promoted.push((args[0] as BunRequestWrapper).originalUrl);
    return dispatch.apply(this, args);
  };
  const app = await NestFactory.create(AppModule, adapter, {
    logger: false, abortOnError: false, bodyParser: false, forceCloseConnections: true,
  });
  app.useWebSocketAdapter(new BunWsAdapter(app));
  app.enableVersioning({ type: VersioningType.HEADER, header: 'x-version' });
  app.use('/users/me', (_req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.setHeader('x-middleware', 'visited');
    next();
  });
  adapter.get('/late', (_req, res: BunResponseWrapper, next?: Function) => {
    res.setHeader('x-first', 'yes');
    next?.();
  });
  adapter.get('/mismatch/me', (_req, res: BunResponseWrapper) => res.send('GET'));
  adapter.post('/mismatch/:id', (req: BunRequestWrapper, res: BunResponseWrapper) => res.send(req.params.id));
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const rows: ResponseRecord[] = [];
    async function record(path: string, init?: RequestInit) {
      const response = await fetch(url + path, init);
      rows.push({
        path, method: init?.method ?? 'GET', status: response.status,
        headers: Object.fromEntries([...response.headers].filter(([name]) => name !== 'date')),
        body: await response.text(),
      });
    }

    for (const path of ['/text', '/text/', '/json', '/json/', '/params/7?q=bench', '/params/a%2Fb/',
      '/params/01234567890', '/params/%FF', '/users/me', '/users/you', '/gateway', '/mismatch/me', '/late']) {
      await record(path);
    }
    await record('/text', { method: 'HEAD' });
    await record('/text', { method: 'POST' });
    await record('/mismatch/me', { method: 'POST' });
    await record('/version/item', { headers: { 'x-version': '2' } });
    const socket = new WebSocket(url.replace(/^http/, 'ws') + '/gateway');
    try {
      const message = await new Promise<string>((resolve, reject) => {
        socket.addEventListener('open', () => socket.send('{"event":"echo"}'), { once: true });
        socket.addEventListener('error', () => reject(new Error('WebSocket upgrade failed')), { once: true });
        socket.addEventListener('message', event => resolve(event.data), { once: true });
      });
      assert.equal(message, '"websocket"');
    } finally {
      socket.close();
    }
    adapter.get('/late', (_req, res: BunResponseWrapper) => res.send('late fallback'));
    await record('/late');

    if (index === 0) assert.equal(promoted.length, 0);
    else {
      for (const promotedPath of ['/text', '/text/', '/json', '/json/', '/params/7?q=bench', '/params/a%2Fb/']) {
        assert.ok(promoted.includes(promotedPath), `${promotedPath} skipped native handlers`);
      }
      assert.ok(!promoted.some(path => path.startsWith('/users/') || path === '/gateway' || path.startsWith('/mismatch')),
        `Overlapping path entered a native handler: ${promoted.join(', ')}`);
      assert.equal(promoted.filter(path => path === '/late').length, 1);
    }
    results.push(rows);
  } finally {
    await app.close();
  }
}
assert.deepEqual(results[0], results[1]);
console.log(`${results[0].length} HTTP responses match over real listeners, both gateway upgrades succeeded, and text, JSON and params entered native handlers`);
