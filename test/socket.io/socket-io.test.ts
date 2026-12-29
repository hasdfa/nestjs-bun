import { afterEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Body, Controller, Get, Logger, Module, Post } from '@nestjs/common';
import type { INestApplication, NestApplicationOptions, Type } from '@nestjs/common';
import { NestApplication } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import * as websockets from '@nestjs/websockets';
import type { Namespace, Server, Socket } from 'socket.io';
import { io } from 'socket.io-client';
import type { ManagerOptions, Socket as ClientSocket, SocketOptions } from 'socket.io-client';
import { BunAdapter } from '../../src/http/index.js';
import { registerFetch } from '../../src/http/server-shim.js';
import { BunIoAdapter } from '../../src/socket.io/index.js';
import type { BunUpgrade } from '../../src/http/upgrade.js';
import { httpApps } from '../helpers.js';

const { apps, create } = httpApps();
const { Ack } = websockets as { Ack?: typeof websockets.Ack };
const ackParameter = Ack ?? (() => () => {});
const clients = new Set<ClientSocket>();
afterEach(() => {
  for (const client of clients) client.close();
  clients.clear();
});

@Controller()
class HttpController {
  @Get('health')
  health() { return 'ordinary HTTP'; }

  @Post('body')
  body(@Body() body: { value: string }) { return body.value.length; }
}

@WebSocketGateway({ transports: ['websocket'] })
class Gateway {
  @WebSocketServer() server!: Server;

  @SubscribeMessage('echo')
  echo(@MessageBody() data: unknown) { return data; }

  @SubscribeMessage('manual')
  manual(@MessageBody() data: unknown, @ackParameter() ack?: (data: unknown) => void) {
    ack?.({ manual: data });
  }

  @SubscribeMessage('push')
  push(@ConnectedSocket() socket: Socket) { socket.emit('notice', 'pushed'); }

  @SubscribeMessage('handshake')
  handshake(@ConnectedSocket() socket: Socket) {
    const { secure, address } = socket.handshake;
    return { secure, address };
  }
}

async function appFor(
  providers: Type[],
  options?: NestApplicationOptions,
  Adapter: typeof IoAdapter = BunIoAdapter,
) {
  @Module({ providers, controllers: [HttpController] })
  class SocketModule {}
  const adapter = new BunAdapter();
  const app = await create(SocketModule, adapter, options);
  app.useWebSocketAdapter(new Adapter(app));
  return { app, adapter };
}

async function start(providers: Type[] = [Gateway], options?: NestApplicationOptions) {
  const fixture = await appFor(providers, options);
  await fixture.app.listen(0, '127.0.0.1');
  return { ...fixture, url: await fixture.app.getUrl() };
}

function openClient(url: string, options?: Partial<ManagerOptions & SocketOptions>) {
  const client = io(url, { transports: ['websocket'], timeout: 1_000, reconnection: false, forceNew: true, ...options });
  clients.add(client);
  return client;
}

function handshake(url: string, path = '/socket.io/') {
  return fetch(url + path + '?EIO=4&transport=websocket', {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
    signal: AbortSignal.timeout(1_000),
  });
}

function forgetApp(app: INestApplication) {
  apps.splice(apps.indexOf(app), 1);
}

const pingInterval = 17_001;
const pingTimeout = 17_002;

