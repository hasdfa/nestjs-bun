import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { Controller, Get, Module } from '@nestjs/common';
import type { NestApplicationOptions, Type } from '@nestjs/common';
import {
  ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway, WebSocketServer,
} from '@nestjs/websockets';
import { EMPTY, of } from 'rxjs';
import { BunAdapter } from '../../src/http/index.js';
import { BunWsAdapter, BunWsClient, BunWsServer } from '../../src/ws/index.js';
import type { BunWsOptions } from '../../src/ws/index.js';
import { httpApps } from '../helpers.js';

const { apps, create } = httpApps();

async function appFor(providers: Type[], options?: NestApplicationOptions, limits?: BunWsOptions) {
  @Controller()
  class HttpController {
    @Get('events')
    events() { return 'ordinary HTTP'; }
  }
  @Module({ providers, controllers: [HttpController] })
  class WebSocketModule {}
  const app = await create(WebSocketModule, new BunAdapter(), options);
  app.useWebSocketAdapter(new BunWsAdapter(app, limits));
  return app;
}

async function connect(url: string) {
  const socket = new WebSocket(url);
  const frames: string[] = [];
  socket.addEventListener('message', event => { frames.push(event.data); });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error(`WebSocket connection to ${url} failed`)), { once: true });
  });
  const closed = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve, { once: true }));
  return {
    socket, frames, closed,
    send(event: string, data?: unknown) { socket.send(JSON.stringify({ event, data })); },
  };
}

async function waitForFrames(frames: string[], count: number) {
  for (let attempt = 0; frames.length < count && attempt < 200; attempt++) await Bun.sleep(5);
  expect(frames).toHaveLength(count);
}

@WebSocketGateway({ path: '/events' })
class Gateway {
  @WebSocketServer() server!: BunWsServer;
  connectionCount = 0;
  disconnectionCount = 0;

  handleConnection() { this.connectionCount++; }
  handleDisconnect() { this.disconnectionCount++; }

  @SubscribeMessage('scalar')
  scalar(@MessageBody() data: string) { return data; }

  @SubscribeMessage('wrapped')
  wrapped(@MessageBody() data: string) { return { event: 'reply', data }; }

  @SubscribeMessage('many')
  many() { return of(1, null, 2, undefined, 3); }

  @SubscribeMessage('none')
  none() { return EMPTY; }

  @SubscribeMessage('join')
  join(@ConnectedSocket() client: BunWsClient, @MessageBody() topic: string) {
    client.subscribe(topic);
    return client.subscriptions;
  }
}

@WebSocketGateway({ path: '/events/' })
class SamePath {
  @WebSocketServer() server!: BunWsServer;
  connectionCount = 0;
  disconnectionCount = 0;

  handleConnection() { this.connectionCount++; }
  handleDisconnect() { this.disconnectionCount++; }

  @SubscribeMessage('second')
  second() { return 'same path'; }
}

@WebSocketGateway({ path: '/other' })
class OtherPath {
  @WebSocketServer() server!: BunWsServer;

  @SubscribeMessage('join')
  join(@ConnectedSocket() client: BunWsClient, @MessageBody() topic: string) {
    client.subscribe(topic);
    return client.subscriptions;
  }
}

test('port zero upgrades before HTTP routing and sends exact Nest platform-ws frame shapes', async () => {
  const app = await appFor([Gateway, SamePath]);
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const gateway = app.get(Gateway);
  const same = app.get(SamePath);
  expect(gateway.server).toBe(same.server);
  expect(await (await fetch(url + '/events')).text()).toBe('ordinary HTTP');

  const client = await connect(url.replace(/^http/, 'ws') + '/events');
  try {
    client.send('scalar', 'hello');
    await waitForFrames(client.frames, 1);
    client.send('wrapped', 'hello');
    await waitForFrames(client.frames, 2);
    client.send('many');
    await waitForFrames(client.frames, 5);
    client.socket.send('{');
    client.send('unknown');
    client.send('none');
    client.send('second');
    await waitForFrames(client.frames, 6);
    expect(client.frames).toEqual(['"hello"', '{"event":"reply","data":"hello"}', '1', '2', '3', '"same path"']);
    expect(gateway.connectionCount).toBe(1);
    expect(same.connectionCount).toBe(1);
    expect(gateway.server.clients.size).toBe(1);
  } finally {
    const disconnected = Promise.all([...gateway.server.clients].map(peer => once(peer, 'disconnect')));
    client.socket.close();
    await Promise.all([client.closed, disconnected]);
  }
  expect(gateway.disconnectionCount).toBe(1);
  expect(same.disconnectionCount).toBe(1);
  expect(gateway.server.clients.size).toBe(0);
});

