import { expect, spyOn, test } from 'bun:test';
import { Controller, Get, Logger, Module, UseGuards } from '@nestjs/common';
import { BunAdapter, type BunResponseWrapper } from '../../src/http/index.js';
import { inject } from '../../src/testing/inject.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

test('dispatch wrapper is created once, observes middleware and errors, and excludes rejected work', async () => {
  const log: string[] = [];
  const adapter = new BunAdapter({
    wrapDispatch(next) {
      log.push('setup');
      return async (request, server) => {
        log.push(server ? 'http' : 'inject');
        const response = await next(request, server);
        log.push(String(response.status));
        return response;
      };
    },
  });
  @Controller()
  class Routes {
    @Get('/error') fail() { throw new Error('test'); }
  }
  @Module({ controllers: [Routes] })
  class App {}
  const app = await create(App, adapter);
  adapter.get('/early', (_, response) => response.end('early'));
  expect(await (await inject(app, new Request('http://localhost/early'))).text()).toBe('early');
  const call = await listen(app);
  expect((await call('/error')).status).toBe(500);
  adapter.beginDrain();
  adapter.beginDrain();
  expect((await call('/early')).status).toBe(503);
  expect((await inject(app, new Request('http://localhost/early'))).status).toBe(503);
  expect(log).toEqual(['setup', 'inject', '200', 'http', '500']);
});

test('an aborted client does not release a pending guard from the HTTP drain', async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  @Controller()
  class Routes {
    @Get()
    @UseGuards({ async canActivate() { entered.resolve(); await resume.promise; return true; } })
    get() { finished.resolve(); return 'ok'; }
  }
  @Module({ controllers: [Routes] })
  class App {}
  const adapter = new BunAdapter({ drainTimeoutMs: 2000 });
  const app = await create(App, adapter, { forceCloseConnections: false });
  const call = await listen(app);
  const controller = new AbortController();
  const response = call('/', { signal: controller.signal }).catch(() => undefined);
  await entered.promise;
  controller.abort();
  await response;
  const closing = adapter.close();
  expect(adapter.close()).toBe(closing);
  try {
    expect(await Promise.race([closing.then(() => 'closed'), Bun.sleep(50).then(() => 'waiting')])).toBe('waiting');
  } finally {
    resume.resolve();
    await closing;
  }
  await finished.promise;
});

test('HTTP deadline interrupts a stalled response and permits a fresh bind', async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const adapter = new BunAdapter({ drainTimeoutMs: 100 });
  adapter.initHttpServer({});
  adapter.get('/slow', async (_, res) => { entered.resolve(); await resume.promise; res.end('late'); });
  adapter.get('/ready', (_, res) => res.end('ok'));
  const server = adapter.listen(0, '127.0.0.1');
  const response = fetch(server.bun!.url + 'slow').catch(() => undefined);
  try {
    await entered.promise;
    const start = performance.now();
    await server.close();
    expect(performance.now() - start).toBeLessThan(1500);
    expect(await response).toBeUndefined();
    adapter.listen(0, '127.0.0.1');
    resume.resolve();
    expect(await (await fetch(server.bun!.url + 'ready')).text()).toBe('ok');
  } finally {
    resume.resolve();
    await server.close();
  }
});

test('drain rejects invalid timer values', () => {
  for (const drainTimeoutMs of [-1, 0.1, NaN, 2 ** 31]) {
    expect(() => new BunAdapter({ drainTimeoutMs })).toThrow(RangeError);
  }
});