function countEngineTimers() {
  type Callback = (...args: unknown[]) => void;
  const real = { setTimeout, clearTimeout, setInterval, clearInterval };
  const live = new Set<unknown>();
  const engineTimer = (delay?: number) => delay === pingInterval || delay === pingTimeout;
  globalThis.setTimeout = ((fn: Callback, delay?: number, ...args: unknown[]) => {
    if (!engineTimer(delay)) return real.setTimeout(fn, delay, ...args);
    const timer = real.setTimeout((...values: unknown[]) => {
      live.delete(timer);
      fn(...values);
    }, delay, ...args);
    const refresh = timer.refresh.bind(timer);
    timer.refresh = () => { live.add(timer); return refresh(); };
    live.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.setInterval = ((fn: Callback, delay?: number, ...args: unknown[]) => {
    const timer = real.setInterval(fn, delay, ...args);
    if (engineTimer(delay)) live.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(timer);
    real.clearTimeout(timer);
  }) as typeof clearTimeout;
  globalThis.clearInterval = ((timer?: Parameters<typeof clearInterval>[0]) => {
    live.delete(timer);
    real.clearInterval(timer);
  }) as typeof clearInterval;
  return { live, restore: () => { Object.assign(globalThis, real); } };
}

@WebSocketGateway({ pingInterval, pingTimeout })
class HeartbeatGateway extends Gateway {}

function engineOf(app: INestApplication) {
  return app.get(HeartbeatGateway).server.engine as unknown as {
    clients: Map<string, {
      on(event: 'heartbeat', listener: () => void): void;
      once(event: 'close', listener: () => void): void;
    }>;
  };
}

test('a shared-port client gets auto-acks, pushes, binary round trips and manual acks', async () => {
  const { url } = await start();
  const client = openClient(url);
  expect(await client.timeout(1_000).emitWithAck('echo', { value: 1 })).toEqual({ value: 1 });
  const payload = Buffer.from([0, 1, 254, 255]);
  expect(Buffer.from(await client.timeout(1_000).emitWithAck('echo', payload))).toEqual(payload);
  const notice = new Promise<unknown>(resolve => client.once('notice', resolve));
  client.emit('push');
  expect(await notice).toBe('pushed');
  if (Ack) expect(await client.timeout(1_000).emitWithAck('manual', 'ack')).toEqual({ manual: 'ack' });
});

test('HTTP controllers still serve on the same listener', async () => {
  const { url } = await start();
  expect(await (await fetch(url + '/health')).text()).toBe('ordinary HTTP');
  expect(await openClient(url).timeout(1_000).emitWithAck('echo', 'also connected')).toBe('also connected');
});

@WebSocketGateway({ path: '/rt' })
class CustomGateway extends Gateway {}

@WebSocketGateway({ path: '/rt', namespace: 'admin' })
class AdminGateway {
  @WebSocketServer() namespace!: Namespace;

  @SubscribeMessage('admin')
  admin() { return 'admin'; }
}

test('a custom path and a static namespace share one engine', async () => {
  const { app, url } = await start([CustomGateway, AdminGateway]);
  const { server } = app.get(CustomGateway);
  expect(app.get(AdminGateway).namespace.server.engine).toBe(server.engine);
  const client = openClient(url, { path: '/rt' });
  const admin = openClient(url + '/admin', { path: '/rt' });
  expect(await client.timeout(1_000).emitWithAck('echo', 'root')).toBe('root');
  expect(await admin.timeout(1_000).emitWithAck('admin')).toBe('admin');
  expect((await fetch(url + '/socket.io/')).status).toBe(404);
});

test('polling receives an Engine.IO error and polling-first clients cannot connect', async () => {
  const { url } = await start();
  const response = await fetch(url + '/socket.io/?EIO=4&transport=polling');
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ code: 0, message: 'Transport unknown' });
  const client = openClient(url, { transports: undefined });
  const error = await new Promise<Error>(resolve => client.once('connect_error', resolve));
  expect(error.message).toMatch(/poll/);
});

test.each([
  ['cors', {}],
  ['connectionStateRecovery', {}],
  ['namespace', /^\/room-/],
  ['namespace', () => true],
  ['allowRequest', () => {}],
  ['verifyClient', () => false],
  ['transports', ['polling']],
  ['transports', ['polling', 'websocket']],
  ['transports', ['webtransport']],
  ['transports', ['websocket', 'websocket']],
  ['upgradeTimeout', 1_000],
  ['cleanupEmptyChildNamespaces', true],
  ['serveClient', false],
  ['cookie', {}],
  ['perMessageDeflate', false],
  ['httpCompression', false],
  ['allowEIO3', false],
  ['allowUpgrades', false],
  ['initialPacket', '0'],
  ['wsEngine', class {}],
  ['destroyUpgrade', false],
  ['destroyUpgradeTimeout', 1_000],
  ['addTrailingSlash', true],
  ['httpRequestBodyTimeout', 1_000],
  ['maxBufferedChunks', 100],
  ['unknownOption', true],
  ['maxHttpBufferSize', NaN],
  ['maxHttpBufferSize', 0],
  ['maxHttpBufferSize', 1_048_577],
  ['pingInterval', Infinity],
  ['pingInterval', 2_147_483_648],
  ['pingInterval', 2_147_483_647 - 20_000 + 1],
  ['pingTimeout', 2_147_483_648],
  ['connectTimeout', 2_147_483_648],
  ['pingTimeout', -1],
  ['connectTimeout', 1.5],
])('refuses %s at startup (%j)', async (key, value) => {
  @WebSocketGateway({ [key]: value })
  class RefusedGateway {}
  const { app } = await appFor([RefusedGateway]);
  await expect(app.init()).rejects.toThrow(new RegExp(`${key}.*IoAdapter.*own port`));
});