test('unsupported gateway options are rejected at bootstrap', async () => {
  @WebSocketGateway({ path: '/private', verifyClient: () => false })
  class CustomHandshake {}
  const privateApp = await appFor([CustomHandshake]);
  await expect(privateApp.init()).rejects.toThrow('does not support verifyClient');

  @WebSocketGateway({ path: '/events', namespace: '/custom' })
  class Namespace {}
  const namespaceApp = await appFor([Namespace]);
  await expect(namespaceApp.init()).rejects.toThrow('gateway option "namespace"');
});

test('configured payload limit closes oversized messages on the shared listener', async () => {
  const app = await appFor([Gateway], undefined, { maxPayloadLength: 128 });
  await app.listen(0, '127.0.0.1');
  const client = await connect((await app.getUrl()).replace(/^http/, 'ws') + '/events');
  client.send('scalar', 'a'.repeat(256));
  const closed = await client.closed;
  expect(closed.code).toBe(Bun.semver.satisfies(Bun.version, '<1.4.4') ? 1006 : 1009);
  expect(client.frames).toEqual([]);
});

test('return503OnClosing refuses WebSocket upgrades during the shutdown hook', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class ShutdownGate {
    async beforeApplicationShutdown() {
      entered.resolve();
      await release.promise;
    }
  }
  const app = await appFor([Gateway, ShutdownGate], { return503OnClosing: true });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  apps.splice(apps.indexOf(app), 1);
  const closing = app.close();
  try {
    await entered.promise;
    const response = await fetch(url + '/events', {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    expect(response.status).toBe(503);
    expect(app.get(Gateway).connectionCount).toBe(0);
  } finally {
    release.resolve();
    await closing;
  }
});

test('same Bun topic name on two gateways is isolated and disconnect releases subscriptions', async () => {
  const app = await appFor([Gateway, OtherPath]);
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()).replace(/^http/, 'ws');
  const first = await connect(url + '/events');
  const second = await connect(url + '/other');
  const firstServer = app.get(Gateway).server;
  const secondServer = app.get(OtherPath).server;
  try {
    first.send('join', 'room:1');
    second.send('join', 'room:1');
    await Promise.all([waitForFrames(first.frames, 1), waitForFrames(second.frames, 1)]);
    expect(firstServer.subscriberCount('room:1')).toBe(1);
    expect(secondServer.subscriberCount('room:1')).toBe(1);
    expect(firstServer.publish('room:1', 'first')).toBe(5);
    expect(secondServer.publish('room:1', 'second')).toBe(6);
    await Promise.all([waitForFrames(first.frames, 2), waitForFrames(second.frames, 2)]);
    expect(first.frames).toEqual(['["room:1"]', 'first']);
    expect(second.frames).toEqual(['["room:1"]', 'second']);
  } finally {
    const disconnected = [...firstServer.clients, ...secondServer.clients].map(peer => once(peer, 'disconnect'));
    first.socket.close();
    second.socket.close();
    await Promise.all([first.closed, second.closed, ...disconnected]);
  }
  expect(firstServer.subscriberCount('room:1')).toBe(0);
  expect(secondServer.subscriberCount('room:1')).toBe(0);
});

test('two gateways on an owned port share a listener and app.close releases it', async () => {
  const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  @WebSocketGateway(port, { path: '/first' })
  class OwnedFirst {
    @SubscribeMessage('test')
    test() { return 1; }
  }
  @WebSocketGateway(port, { path: '/second' })
  class OwnedSecond {
    @SubscribeMessage('test')
    test() { return 2; }
  }
  const app = await appFor([OwnedFirst, OwnedSecond]);
  await app.init();
  const first = await connect(`ws://127.0.0.1:${port}/first`);
  const second = await connect(`ws://127.0.0.1:${port}/second`);
  first.send('test');
  second.send('test');
  await Promise.all([waitForFrames(first.frames, 1), waitForFrames(second.frames, 1)]);
  expect(first.frames).toEqual(['1']);
  expect(second.frames).toEqual(['2']);
  apps.splice(apps.indexOf(app), 1);
  await app.close();
  await Promise.all([first.closed, second.closed]);
  const rebound = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response() });
  await rebound.stop(true);
});