test('SIGTERM gates all ports before teardown, finishes a request and bounds SSE and WS', async () => {
  const child = Bun.spawn([process.execPath, import.meta.dir + '/drain-process.ts'], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
  const reader = child.stdout.getReader();
  let buffer = '';
  async function line() {
    while (!buffer.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Listener exited before reporting status');
      buffer += new TextDecoder().decode(chunk.value);
    }
    const end = buffer.indexOf('\n');
    const value = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    return value;
  }
  try {
    const urls = (await line()).split(' ');
    for (const [i, name] of ['site1', 'admin2', 'ops3'].entries()) {
      expect(await (await fetch(urls[i])).text()).toBe(name);
    }
    const socket = new WebSocket(urls[0].replace('http:', 'ws:') + '/ws');
    const closed = new Promise<number>(resolve => { socket.onclose = e => resolve(e.code); });
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = reject;
    });
    const stream = await fetch(urls[1] + '/sse');
    const body = stream.body!.getReader();
    expect((await body.read()).done).toBe(false);
    const slow = fetch(urls[2] + '/slow');
    expect(await line()).toBe('entered');
    const start = performance.now();
    child.kill('SIGTERM');
    expect(await line()).toBe('draining');
    child.kill('SIGTERM');
    for (const url of urls) expect((await fetch(url)).status).toBe(503);
    expect((await fetch(urls[0] + '/ws', { headers: { upgrade: 'websocket' } })).status).toBe(503);
    child.stdin.write('continue');
    child.stdin.end();
    expect(await (await slow).text()).toBe('ok');
    expect(await closed).toBe(1001);
    expect(await line()).toBe('closed');
    expect(await child.exited).toBe(0);
    expect(performance.now() - start).toBeLessThan(4000);
    expect(await body.read().then(r => r.done, () => true)).toBe(true);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
}, 10000);

test('failure to bind the third port permits rolling back the other listeners', async () => {
  const ports = Array.from({ length: 3 }, () => new BunAdapter());
  for (const adapter of ports) adapter.initHttpServer({});
  try {
    const first = ports[0].listen(0, '127.0.0.1');
    const second = ports[1].listen(0, '127.0.0.1');
    expect(() => ports[0].listen(0)).toThrow('already listening');
    expect(() => ports[2].listen(second.bun!.port!, '127.0.0.1')).toThrow();
    expect(first.address()).not.toBeNull();
  } finally {
    await Promise.all(ports.map(adapter => adapter.close()));
  }
  expect(ports.every(adapter => adapter.getHttpServer().address() === null)).toBe(true);
});

test('next returns before the response, result observes the eventual status and not the end of a stream', async () => {
  const adapter = new BunAdapter();
  const events: string[] = [];
  const observed = Promise.withResolvers<void>();
  adapter.use(async (_req: unknown, res: BunResponseWrapper, next: () => void) => {
    next();
    events.push('next');
    events.push(String((await res.result()).status));
    observed.resolve();
  });
  adapter.get('/', async (_, res) => {
    await Bun.sleep(5);
    events.push('handler');
    res.status(202).raw.write('hello');
  });
  const result = await adapter.dispatch(new Request('http://localhost/'));
  await observed.promise;
  expect(events).toEqual(['next', 'handler', '202']);
  await result.body!.cancel();
});

test('per-request timeout extends the idle budget of a slow HTTP handler', async () => {
  const adapter = new BunAdapter({ serve: { idleTimeout: 1 } });
  adapter.initHttpServer({ forceCloseConnections: true });
  adapter.get('/slow', async (req, res) => {
    if (req.native.headers.has('x-extend')) req.socket.setTimeout(12000);
    await Bun.sleep(6200);
    res.end('done');
  });
  const server = adapter.listen(0, '127.0.0.1');
  try {
    const url = server.bun!.url + 'slow';
    const [normal, extended] = await Promise.all([
      fetch(url).catch(() => undefined),
      fetch(url, { headers: { 'x-extend': '1' } }),
    ]);
    expect(normal).toBeUndefined();
    expect(await extended.text()).toBe('done');
  } finally {
    await server.close();
  }
}, 15000);

test('beginDrain enforces the HTTP deadline even if a Nest shutdown hook stalls', async () => {
  const adapter = new BunAdapter({ drainTimeoutMs: 200 });
  adapter.initHttpServer({});
  const server = adapter.listen(0, '127.0.0.1');
  const stopped = new Promise<void>(resolve => server.once('close', resolve));
  try {
    adapter.beginDrain();
    expect((await fetch(server.bun!.url)).status).toBe(503);
    await stopped;
    expect(server.address()).toBeNull();
  } finally {
    await server.close();
  }
});

