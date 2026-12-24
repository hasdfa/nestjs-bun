import { expect, test } from 'bun:test';
import { Controller, Get, Header, HttpException, Module, Redirect, Res, Sse, StreamableFile } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { interval, map, of } from 'rxjs';
import { BunAdapter, BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();
const webResponse = () => new Response('web body', { headers: { 'content-type': 'text/plain', 'x-web': 'yes' } });

@Controller()
class Replies {
  @Get('json') json() { return { body: 'json' }; }
  @Get('text') text() { return 'text body'; }
  @Get('empty') empty() {}
  @Get('buffer') buffer() { return Buffer.from('buffer body'); }
  @Get('file') file() { return new StreamableFile(Readable.from([Buffer.from('file '), Buffer.from('body')])); }
  @Get('web') web(@Res() res: BunResponseWrapper) { res.webResponse(webResponse()); }
  @Get('blob') blob(@Res() res: BunResponseWrapper) { res.commit(new Blob(['blob body'], { type: 'text/csv' })); }
  @Get('raw') raw(@Res() res: BunResponseWrapper) { Readable.from(['raw ', 'body']).pipe(res.raw); }
  @Get('chunks') chunks(@Res() res: BunResponseWrapper) { Readable.from(Array(64).fill('chunk')).pipe(res.raw); }
  @Get('piped') piped(@Res() res: BunResponseWrapper) { Readable.from(['piped ', 'body']).pipe(res as unknown as NodeJS.WritableStream); }
  @Get('error') error() { throw new HttpException('error body', 418); }
  @Get('redirect') @Redirect('/json') redirect() {}
  @Get('head-only') @Header('x-kind', 'none') headOnly(@Res() res: BunResponseWrapper) { res.status(204).end(); }
  @Sse('sse') sse() { return of({ data: 'sse body' }); }
  @Sse('endless') endless() { return interval(5).pipe(map(data => ({ data }))); }
  @Get('reply-then-throw') replyThenThrow(@Res() res: BunResponseWrapper) { res.end('saved'); throw new Error('late failure'); }
  @Get('slow') async slow() { await Bun.sleep(150); return 'late'; }
}

@Module({ controllers: [Replies] })
class RepliesModule {}

async function serve(middleware: Handler, adapter = new BunAdapter()) {
  const app = await create(RepliesModule, adapter);
  app.use(middleware);
  return listen(app);
}

const replies: Record<string, [status: number, body: string]> = {
  '/json': [200, '{"body":"json"}'], '/text': [200, 'text body'], '/empty': [200, ''],
  '/buffer': [200, 'buffer body'], '/file': [200, 'file body'], '/web': [200, 'web body'], '/blob': [200, 'blob body'],
  '/raw': [200, 'raw body'], '/piped': [200, 'piped body'], '/redirect': [302, ''], '/head-only': [204, ''],
  '/error': [418, '{"statusCode":418,"message":"error body"}'], '/sse': [200, '\nid: 1\ndata: sse body\n\n'],
};

test('finish and close fire once, in order, for every kind of reply', async () => {
  const seen: string[] = [];
  const call = await serve((_req, res, next) => {
    for (const event of ['finish', 'close']) res.on(event, () => seen.push(`${event} ${res.statusCode} ${res.writableEnded}`));
    next();
  });
  for (const [path, [status, body]] of Object.entries(replies)) {
    seen.length = 0;
    const response = await call(path, { redirect: 'manual' });
    expect([path, response.status, await response.text()]).toEqual([path, status, body]);
    await Bun.sleep(5);
    expect([path, ...seen]).toEqual([path, `finish ${status} true`, `close ${status} true`]);
  }
});

test('a replaced writeHead can change headers of every kind of reply', async () => {
  const call = await serve((_req, res, next) => {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      const type = res.getHeader('content-type');
      if (type) res.setHeader('x-type', type);
      res.setHeader('x-hook', 'yes');
      return writeHead.apply(this, args);
    };
    next();
  });
  for (const [path, [status, body]] of Object.entries(replies)) {
    const response = await call(path, { redirect: 'manual' });
    expect([path, response.status, await response.text(), response.headers.get('x-hook')]).toEqual([path, status, body, 'yes']);
    // Nest passes the SSE headers as writeHead arguments, which getHeader cannot see yet.
    if (body && path !== '/sse') expect([path, response.headers.get('x-type')]).toEqual([path, response.headers.get('content-type')]);
  }
  expect((await call('/web')).headers.get('x-web')).toBe('yes');
  expect((await call('/text')).headers.get('x-type')).toBe('text/plain;charset=utf-8');
  const head = await call('/json', { method: 'HEAD' });
  expect([head.status, await head.text(), head.headers.get('x-hook')]).toEqual([200, '', 'yes']);
});

test('replaced write and end receive every body, including raw writes', async () => {
  const call = await serve((_req, res, next) => {
    const { write, end } = res;
    const upper = (chunk: unknown) => chunk == null ? undefined : Buffer.from(chunk as Uint8Array).toString().toUpperCase();
    res.write = function (chunk) { return write.call(this, upper(chunk)!); };
    res.end = function (chunk) { return end.call(this, upper(chunk)); };
    next();
  });
  for (const [path, [status, body]] of Object.entries(replies)) {
    const response = await call(path, { redirect: 'manual' });
    expect([path, response.status, await response.text()]).toEqual([path, status, body.toUpperCase()]);
  }
});