test('accepts the largest signed 32-bit timer duration', async () => {
  const max = 2_147_483_647;
  @WebSocketGateway({ pingInterval: max - 20_000, pingTimeout: 20_000, connectTimeout: max })
  class LongTimerGateway extends Gateway {}
  const { url } = await start([LongTimerGateway]);
  expect(await openClient(url).timeout(1_000).emitWithAck('echo', 'ok')).toBe('ok');
});

test('a namespaced gateway joining a shared server cannot supply a refused option', async () => {
  @WebSocketGateway({ namespace: '/admin', cors: {} })
  class RefusedJoin {}
  const { app } = await appFor([Gateway, RefusedJoin]);
  await expect(app.init()).rejects.toThrow(/cors.*IoAdapter.*own port/);
});

test('the stock IoAdapter cannot attach to the shared Bun HTTP port', async () => {
  const { app } = await appFor([Gateway], undefined, IoAdapter);
  await expect(app.init()).rejects.toThrow(/request.*BunIoAdapter.*own port/);
});

test('close unregisters the hook before waiting, drops all clients and timers, and releases the port', async () => {
  const timers = countEngineTimers();
  const { app, url } = await start([HeartbeatGateway]);
  const client = openClient(url);
  const disconnected = new Promise<string>(resolve => client.once('disconnect', resolve));
  const release = Promise.withResolvers<void>();
  try {
    expect(await client.timeout(1_000).emitWithAck('echo', 'connected')).toBe('connected');
    const gateway = app.get(HeartbeatGateway);
    const engine = engineOf(app);
    expect(engine.clients.size).toBe(1);
    expect(timers.live.size).toBeGreaterThan(0);
    const closingAdapter = Promise.withResolvers<void>();
    gateway.server.sockets.adapter.close = async () => {
      closingAdapter.resolve();
      await release.promise;
    };
    gateway.server.emit('notice', 'queued');
    client.emit('echo', 'queued');
    forgetApp(app);
    const closing = app.close();
    try {
      await closingAdapter.promise;
      expect((await handshake(url)).status).toBe(404);
    } finally {
      release.resolve();
      await closing;
    }
    expect(await disconnected).toBeTruthy();
    expect(engine.clients.size).toBe(0);
    expect(timers.live.size).toBe(0);
    const rebound = Bun.serve({ port: Number(new URL(url).port), hostname: '127.0.0.1', fetch: () => new Response() });
    await rebound.stop(true);
  } finally {
    release.resolve();
    timers.restore();
  }
});

test('a dedicated Socket.IO gateway uses stock Engine.IO including polling', async () => {
  const reserve = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = reserve.port!;
  await reserve.stop(true);
  @WebSocketGateway(port, { cors: {}, transports: ['polling'] })
  class DedicatedGateway extends Gateway {}
  const { app } = await start([DedicatedGateway]);
  const client = openClient(`http://127.0.0.1:${port}`, { transports: ['polling'] });
  expect(await client.timeout(1_000).emitWithAck('echo', 'dedicated')).toBe('dedicated');
  expect(client.io.engine.transport.name).toBe('polling');
  forgetApp(app);
  await app.close();
});

test.skipIf(!('prepareClose' in NestApplication.prototype))('return503OnClosing also rejects a Socket.IO handshake during shutdown', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class ShutdownGate {
    async beforeApplicationShutdown() {
      entered.resolve();
      await release.promise;
    }
  }
  const { app, url } = await start([Gateway, ShutdownGate], { return503OnClosing: true });
  forgetApp(app);
  const closing = app.close();
  try {
    await entered.promise;
    expect((await handshake(url)).status).toBe(503);
  } finally {
    release.resolve();
    await closing;
  }
});

