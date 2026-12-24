import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { connect as connectTcp } from 'node:net';
import { Controller, Get, Injectable, Logger, Module } from '@nestjs/common';
import type { NestApplicationOptions, Type } from '@nestjs/common';
import { ConnectedSocket, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { BunAdapter } from '../../src/http/index.js';
import type { BunAdapterOptions } from '../../src/http/index.js';
import { intercept } from '../../src/http/server-shim.js';
import { BunWsAdapter } from '../../src/ws/index.js';
import type { BunWsAuthorize, BunWsClient, BunWsHandshake, BunWsOptions } from '../../src/ws/index.js';
import { httpApps } from '../helpers.js';

type User = { id: string };

const { apps, create } = httpApps();

// A gateway port has no hostname option. Bind it to loopback and let the kernel choose a free port.
const gatewayPort = 4000;
let separatePort = 0;
const serve = Bun.serve;
type ServeOptions = Parameters<typeof serve>[0] & { port?: number | string };
const bind = spyOn(Bun, 'serve').mockImplementation(((options: ServeOptions) => {
  if (options.port !== gatewayPort) return serve(options);
  const server = serve({ ...options, hostname: '127.0.0.1', port: 0 } as ServeOptions);
  separatePort = server.port!;
  return server;
}) as typeof serve);
afterAll(() => { bind.mockRestore(); });

const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => { unhandled.push(error); };
let errors: ReturnType<typeof spyOn<Logger, 'error'>>;
let warnings: ReturnType<typeof spyOn<Logger, 'warn'>>;
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  warnings = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  errors.mockRestore();
  warnings.mockRestore();
  expect(unhandled).toEqual([]);
});

async function start(kind: string, authorize: BunWsAuthorize | undefined, options: {
  ws?: BunWsOptions; app?: NestApplicationOptions; http?: BunAdapterOptions; providers?: Type[];
} = {}) {
  const port = kind === 'shared' ? 0 : gatewayPort;
  const events: string[] = [];
  class Base {
    handleConnection(client: BunWsClient<User | undefined>) { events.push(`connect ${client.identity?.id}`); }

    @SubscribeMessage('whoami')
    whoami(@ConnectedSocket() client: BunWsClient<User | undefined>) {
      events.push('message');
      return { event: 'user', data: client.identity?.id };
    }
  }
  @WebSocketGateway(port, { path: '/events' })
  class Events extends Base {}
  @WebSocketGateway(port, { path: '/admin/' })
  class Admin extends Base {}
  @Controller()
  class Http {
    @Get('events') events() { return 'ordinary HTTP'; }
  }
  @Module({ controllers: [Http], providers: [Events, Admin, ...options.providers ?? []] })
  class App {}
  const adapter = new BunAdapter(options.http);
  const app = await create(App, adapter, options.app);
  app.useWebSocketAdapter(new BunWsAdapter(app, authorize ? { authorize, ...options.ws } : options.ws));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const url = port ? `http://127.0.0.1:${separatePort}` : base;
  const close = () => {
    apps.splice(apps.indexOf(app), 1);
    return app.close();
  };
  return { app, adapter, base, url, port, events, close };
}

const upgradeHeaders = {
  connection: 'Upgrade', upgrade: 'websocket',
  'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};
const handshake = (url: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(url, { headers: { ...upgradeHeaders, ...headers }, signal });

async function open(url: string, headers: Record<string, string> = {}) {
  // The DOM type hides Bun's headers option.
  const socket = new WebSocket(url.replace(/^http/, 'ws'), { headers } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('WebSocket connection failed'));
  });
  return {
    socket,
    async whoami() {
      const reply = new Promise<string>(resolve => { socket.onmessage = event => resolve(event.data as string); });
      socket.send('{"event":"whoami"}');
      return (JSON.parse(await reply) as { data: string }).data;
    },
  };
}

function gated() {
  const entered = Promise.withResolvers<BunWsHandshake>();
  const release = Promise.withResolvers<void>();
  return { entered, release };
}

function bearer(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
  return token?.startsWith('user:') ? token.slice(5) : undefined;
}