test('drainResponse formats refused requests, and every refusal closes its connection', async () => {
  const shared = Response.json({});
  const adapter = new BunAdapter({
    drainResponse(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/throws') throw new Error('test');
      if (pathname === '/shared') return shared;
      return Response.json({ code: 'STOPPING', path: pathname }, { status: 503, headers: { 'retry-after': '5' } });
    },
  });
  adapter.initHttpServer({});
  adapter.get('/', (_, res) => { res.end('ok'); });
  const server = adapter.listen(0, '127.0.0.1');
  const url = server.bun!.url.href;
  const error = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  try {
    const open = await fetch(url);
    expect([await open.text(), open.headers.get('connection')]).toEqual(['ok', null]);
    adapter.beginDrain();
    const custom = await fetch(url + 'users', { method: 'POST', body: 'x' });
    expect([custom.status, custom.headers.get('retry-after'), custom.headers.get('connection')]).toEqual([503, '5', 'close']);
    expect(await custom.json()).toEqual({ code: 'STOPPING', path: '/users' });
    expect((await fetch(url + 'shared')).status).toBe(200);
    expect(error).not.toHaveBeenCalled();
    // A failing callback or a Response sent before falls back to the default reply.
    for (const path of ['throws', 'shared']) {
      const reply = await fetch(url + path);
      expect([reply.status, reply.headers.get('connection'), await reply.text()]).toEqual([503, 'close', 'Service Unavailable']);
    }
    expect(error).toHaveBeenCalledTimes(2);
  } finally {
    error.mockRestore();
    await server.close();
  }
});

test('shutdown admits no new work and finishes a batch of concurrent requests', async () => {
  const size = 32;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let count = 0;
  const adapter = new BunAdapter({ drainTimeoutMs: 3000 });
  adapter.initHttpServer({});
  adapter.get('/', async (_, res) => {
    if (++count === size) entered.resolve();
    await resume.promise;
    res.end('ok');
  });
  const server = adapter.listen(0, '127.0.0.1');
  const url = server.bun!.url;
  const batch = () => Promise.all(Array.from({ length: size }, async () => {
    const response = await fetch(url);
    await response.text();
    return response.status;
  }));
  try {
    const accepted = batch();
    await entered.promise;
    adapter.beginDrain();
    expect(await batch()).toEqual(Array(size).fill(503));
    const stopping = server.close();
    resume.resolve();
    expect(await accepted).toEqual(Array(size).fill(200));
    await stopping;
    expect(count).toBe(size);
  } finally {
    resume.resolve();
    await server.close();
  }
});

for (const forceCloseConnections of [true, false]) {
  test('dispatch wait outlives native force and remains isolated after rebind, force=' + forceCloseConnections, async () => {
    const adapter = new BunAdapter({ drainTimeoutMs: 125 });
    adapter.initHttpServer({ forceCloseConnections });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let calls = 0;
    adapter.get('/', async (_, res) => {
      const i = calls++;
      entered[i].resolve();
      await (i === 0 ? first : second).promise;
      res.end('done');
    });
    try {
      const server = adapter.listen(0, '127.0.0.1');
      await expect(adapter.waitForDispatches()).rejects.toThrow('beginDrain');
      const original = fetch(server.bun!.url).catch(() => undefined);
      await entered[0].promise;
      adapter.beginDrain();
      let done = false;
      const waiting = adapter.waitForDispatches().then(() => { done = true; });
      await adapter.close();
      await original;
      expect(done).toBe(false);
      const lateWait = adapter.waitForDispatches();
      adapter.listen(0, '127.0.0.1');
      const current = fetch(server.bun!.url);
      await entered[1].promise;
      adapter.beginDrain();
      let freshDone = false;
      const fresh = adapter.waitForDispatches().then(() => { freshDone = true; });
      first.resolve();
      await Promise.all([waiting, lateWait]);
      expect(freshDone).toBe(false);
      second.resolve();
      await fresh;
      expect(await (await current).text()).toBe('done');
    } finally {
      first.resolve();
      second.resolve();
      await adapter.close();
    }
  });
}