test('the Socket.IO handshake retains the TLS flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nestjs-bun-socketio-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const certificate = readFileSync(cert);
    const { url } = await start([Gateway], { httpsOptions: { key: readFileSync(key), cert: certificate } });
    expect(url).toStartWith('https://');
    const client = Bun.spawn(['node', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { io, NodeWebSocket } from 'socket.io-client';
      const [url, cert] = process.argv.slice(1);
      const socket = io(url, { transports: [NodeWebSocket], ca: readFileSync(cert), reconnection: false });
      try {
        console.log(JSON.stringify(await socket.timeout(1500).emitWithAck('handshake')));
      } finally {
        socket.close();
      }
    `, url, cert], { stdout: 'pipe', stderr: 'inherit' });
    const result = await new Response(client.stdout).text();
    expect(await client.exited).toBe(0);
    expect(JSON.parse(result)).toMatchObject({ secure: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Socket.IO handshake sees the actual peer address', async () => {
  const { url } = await start();
  const client = openClient(url, { extraHeaders: { 'X-Forwarded-For': '192.0.2.1' } });
  expect(await client.timeout(1_000).emitWithAck('handshake')).toEqual({ secure: false, address: '127.0.0.1' });
});

test('the per-gateway frame limit is independent of the HTTP body limit', async () => {
  @WebSocketGateway({ maxHttpBufferSize: 1_000 })
  class LimitedGateway extends Gateway {}
  const { app, adapter } = await appFor([LimitedGateway]);
  adapter.useBodyParser('json', false, { limit: 10_000_000 });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const body = 'a'.repeat(5_000);
  const http = await fetch(url + '/body', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: body }),
  });
  expect(http.status).toBe(201);
  expect(await http.json()).toBe(5_000);

  const client = openClient(url);
  const small = 'é'.repeat(450);
  expect(await client.timeout(1_000).emitWithAck('echo', small)).toBe(small);
  const transport = client.io.engine.transport as unknown as { ws: WebSocket };
  const closed = new Promise<CloseEvent>(resolve => transport.ws.addEventListener('close', resolve, { once: true }));
  client.emit('echo', body);
  expect((await closed).code).toBe(1009);
});

test('a deeply nested message closes the connection', async () => {
  const { url } = await start();
  const client = openClient(url);
  await new Promise<void>(resolve => client.once('connect', resolve));
  let nested: unknown = [];
  for (let level = 0; level < 6_000; level++) nested = [nested];
  const closed = new Promise<string>(resolve => client.once('disconnect', resolve));
  client.emit('unknown', nested);
  expect(await closed).toBe('transport close');
});

test('the shim upgrade method remains boolean and upgrade-only', async () => {
  const { adapter } = await start();
  const shim = adapter.getHttpServer();
  const server = shim.bun!;
  const request = new Request(`http://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=websocket`, {
    headers: { upgrade: 'websocket' },
  });
  expect(shim.upgrade(request, server)).toBe(false);
  const nativePath = new URL('/native', request.url);
  let factoryCalls = 0;
  const callbacks: BunUpgrade = { open() {}, message() {}, close() {} };
  const unregister = shim.registerUpgrade('/native', () => { factoryCalls++; return callbacks; });
  try {
    expect(shim.upgrade(new Request(nativePath), server)).toBe(false);
    expect(factoryCalls).toBe(0);
    expect(shim.upgrade(new Request(nativePath, { headers: request.headers }), server)).toBe(false);
    expect(factoryCalls).toBe(1);
    expect(() => shim.registerUpgrade('/socket.io', () => callbacks)).toThrow('already registered');
    expect(() => shim[registerFetch]('/native', () => new Response())).toThrow('already registered');
  } finally {
    unregister();
  }
});

test.each([
  [undefined, '/socket.io'],
  ['/socket.io', undefined],
  ['rt', '/rt'],
  ['/rt', 'rt'],
])('refuses path aliases %s and %s in declaration order', async (first, second) => {
  @WebSocketGateway({ path: first })
  class FirstPath {}
  @WebSocketGateway({ path: second })
  class SecondPath {}
  const { app } = await appFor([FirstPath, SecondPath]);
  await expect(app.init()).rejects.toThrow(/path.*spells.*IoAdapter.*own port/i);
});