describe.each(['shared', 'separate'])('%s port', kind => {
  test('an asynchronous check reads the request and attaches an identity per gateway path', async () => {
    const seen: BunWsHandshake[] = [];
    const authorize: BunWsAuthorize<User> = async (request, context) => {
      seen.push(context);
      await Bun.sleep(5);
      const cookies = new Bun.CookieMap(request.headers.get('cookie') ?? '');
      const id = context.path === '/admin'
        ? cookies.get('session')
        : bearer(request) ?? new URL(request.url).searchParams.get('user');
      return id ? { identity: { id } } : new Response(null, { status: 401 });
    };
    const { url, port, events } = await start(kind, authorize);
    const header = await open(url + '/events', { authorization: 'Bearer user:header' });
    const query = await open(url + '/events?user=query');
    const cookie = await open(url + '/admin', { cookie: 'a=b; session=cookie' });
    expect(await Promise.all([header, query, cookie].map(client => client.whoami()))).toEqual(['header', 'query', 'cookie']);
    expect(events.slice(0, 3)).toEqual(['connect header', 'connect query', 'connect cookie']);
    expect((await handshake(url + '/admin', { authorization: 'Bearer user:header' })).status).toBe(401);
    expect(seen.map(({ path }) => path)).toEqual(['/events', '/events', '/admin', '/admin']);
    expect(seen[0]).toMatchObject({ port, remoteAddress: '127.0.0.1' });
  });

  test('a rejection keeps its status, headers and body, including an Origin check', async () => {
    const { url, events } = await start(kind, request => {
      if (request.headers.get('origin') !== 'https://app.example.com') return new Response('Origin refused', { status: 403 });
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    });
    for (const headers of [undefined, { origin: 'https://evil.example' }]) {
      const foreign = await handshake(url + '/events', headers);
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).toBe('Origin refused');
    }
    const anonymous = await handshake(url + '/events', { origin: 'https://app.example.com' });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');
    await expect(open(url + '/events')).rejects.toThrow('failed');
    expect(events).toEqual([]);
  });

  test('a throw, rejection or invalid result returns an empty 500', async () => {
    const used = new Response('secret', { status: 401 });
    await used.text();
    const results: [string, () => unknown][] = [
      ['throw', () => { throw new Error('secret'); }],
      ['rejection', () => Promise.reject(new Error('secret'))],
      ['undefined', () => undefined],
      ['true', () => true],
      ['empty object', () => ({})],
      ['missing identity', () => ({ identity: undefined })],
      ['null identity', () => ({ identity: null })],
      ['boolean identity', () => ({ identity: true })],
      ['unawaited identity', () => ({ identity: Promise.resolve({ id: 'a' }) })],
      // oxlint-disable-next-line unicorn/no-thenable -- lazy ORM queries look like this
      ['unawaited query', () => ({ identity: { then(resolve: (user: null) => void) { resolve(null); } } })],
      ['200', () => new Response('secret')],
      ['101', () => new Response(null, { status: 101 })],
      ['network error', () => Response.error()],
      ['used body', () => used],
    ];
    const { url, events } = await start(kind, (request => {
      const name = new URL(request.url).searchParams.get('case');
      return results.find(([key]) => key === name)![1]();
    }) as BunWsAuthorize);
    for (const [name] of results) {
      const response = await handshake(`${url}/events?case=${encodeURIComponent(name)}`);
      expect([name, response.status, await response.text()]).toEqual([name, 500, '']);
    }
    expect(errors).toHaveBeenCalledTimes(results.length);
    expect(events).toEqual([]);
  });

  test.each(['ignores', 'honours'])('a slow check that %s its signal times out and its late result is ignored', async mode => {
    const { entered, release } = gated();
    const { url, events } = await start(kind, async (_, context) => {
      entered.resolve(context);
      if (mode === 'honours') context.signal.addEventListener('abort', () => release.resolve());
      await release.promise;
      throw new Error('late');
    }, { ws: { authorizeTimeoutMs: 50 } });
    const response = await handshake(url + '/events');
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('');
    expect((await entered.promise).signal.aborted).toBe(true);
    expect(warnings).toHaveBeenCalledWith('authorize timed out after 50 ms');
    release.resolve();
    await Bun.sleep(10);
    expect(events).toEqual([]);
  });

  test.each(['accepts', 'rejects'])('a client that disconnects first is not connected when the check %s', async outcome => {
    const { entered, release } = gated();
    const finished = Promise.withResolvers<void>();
    const { url, events } = await start(kind, async (_, context) => {
      entered.resolve(context);
      await release.promise;
      finished.resolve();
      if (outcome === 'rejects') throw new Error('late');
      return { identity: { id: 'gone' } };
    });
    const controller = new AbortController();
    const response = handshake(url + '/events', {}, controller.signal).catch(() => undefined);
    const { signal } = await entered.promise;
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    controller.abort();
    await Promise.all([response, aborted]);
    release.resolve();
    await finished.promise;
    await Bun.sleep(20);
    expect(events).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  test.each(['connected', 'disconnected'])('app.close waits for the check of a %s client before dependencies close', async state => {
    const order: string[] = [];
    @Injectable()
    class Dependency {
      onApplicationShutdown() { order.push('dependency closed'); }
    }
    const { entered, release } = gated();
    const { url, events, close } = await start(kind, async (_, context) => {
      entered.resolve(context);
      await release.promise;
      order.push('check finished');
      return { identity: { id: 'late' } };
    }, { app: { forceCloseConnections: false }, providers: [Dependency] });
    const controller = new AbortController();
    const response = handshake(url + '/events', {}, controller.signal).then(({ status }) => status, () => undefined);
    const { signal } = await entered.promise;
    if (state === 'disconnected') {
      const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      controller.abort();
      await aborted;
    }
    const closing = close();
    await Bun.sleep(50);
    expect(order).toEqual([]);
    release.resolve();
    await closing;
    expect(order).toEqual(['check finished', 'dependency closed']);
    expect(await response).not.toBe(101);
    expect(events).toEqual([]);
  });

  test.each([false, true])('app.close is bounded when a check never settles, force=%p', async forceCloseConnections => {
    const { entered } = gated();
    const { url, events, close } = await start(kind, (_, context) => {
      entered.resolve(context);
      return new Promise(() => {});
    }, { app: { forceCloseConnections }, ws: { authorizeTimeoutMs: forceCloseConnections ? 30_000 : 200 } });
    const response = handshake(url + '/events').catch(() => undefined);
    await entered.promise;
    const started = performance.now();
    await close();
    expect(performance.now() - started).toBeLessThan(2_000);
    await response;
    expect(events).toEqual([]);
  });

  test('beginDrain refuses pending and new handshakes, and waitForDispatches outlasts the timeout', async () => {
    const { entered, release } = gated();
    let calls = 0;
    const { url, events, adapter } = await start(kind, async (_, context) => {
      calls++;
      entered.resolve(context);
      await release.promise;
      return { identity: { id: 'late' } };
    }, { http: { drainTimeoutMs: 5_000 }, ws: { authorizeTimeoutMs: 100 } });
    const pending = handshake(url + '/events');
    await entered.promise;
    adapter.beginDrain();
    let drained = false;
    const waiting = adapter.waitForDispatches().then(() => { drained = true; });
    expect((await handshake(url + '/events')).status).toBe(503);
    expect((await pending).status).toBe(503);
    await Bun.sleep(10);
    expect(drained).toBe(false);
    release.resolve();
    await waiting;
    expect(calls).toBe(1);
    expect(events).toEqual([]);
  });

  test('a check that accepts after beginDrain does not upgrade', async () => {
    const { entered, release } = gated();
    const { url, events, adapter } = await start(kind, async (_, context) => {
      entered.resolve(context);
      await release.promise;
      return { identity: { id: 'late' } };
    });
    const pending = handshake(url + '/events');
    await entered.promise;
    adapter.beginDrain();
    release.resolve();
    expect((await pending).status).toBe(503);
    expect(events).toEqual([]);
  });

  test('a frame sent with the handshake does not reach the gateway before acceptance', async () => {
    const { entered, release } = gated();
    const { url, events } = await start(kind, async (_, context) => {
      entered.resolve(context);
      await release.promise;
      return new Response(null, { status: 401 });
    });
    const { port } = new URL(url);
    const socket = connectTcp(Number(port), '127.0.0.1');
    socket.on('error', () => {});
    const payload = Buffer.from('{"event":"whoami"}');
    const head = Object.entries({ host: 'localhost', ...upgradeHeaders }).map(([key, value]) => `${key}: ${value}\r\n`).join('');
    socket.write(Buffer.concat([
      Buffer.from(`GET /events HTTP/1.1\r\n${head}\r\n`),
      Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]), payload,
    ]));
    try {
      await entered.promise;
      await Bun.sleep(20);
      expect(events).toEqual([]);
      release.resolve();
      await Bun.sleep(20);
      expect(events).toEqual([]);
    } finally {
      socket.destroy();
    }
  });

  test('concurrent handshakes that settle out of order keep their own identities', async () => {
    const size = 40;
    const { url, events } = await start(kind, async request => {
      const id = bearer(request)!;
      await Bun.sleep((size - Number(id)) % 7 * 5);
      return Number(id) % 4 ? { identity: { id } } : new Response(null, { status: 401 });
    });
    const outcomes = await Promise.all(Array.from({ length: size }, async (_, id) => {
      const client = await open(url + '/events', { authorization: `Bearer user:${id}` }).catch(() => undefined);
      return client?.whoami();
    }));
    expect(outcomes).toEqual(Array.from({ length: size }, (_, id) => id % 4 ? String(id) : undefined));
    expect(events.filter(event => event.startsWith('connect'))).toHaveLength(size * 3 / 4);
  });

  test('an accepted but invalid handshake returns 426', async () => {
    const { url, events } = await start(kind, () => ({ identity: { id: 'a' } }));
    const response = await handshake(url + '/events', { 'sec-websocket-key': 'short' });
    expect(response.status).toBe(426);
    expect(events).toEqual([]);
  });
});

