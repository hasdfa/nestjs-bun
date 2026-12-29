import { expect, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { Controller, Get, Logger, Module, UseInterceptors } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestApplicationOptions, Type } from '@nestjs/common';
import {
  ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway, WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import * as websockets from '@nestjs/websockets';
import { EMPTY, Subject, isObservable, of } from 'rxjs';
import { BunAdapter } from '../../src/http/index.js';
import type { BunUpgrade } from '../../src/http/upgrade.js';
import { BunWsAdapter, BunWsClient, BunWsServer } from '../../src/ws/index.js';
import type { BunWsOptions } from '../../src/ws/index.js';
import { httpApps } from '../helpers.js';
import { nestMajor } from '../nest.js';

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
    send(event: string, data?: unknown, id?: unknown) { socket.send(JSON.stringify({ event, data, id })); },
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

const Ack = websockets.Ack;
const ackParameter = Ack ?? (() => () => {});

@WebSocketGateway({ path: '/events' })
class AckGateway {
  readonly pending = Promise.withResolvers<((data?: unknown) => void) | undefined>();

  @SubscribeMessage('echo')
  echo(@MessageBody() data: unknown) { return data; }

  @SubscribeMessage('slowEcho')
  async slowEcho() {
    await Bun.sleep(30);
    return 'original';
  }

  @SubscribeMessage('manual')
  manual(@MessageBody() data: unknown, @ackParameter() ack?: (data?: unknown) => void) {
    if (ack) {
      void Bun.sleep(15).then(() => {
        ack(data);
        ack('duplicate');
      });
    }
    return { hasAck: ack !== undefined };
  }

  @SubscribeMessage('hold')
  hold(@ackParameter() ack?: (data?: unknown) => void) {
    this.pending.resolve(ack);
  }

  @SubscribeMessage('failure')
  failure() { throw new WsException('failed'); }

  @SubscribeMessage('unserializable')
  unserializable() { return of(1n, 'serializable', 'duplicate'); }

  @SubscribeMessage('pattern')
  @UseInterceptors({
    intercept(context: ExecutionContext, _next: CallHandler) {
      return of(context.switchToWs().getPattern());
    },
  })
  pattern() {}
}

@WebSocketGateway({ path: '/events' })
class DelayedAckGateway {
  @SubscribeMessage('echo')
  async echo() {
    await Bun.sleep(15);
    return 'duplicate';
  }
}

async function ackClient(providers: Type[] = [AckGateway]) {
  const app = await appFor(providers);
  await app.listen(0, '127.0.0.1');
  return { app, client: await connect((await app.getUrl()).replace(/^http/, 'ws') + '/events') };
}

test('numeric and string message ids each receive one ack across gateways', async () => {
  const { client } = await ackClient([AckGateway, DelayedAckGateway]);
  client.send('echo', 'one', 7);
  client.send('echo', 'two', 'next');
  await waitForFrames(client.frames, 2);
  await Bun.sleep(30);
  expect(client.frames).toEqual(['{"id":7,"data":"one"}', '{"id":"next","data":"two"}']);
});

test.skipIf(!Ack)('@Ack receives the optional callback and sends only the first manual ack', async () => {
  const { client } = await ackClient();
  client.send('manual', 'later', 'request');
  client.send('manual', 'legacy');
  client.socket.send('{"event":"manual","data":1,"ack":"x"}');
  client.send('manual', undefined, 'empty');
  await waitForFrames(client.frames, 4);
  expect(client.frames.slice(0, 2)).toEqual(['{"hasAck":false}', '{"hasAck":false}']);
  expect(client.frames.slice(2)).toEqual(['{"id":"request","data":"later"}', '{"id":"empty"}']);
});

test('events, observable emissions and exceptions preserve their ack semantics', async () => {
  const { client } = await ackClient([AckGateway, Gateway]);
  client.send('wrapped', 'event', 1);
  client.send('many', null, 2);
  client.send('failure', null, 3);
  client.send('pattern', null, 4);
  await waitForFrames(client.frames, 4);
  expect(client.frames.map(frame => JSON.parse(frame))).toEqual([
    { event: 'reply', data: 'event' },
    { id: 2, data: 1 },
    expect.objectContaining({
      event: 'exception',
      data: expect.objectContaining({ status: 'error', message: 'failed' }),
    }),
    { id: 4, data: 'pattern' },
  ]);
});

test('an unserializable ack is logged and a later serializable emission can ack', async () => {
  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  try {
    const { client } = await ackClient();
    client.send('unserializable', null, 1);
    await waitForFrames(client.frames, 1);
    expect(client.frames).toEqual(['{"id":1,"data":"serializable"}']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.any(TypeError));
  } finally {
    errors.mockRestore();
  }
});

test('invalid ids are ignored and ack-mode replies wrap returned ids', async () => {
  const { client } = await ackClient();
  client.send('echo', 'object', { invalid: true });
  client.send('echo', 'null', null);
  client.send('echo', 'NaN', NaN);
  client.socket.send('{"event":"echo","data":"infinite","id":1e999}');
  await waitForFrames(client.frames, 4);
  expect(client.frames.splice(0)).toEqual(['"object"', '"null"', '"NaN"', '"infinite"']);

  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const resolves = new Map([[7, first.resolve], [8, second.resolve]]);
  client.socket.addEventListener('message', ({ data }) => {
    const frame = JSON.parse(data) as { id: number; data: unknown };
    resolves.get(frame.id)?.(frame.data);
    resolves.delete(frame.id);
  });
  client.send('slowEcho', null, 7);
  client.send('echo', { id: 7, data: 'saved' }, 8);
  expect(await second.promise).toEqual({ id: 7, data: 'saved' });
  expect(resolves.has(7)).toBe(true);
  expect(await first.promise).toBe('original');
});

test('messages nested deeper than 5000 levels are ignored like malformed JSON', async () => {
  const { client } = await ackClient();
  const nested = (levels: number) => '['.repeat(levels) + ']'.repeat(levels);
  // The message object itself is the first level.
  client.socket.send(`{"event":"echo","id":1,"data":${nested(5_000)}}`);
  client.socket.send(`{"event":"echo","id":2,"data":${nested(4_999)}}`);
  const text = '\\"' + '['.repeat(12_000) + '\\';
  client.send('echo', text, 3);
  await waitForFrames(client.frames, 2);
  expect(client.frames.map(frame => JSON.parse(frame).id)).toEqual([2, 3]);
  expect(JSON.parse(client.frames[1]!).data).toBe(text);
});

test.skipIf(!Ack)('calling @Ack after disconnect is a no-op', async () => {
  const { app, client } = await ackClient([AckGateway, Gateway]);
  client.send('hold', null, 'closed');
  const ack = await app.get(AckGateway).pending.promise;
  expect(ack).toBeFunction();
  const [peer] = app.get(Gateway).server.clients;
  const disconnected = once(peer!, 'disconnect');
  client.socket.close();
  await Promise.all([client.closed, disconnected]);
  expect(() => ack!('ignored')).not.toThrow();
  expect(client.frames).toEqual([]);
});

test('concurrency and backlog options are validated before listening', () => {
  for (const maxConcurrentMessages of [0, -1, 0.1, Infinity, NaN]) {
    expect(() => new BunWsAdapter(undefined, { maxConcurrentMessages })).toThrow('maxConcurrentMessages');
  }
  for (const maxQueuedMessages of [-1, 0.1, Infinity, NaN]) {
    expect(() => new BunWsAdapter(undefined, { maxQueuedMessages })).toThrow('maxQueuedMessages');
  }
  expect(() => new BunWsAdapter(undefined, { maxQueuedMessages: 0 })).not.toThrow();
});

test('one client shares a bounded queue across gateways and overflow drops its pending jobs', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  @WebSocketGateway({ path: '/events' })
  class Blocking {
    @SubscribeMessage('wait')
    async wait() {
      calls++;
      started.resolve();
      await release.promise;
      return 'finished';
    }
  }
  const app = await appFor([Gateway, Blocking], undefined, { maxConcurrentMessages: 1, maxQueuedMessages: 1 });
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()).replace(/^http/, 'ws') + '/events';
  const first = await connect(url);
  const second = await connect(url);
  try {
    first.send('wait');
    await started.promise;
    first.send('wait');
    second.send('scalar', 'ok');
    await waitForFrames(second.frames, 1);
    expect(second.frames).toEqual(['"ok"']);
    first.send('scalar', 'full');
    expect(await first.closed).toMatchObject({ code: 1013, reason: 'Message queue full' });
    expect(first.frames).toEqual([]);
  } finally {
    release.resolve();
  }
  await Bun.sleep(10);
  expect(calls).toBe(1);
});