test('a stalled raw stream adds one drain listener when middleware redirects drain', async () => {
  const drains = new EventEmitter();
  let stalls = 0;
  const call = await serve((_req, res, next) => {
    // compression does the same with its zlib stream.
    const { on, write } = res;
    res.write = function (chunk) {
      write.call(this, chunk);
      stalls++;
      setImmediate(() => drains.emit('drain'));
      return false;
    };
    res.on = function (event, listener) {
      if (event === 'drain') drains.on(event, listener);
      else on.call(this, event, listener);
      return this;
    };
    next();
  });
  expect(await (await call('/chunks')).text()).toBe('chunk'.repeat(64));
  expect(stalls).toBe(64);
  expect(drains.listenerCount('drain')).toBe(1);
});

test('an asynchronous end holds the response open without losing the status', async () => {
  const call = await serve((_req, res, next) => {
    const end = res.end;
    res.end = function (chunk) {
      setTimeout(() => end.call(this, chunk), 10);
      return this;
    };
    next();
  });
  for (const path of ['/json', '/error', '/sse']) {
    const response = await call(path);
    expect([path, response.status, await response.text()]).toEqual([path, ...replies[path]]);
  }
});

test('a disconnect emits close without finish, before and during a response', async () => {
  for (const [path, headersSent] of [['/slow', false], ['/endless', true]] as const) {
    const seen: string[] = [];
    const entered = Promise.withResolvers<void>();
    const call = await serve((_req, res, next) => {
      res.on('finish', () => seen.push('finish'));
      res.on('close', () => seen.push(`close ${res.headersSent} ${res.writableEnded}`));
      entered.resolve();
      next();
    });
    const abort = new AbortController();
    const response = call(path, { signal: abort.signal });
    if (headersSent) await (await response).body!.getReader().read();
    else {
      response.catch(() => {});
      await entered.promise;
    }
    abort.abort();
    await Bun.sleep(200);
    expect([path, ...seen]).toEqual([path, `close ${headersSent} false`]);
  }
});

test('write, end and their callbacks stream a response with backpressure', async () => {
  const chunk = 'x'.repeat(64 * 1024);
  let drained = 0;
  const calls: string[] = [];
  const adapter = new BunAdapter();
  adapter.get('/written', async (_req, res: BunResponseWrapper) => {
    res.writeHead(201, 'Created', { 'x-written': 'yes', 'x-skipped': undefined });
    for (let i = 0; i < 20; i++) {
      if (res.write(chunk)) continue;
      await new Promise<void>(resolve => res.once('drain', resolve));
      drained++;
    }
    res.end('656e64', 'hex', () => calls.push('end'));
  });
  adapter.get('/ended', (_req, res: BunResponseWrapper) => { res.writeHead(202).end('done', () => calls.push('ended')); });
  adapter.get('/sent', (_req, res: BunResponseWrapper) => { res.writeHead(203).json({ sent: true }); });
  adapter.get('/after', (_req, res: BunResponseWrapper) => {
    res.end('after');
    res.on('finish', () => calls.push('after'));
  });
  const call = await serve((_req, _res, next) => next(), adapter);
  const written = await call('/written');
  expect([written.status, written.headers.get('x-written'), written.headers.has('x-skipped')]).toEqual([201, 'yes', false]);
  expect(await written.text()).toBe(chunk.repeat(20) + 'end');
  expect(drained).toBeGreaterThan(0);
  const ended = await call('/ended');
  expect([ended.status, await ended.text()]).toEqual([202, 'done']);
  const sent = await call('/sent');
  expect([sent.status, await sent.json()]).toEqual([203, { sent: true }]);
  await (await call('/after')).text();
  expect(calls).toEqual(['end', 'ended', 'after']);
});