test.each(['verifyClient', 'allowRequest'])('%s of a later gateway on the same path is reported', async option => {
  const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  try {
    @WebSocketGateway()
    class First {}
    @WebSocketGateway({ [option]: () => false })
    class Second {}
    const { app } = await appFor([First, Second]);
    // Nest before 11.2.10 starts and ignores the option, later versions refuse it.
    await app.init().catch(() => {});
    expect(warn.mock.calls.map(([message]) => message)).toContain(
      `Second sets ${option}, which BunIoAdapter never runs. Check clients in Socket.IO middleware instead.`,
    );
  } finally {
    warn.mockRestore();
  }
});

test('static namespaces and origins can be authorized in Socket.IO middleware', async () => {
  @WebSocketGateway()
  class OriginGateway extends Gateway {
    afterInit(server: Server) {
      server.use((socket, next) => {
        next(socket.handshake.headers.origin === 'https://evil.test' ? new Error('Origin refused') : undefined);
      });
    }
  }
  @WebSocketGateway({ namespace: '/admin' })
  class PrivateGateway {
    afterInit(namespace: Namespace) {
      namespace.use((socket, next) => {
        next(socket.handshake.auth.allowed === true ? undefined : new Error('Unauthorized'));
      });
    }
    @SubscribeMessage('admin')
    admin() { return 'private'; }
  }
  const { url } = await start([OriginGateway, PrivateGateway]);
  expect(await openClient(url).timeout(1_000).emitWithAck('echo', 'public')).toBe('public');
  const denied = openClient(url + '/admin');
  expect((await new Promise<Error>(resolve => denied.once('connect_error', resolve))).message).toBe('Unauthorized');
  const badOrigin = openClient(url, { extraHeaders: { Origin: 'https://evil.test' } });
  expect((await new Promise<Error>(resolve => badOrigin.once('connect_error', resolve))).message).toBe('Origin refused');
  const allowed = openClient(url + '/admin', { auth: { allowed: true } });
  expect(await allowed.timeout(1_000).emitWithAck('admin')).toBe('private');
});

test('heartbeat scheduling stays bounded and disconnect clears all engine timers', async () => {
  const timers = countEngineTimers();
  const { app, url } = await start([HeartbeatGateway]);
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket');
  const closed = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve, { once: true }));
  try {
    const packet = await new Promise<MessageEvent>((resolve, reject) => {
      socket.addEventListener('message', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Engine.IO connection failed')), { once: true });
    });
    expect(packet.data).toStartWith('0');
    const engine = engineOf(app);
    expect(engine.clients.size).toBe(1);
    expect(timers.live.size).toBeGreaterThan(0);
    const [peer] = engine.clients.values();
    const pongs = Promise.withResolvers<void>();
    const peerClosed = Promise.withResolvers<void>();
    let received = 0;
    peer!.on('heartbeat', () => {
      if (++received === 500) pongs.resolve();
    });
    peer!.once('close', peerClosed.resolve);
    for (let i = 0; i < 500; i++) socket.send('3');
    await pongs.promise;
    expect(timers.live.size).toBeGreaterThan(0);
    expect(timers.live.size).toBeLessThanOrEqual(2);
    socket.close();
    await Promise.all([closed, peerClosed.promise]);
    expect(engine.clients.size).toBe(0);
    expect(timers.live.size).toBe(0);
  } finally {
    socket.close();
    timers.restore();
  }
});