test('queued messages drain in order and release capacity', async () => {
  const app = await appFor([AckGateway], undefined, { maxConcurrentMessages: 1, maxQueuedMessages: 1 });
  await app.listen(0, '127.0.0.1');
  const client = await connect((await app.getUrl()).replace(/^http/, 'ws') + '/events');
  for (let i = 0; i < 2; i++) {
    client.send('slowEcho');
    client.send('echo', 'next');
    await waitForFrames(client.frames, 2);
    expect(client.frames.splice(0)).toEqual(['"original"', '"next"']);
  }
});

test('disconnect removes each gateway listener and cancels outstanding replies', () => {
  const adapter = new BunWsAdapter();
  const sent: string[] = [];
  const socket = { readyState: 1, send: (frame: string) => sent.push(frame) };
  const client = new BunWsClient(socket as unknown as Bun.ServerWebSocket<BunUpgrade>, '');
  const replies = new Subject<number>();
  const handler = { message: 'go', callback: () => replies, isAckHandledManually: false };
  for (let i = 0; i < 2; i++) adapter.bindMessageHandlers(client, [handler], () => replies);
  client.emit('message', { event: 'go' });
  replies.next(1);
  client.emit('disconnect');
  replies.next(2);
  expect(sent).toEqual(['1', '1']);
  expect(replies.observed).toBe(false);
  expect(client.listenerCount('message')).toBe(0);
  expect(client.listenerCount('disconnect')).toBe(0);
});