test('static files answer ranges identically with and without a response hook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-ranges-'));
  try {
    await Bun.write(join(directory, 'file.txt'), 'abcdef');
    const clients = await Promise.all([false, true].map(hooked => {
      const adapter = new BunAdapter();
      const pending = serve((_req, res, next) => {
        if (hooked) res.end = res.end.bind(res);
        next();
      }, adapter);
      adapter.useStaticAssets(directory);
      return pending;
    }));
    const ranges = [undefined, 'bytes=1-3', 'bytes=-2', 'bytes=4-', 'bytes=2-99', 'bytes=-99', 'bytes=9-', 'bytes=-0',
      'bytes=3-1', 'bytes=0-1,3-4', 'items=1-2', 'bytes=-'];
    for (const range of ranges) {
      const [native, hooked] = await Promise.all(clients.map(async call => {
        const response = await call('/file.txt', { headers: range ? { range } : {} });
        return [range, response.status, response.headers.get('content-range'), response.headers.get('content-type'), await response.text()];
      }));
      expect(hooked).toEqual(native);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('repeated Set-Cookie fields are an array only behind a response hook', () => {
  const res = new BunResponseWrapper('GET').appendHeader('set-cookie', 'a=1').appendHeader('set-cookie', 'b=2');
  expect(res.getHeader('Set-Cookie')).toBe('a=1, b=2');
  res.writeHead = res.writeHead.bind(res);
  expect(res.getHeader('Set-Cookie') as unknown).toEqual(['a=1', 'b=2']);
});

test('a plain reply allocates no listener storage', async () => {
  let response: BunResponseWrapper | undefined;
  const call = await serve((_req, res, next) => { response = res; next(); });
  await (await call('/json')).text();
  expect(Object.keys(response!)).not.toContain('_events');
  expect(response!.listenerCount('finish')).toBe(0);
});

test('type() and redirect() accept Express shorthand', async () => {
  const type = (value: string) => new BunResponseWrapper('GET').type(value).getHeader('content-type');
  expect(type('json')).toBe('application/json;charset=utf-8');
  expect(type('text/yaml')).toBe('text/yaml;charset=utf-8');
  expect(type('text/html; charset=latin1')).toBe('text/html; charset=latin1');
  expect(type('application/javascript')).toBe('application/javascript');
  const response = await new BunResponseWrapper('GET').redirect('/next').result();
  expect([response.status, response.headers.get('location')]).toEqual([302, '/next']);
});

test('request path and connection are readable and can be replaced', () => {
  const req = new BunRequestWrapper(new Request('https://localhost/a/b?c=/d'));
  expect(req.path).toBe('/a/b');
  expect(req.connection).toBe(req.socket);
  expect(req.connection.encrypted).toBe(true);
  expect(new BunRequestWrapper(new Request('http://localhost')).socket.encrypted).toBe(false);
  req.path = '/other';
  Object.assign(req, { connection: { encrypted: false } });
  expect([req.path, req.connection.encrypted]).toEqual(['/other', false]);
});

test.each(['end', 'writeHead'] as const)('a replaced %s that always throws still answers with 500', async method => {
  const adapter = new BunAdapter({ drainTimeoutMs: 5_000 });
  const call = await serve((_req, res, next) => {
    res[method] = () => { throw new Error('replacement failed'); };
    next();
  }, adapter);
  for (const path of ['/json', '/error', '/missing']) {
    const response = await call(path, { signal: AbortSignal.timeout(1_000) });
    expect([path, response.status, await response.text()]).toEqual([path, 500, '']);
  }
  adapter.beginDrain();
  await adapter.waitForDispatches();
});

test('a failure after writeHead ends the response', async () => {
  const failures: Record<string, Handler> = {
    next: (_req, res, next) => { res.writeHead(202); next(new Error('failed')); },
    throw: (_req, res) => { res.writeHead(202); throw new Error('failed'); },
    reject: async (_req, res) => { res.writeHead(202); throw new Error('failed'); },
  };
  for (const [name, middleware] of Object.entries(failures)) {
    const call = await serve(middleware);
    const response = await call('/json', { signal: AbortSignal.timeout(1_000) });
    // Recent Nest 12 releases destroy an unfinished response instead of ending it.
    expect([name, [202, 500].includes(response.status), await response.text()]).toEqual([name, true, '']);
  }
});

test('a handler that fails after replying does not replace a reply that middleware is holding', async () => {
  const call = await serve((_req, res, next) => {
    const end = res.end;
    let ended = false;
    res.end = function (this: BunResponseWrapper, ...args: Parameters<typeof end>) {
      if (ended) return this;
      ended = true;
      this.writeHead(this.statusCode);
      setTimeout(() => end.apply(this, args), 30);
      return this;
    } as typeof end;
    next();
  });
  const response = await call('/reply-then-throw', { signal: AbortSignal.timeout(1_000) });
  expect([response.status, await response.text()]).toEqual([200, 'saved']);
});

test('a handler can finish a response whose head middleware wrote', async () => {
  const call = await serve((_req, res, next) => { res.writeHead(202, { 'x-early': 'yes' }); next(); });
  const response = await call('/blob', { signal: AbortSignal.timeout(1_000) });
  expect([response.status, response.headers.get('x-early'), await response.text()]).toEqual([202, 'yes', 'blob body']);
});

test('prepended listeners and late end callbacks run', async () => {
  const seen: string[] = [];
  const res = new BunResponseWrapper('GET');
  res.prependListener('finish', () => seen.push('finish'));
  res.prependOnceListener('close', () => seen.push('close'));
  res.end('x');
  await Bun.sleep(1);
  res.end(() => seen.push('late'));
  await Bun.sleep(1);
  expect(seen).toEqual(['finish', 'close', 'late']);
});

test('raw writeHead accepts a status message', async () => {
  const res = new BunResponseWrapper('GET');
  res.raw.writeHead(201, 'Created', { 'x-kind': 'raw' });
  res.raw.end('body');
  const response = await res.result();
  expect([response.status, [...response.headers], await response.text()]).toEqual([201, [['x-kind', 'raw']], 'body']);
});