test('ordinary HTTP and upgrades without a hook stay synchronous', async () => {
  let calls = 0;
  const hooked = await start('shared', () => { calls++; return { identity: {} }; });
  const plain = await start('shared', undefined);
  const spies = [hooked, plain].map(({ adapter }) => spyOn(adapter.getHttpServer(), intercept));
  for (const { url } of [hooked, plain]) expect(await (await fetch(url + '/events')).text()).toBe('ordinary HTTP');
  expect(calls).toBe(0);
  const client = await open(plain.url + '/events');
  expect(await client.whoami()).toBeUndefined();
  expect(spies.map(spy => spy.mock.results.map(result => result.value as unknown))).toEqual([[false], [false, true]]);
});

test('invalid authorize options are refused instead of disabling the check', () => {
  expect(() => new BunWsAdapter(undefined, { authorize: undefined })).toThrow('authorize must be a function');
  const authorize = () => ({ identity: {} });
  for (const authorizeTimeoutMs of [0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
    expect(() => new BunWsAdapter(undefined, { authorize, authorizeTimeoutMs })).toThrow('authorizeTimeoutMs');
  }
});

test.each(['verifyClient', 'allowRequest'])('%s on a second gateway sharing a path is refused on every Nest version', async option => {
  @WebSocketGateway({ path: '/events' })
  class First {}
  @WebSocketGateway({ path: '/events', [option]: () => false })
  class Second {}
  @Module({ providers: [First, Second] })
  class App {}
  const app = await create(App);
  expect(() => new BunWsAdapter(app, { authorize: () => ({ identity: {} }) })).toThrow(`does not support ${option}. Use the authorize option`);
});

test('a separate port refuses handshakes until the application is initialized', async () => {
  let ready = false;
  const early: number[] = [];
  const checks: boolean[] = [];
  @Injectable()
  class Sessions {
    async onModuleInit() {
      early.push((await handshake(`http://127.0.0.1:${separatePort}/events`)).status);
      ready = true;
    }
  }
  const { url } = await start('separate', () => {
    checks.push(ready);
    return { identity: { id: 'a' } };
  }, { providers: [Sessions] });
  expect(early).toEqual([503]);
  const { socket, whoami } = await open(url + '/events');
  expect(await whoami()).toBe('a');
  expect(checks).toEqual([true]);
  socket.close();
});

test.each(['verifyClient', 'allowRequest'])('%s is reported when authorize is not configured', async option => {
  @WebSocketGateway({ path: '/events' })
  class First {}
  @WebSocketGateway({ path: '/events', [option]: () => false })
  class Second {}
  @Module({ providers: [First, Second] })
  class App {}
  const app = await create(App);
  new BunWsAdapter(app);
  expect(warnings.mock.calls.map(([message]) => message)).toEqual([
    `Second sets ${option}, which BunWsAdapter never runs. Use the authorize option of BunWsAdapter instead.`,
  ]);
});

test('the hook type requires an awaited object identity', () => {
  const user = undefined as User | undefined;
  // @ts-expect-error A lookup that can miss must be handled before accepting.
  const missing: BunWsAuthorize<User> = () => ({ identity: user });
  // @ts-expect-error The identity must be awaited.
  const unawaited: BunWsAuthorize<User> = () => ({ identity: Promise.resolve({ id: 'a' }) });
  // @ts-expect-error ws-style booleans are not accepted.
  const boolean: BunWsAuthorize = () => true;
  expect([missing, unawaited, boolean]).toHaveLength(3);
});