test('a large backlog of synchronous handlers drains without recursive subscriptions', () => {
  const adapter = new BunWsAdapter(undefined, { maxConcurrentMessages: 1, maxQueuedMessages: 2_000 });
  const sent: string[] = [];
  const socket = { readyState: 1, send: (frame: string) => sent.push(frame) };
  const client = new BunWsClient(socket as unknown as Bun.ServerWebSocket<BunUpgrade>, '');
  const blocked = new Subject<number>();
  const handler = { message: 'go', callback: (n: number) => n ? of(n) : blocked, isAckHandledManually: false };
  adapter.bindMessageHandlers(client, [handler], value => isObservable(value) ? value : of(value));
  for (let data = 0; data <= 2_000; data++) client.emit('message', { event: 'go', data });
  expect(sent).toHaveLength(0);
  blocked.complete();
  expect(sent).toEqual(Array.from({ length: 2_000 }, (_, i) => String(i + 1)));
  client.emit('disconnect');
});

test.each([0, -1])('send status %i distinguishes dropped replies and acks from buffered frames', status => {
  for (const id of [1, undefined]) {
    const adapter = new BunWsAdapter();
    const server = new BunWsServer(() => undefined, () => {});
    const upgrade = server.upgrade(new Request('http://localhost'));
    const sent: string[] = [];
    const codes: number[] = [];
    const socket = {
      readyState: 1,
      send(data: string) { sent.push(data); return status; },
      close(code: number) { codes.push(code); },
    };
    server.on('connection', (client: BunWsClient) => {
      client.send('');
      const handler = { message: 'go', callback: () => of('ok'), isAckHandledManually: false };
      adapter.bindMessageHandlers(client, [handler], () => of('ok'));
    });
    upgrade.open(socket as unknown as Bun.ServerWebSocket<BunUpgrade>);
    upgrade.message(JSON.stringify({ event: 'go', id }));
    expect(sent).toEqual(['', id ? '{"id":1,"data":"ok"}' : '"ok"']);
    expect(codes).toEqual(status === 0 ? [1013] : []);
    upgrade.close(1000, '');
  }
});

test.each(['app', 'listener'])('%s close sends 1001 to connected clients without forcing HTTP shutdown', async target => {
  const app = await appFor([Gateway], { forceCloseConnections: false });
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()).replace(/^http/, 'ws') + '/events';
  const client = await connect(url);
  const { server } = app.get(Gateway);
  if (target === 'app') {
    apps.splice(apps.indexOf(app), 1);
    await app.close();
  } else {
    const listener = app.getHttpServer();
    await listener.close();
    listener.listen(Number(new URL(url).port), '127.0.0.1');
    const again = await connect(url);
    again.send('scalar', 'ok');
    await waitForFrames(again.frames, 1);
    const disconnected = once([...server.clients][0], 'disconnect');
    again.socket.close();
    await Promise.all([again.closed, disconnected]);
  }
  expect((await client.closed).code).toBe(1001);
  expect(server.clients.size).toBe(0);
});

test('shutdown terminates an unresponsive socket and ignores a late disconnect', async () => {
  const server = new BunWsServer(() => undefined, () => {});
  const upgrade = server.upgrade(new Request('http://localhost'));
  let terminated = 0;
  const socket = { close() {}, terminate() { terminated++; } };
  upgrade.open(socket as unknown as Bun.ServerWebSocket<BunUpgrade>);
  const codes: number[] = [];
  const [peer] = server.clients;
  peer.on('disconnect', (_reason: string, code: number) => codes.push(code));
  await Promise.all([server.close(), server.close()]);
  upgrade.close(1001, 'late');
  expect(codes).toEqual([1006]);
  expect(terminated).toBe(1);
  expect(server.clients.size).toBe(0);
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

test.if(nestMajor >= 12)('return503OnClosing refuses WebSocket upgrades during the shutdown hook', async () => {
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

test('numeric events reach their handlers, and close() without a code sends none', async () => {
  @WebSocketGateway({ path: '/numeric' })
  class Numeric {
    @SubscribeMessage(42 as never) answer() { return { event: 'answer', data: 42 }; }
    @SubscribeMessage('close') close(@ConnectedSocket() client: BunWsClient) { client.close(); }
  }
  const app = await appFor([Numeric]);
  await app.listen(0, '127.0.0.1');
  const client = await connect((await app.getUrl()).replace('http', 'ws') + '/numeric');
  client.send(42 as never);
  await waitForFrames(client.frames, 1);
  expect(JSON.parse(client.frames[0]!)).toEqual({ event: 'answer', data: 42 });
  client.send('close');
  expect((await client.closed).code).toBe(1005);
});