test.each(['version', 'heartbeat'] as const)('rejects a doctored bun-engine %s', (change) => {
  const tmp = resolve(import.meta.dir, '../../.tmp');
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, 'engine-'));
  try {
    cpSync(resolve(import.meta.dir, '../../src'), join(dir, 'src'), { recursive: true });
    const engine = join(dir, 'node_modules/@socket.io/bun-engine');
    const manifest = createRequire(import.meta.url).resolve('@socket.io/bun-engine/package.json');
    cpSync(dirname(manifest), engine, { recursive: true });

    if (change === 'version') {
      const path = join(engine, 'package.json');
      const pkg = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...pkg, version: '0.2.0' }));
    } else {
      const path = join(engine, 'dist/server.js');
      const source = readFileSync(path, 'utf8');
      const doctored = source.replace('this.emitReserved("connection", socket, req, server);',
        'socket.schedulePing = undefined;\n            $&');
      expect(doctored).not.toBe(source);
      writeFileSync(path, doctored);
    }

    const output = execFileSync(process.execPath, ['-e', `
      import assert from 'node:assert/strict';
      import { Logger, Module } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
      import { BunAdapter } from './src/http/index.ts';
      import { BunIoAdapter } from './src/socket.io/index.ts';

      class Gateway {}
      WebSocketGateway()(Gateway);
      WebSocketServer()(Gateway.prototype, 'server');
      class AppModule {}
      Module({ providers: [Gateway] })(AppModule);
      const app = await NestFactory.create(AppModule, new BunAdapter(), {
        logger: false, abortOnError: false, forceCloseConnections: true,
      });
      const errors = [];
      Logger.prototype.error = error => errors.push(error);
      app.useWebSocketAdapter(new BunIoAdapter(app));
      try {
        if (process.argv[1] === 'version') {
          await assert.rejects(app.init(), /requires @socket.io\\/bun-engine 0.1.2.*0.2.0/);
        } else {
          await app.listen(0, '127.0.0.1');
          const url = (await app.getUrl()).replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
          const closed = Promise.withResolvers();
          const socket = new WebSocket(url);
          socket.addEventListener('close', closed.resolve, { once: true });
          const timer = setTimeout(() => closed.reject(new Error('WebSocket did not close')), 1_000);
          try {
            await closed.promise;
            assert.equal(app.get(Gateway).server.engine.clients.size, 0);
            assert.match(errors[0]?.message ?? '', /requires @socket.io\\/bun-engine 0.1.2 heartbeat fields/);
          } finally {
            clearTimeout(timer);
            socket.close();
          }
        }
        console.log('verified');
      } finally {
        await app.close();
      }
    `, change], { cwd: dir, encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(output.trim()).toBe('verified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('direct close drains Socket.IO clients and a replacement listener gets its own bridge', async () => {
  const { adapter, url } = await start([Gateway], { forceCloseConnections: false });
  const shim = adapter.getHttpServer();
  const first = openClient(url);
  expect(await first.timeout(1_000).emitWithAck('echo', 'first')).toBe('first');
  const disconnected = new Promise<void>(resolve => first.once('disconnect', () => resolve()));
  await shim.close();
  await disconnected;
  shim.listen(Number(new URL(url).port), '127.0.0.1');
  expect(await openClient(url).timeout(1_000).emitWithAck('echo', 'again')).toBe('again');
});

test('the request looks like the one of the stock adapter, and header hooks run', async () => {
  @WebSocketGateway({ transports: ['websocket'] })
  class Hooks {
    afterInit(server: Server) {
      server.engine.on('initial_headers', (headers: Record<string, unknown>) => { headers['set-cookie'] = ['a=1', 'b=2']; });
      server.engine.on('headers', (headers: Record<string, unknown>) => { headers['x-hook'] = 'yes'; });
    }
    @SubscribeMessage('request')
    request(@ConnectedSocket() { request, handshake }: Socket) {
      return { url: request.url, handshake: handshake.url, peer: request.socket.remoteAddress };
    }
  }
  const { app } = await appFor([Hooks]);
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const client = io(url, { transports: ['websocket'], reconnection: false });
  clients.add(client);
  const result = await client.timeout(2_000).emitWithAck('request');
  expect(result).toEqual({ url: expect.stringMatching(/^\/socket\.io\/\?/), handshake: expect.stringMatching(/^\/socket\.io\/\?/), peer: '127.0.0.1' });
  const head = await new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const socket = connect(Number(port), hostname, () => socket.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: x\r\n'
      + 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
    socket.once('data', data => { resolve(data.toString().toLowerCase()); socket.destroy(); }).once('error', reject);
  });
  expect(head).toContain('x-hook: yes');
  expect(head.match(/set-cookie: \w=\d/g)).toEqual(['set-cookie: a=1', 'set-cookie: b=2']);
});
