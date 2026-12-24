import { expect, test } from 'bun:test';
import { Controller, Get, HttpException, Module, Req, Session, Sse, StreamableFile } from '@nestjs/common';
import type { NestApplicationOptions } from '@nestjs/common';
import session from 'express-session';
import type { SessionOptions } from 'express-session';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { of } from 'rxjs';
import { BunAdapter } from '../../../src/http/index.js';
import type { BunRequestWrapper, BunResponseWrapper } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';
import { cookieHeader } from './client.js';

const { create } = httpApps();

type Visits = session.Session & Partial<{ visits: number }>;
type SessionRequest = BunRequestWrapper & { session: Visits; sessionID: string };

@Controller()
class Sessions {
  @Get('visit')
  visit(@Session() state: Visits) {
    state.visits = (state.visits ?? 0) + 1;
    return { visits: state.visits };
  }

  @Get('peek')
  peek(@Session() state: Visits) { return { visits: state.visits ?? 0 }; }

  @Get('text')
  text(@Session() state: Visits) { state.visits = 1; return 'plain'; }

  @Get('regenerate')
  async regenerate(@Req() req: SessionRequest) {
    const before = req.sessionID;
    await new Promise<void>((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
    req.session.visits = 100;
    return { changed: before !== req.sessionID };
  }

  @Get('destroy')
  async destroy(@Req() req: SessionRequest) {
    await new Promise<void>((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
    return { destroyed: true };
  }

  @Get('failure')
  failure(@Session() state: Visits) { state.visits = 1; throw new HttpException('teapot', 418); }

  @Get('file')
  file(@Session() state: Visits) {
    state.visits = 1;
    return new StreamableFile(Readable.from([Buffer.from('file '), Buffer.from('contents')]), { type: 'text/plain' });
  }

  @Sse('events')
  events(@Session() state: Visits) { state.visits = 1; return of({ data: 'one' }, { data: 'two' }); }
}

@Module({ controllers: [Sessions] })
class SessionModule {}

async function start(options: Partial<SessionOptions> = {}, adapter = new BunAdapter(), nest?: NestApplicationOptions) {
  const app = await create(SessionModule, adapter, nest);
  app.use(session({ secret: 'disposable-test-secret', resave: false, saveUninitialized: false, ...options }));
  return app;
}

test('a session cookie is set once and the session persists', async () => {
  const call = await listen(await start());
  expect((await call('/peek')).headers.getSetCookie()).toEqual([]);
  const first = await call('/visit');
  expect(first.headers.get('content-type')).toContain('application/json');
  expect(await first.json()).toEqual({ visits: 1 });
  expect(first.headers.getSetCookie()).toHaveLength(1);
  expect(first.headers.getSetCookie()[0]).toMatch(/^connect\.sid=s%3A.+; Path=\/; HttpOnly$/);
  const cookie = cookieHeader(first);
  const second = await call('/visit', { headers: { cookie } });
  expect(await second.json()).toEqual({ visits: 2 });
  expect(second.headers.getSetCookie()).toEqual([]);
  expect(await (await call('/peek', { headers: { cookie } })).json()).toEqual({ visits: 2 });
  expect(await (await call('/peek', { headers: { cookie: cookie + 'tampered' } })).json()).toEqual({ visits: 0 });
});

test('regenerate replaces the session and destroy removes it', async () => {
  const call = await listen(await start());
  const old = cookieHeader(await call('/visit'));
  const regenerated = await call('/regenerate', { headers: { cookie: old } });
  expect(await regenerated.json()).toEqual({ changed: true });
  const cookie = cookieHeader(regenerated);
  expect(cookie).not.toBe(old);
  expect(await (await call('/peek', { headers: { cookie: old } })).json()).toEqual({ visits: 0 });
  expect(await (await call('/peek', { headers: { cookie } })).json()).toEqual({ visits: 100 });
  expect(await (await call('/destroy', { headers: { cookie } })).json()).toEqual({ destroyed: true });
  expect(await (await call('/peek', { headers: { cookie } })).json()).toEqual({ visits: 0 });
});

test('every response kind carries the session cookie', async () => {
  const call = await listen(await start());
  const bodies: Record<string, string> = {
    '/text': 'plain', '/file': 'file contents', '/events': '\nid: 1\ndata: one\n\nid: 2\ndata: two\n\n',
  };
  for (const [path, body] of Object.entries(bodies)) {
    const response = await call(path);
    expect([path, response.status, response.headers.getSetCookie().length]).toEqual([path, 200, 1]);
    expect(await response.text()).toBe(body);
    expect(await (await call('/peek', { headers: { cookie: cookieHeader(response) } })).json()).toEqual({ visits: 1 });
  }
  const failure = await call('/failure');
  expect(failure.status).toBe(418);
  expect(await failure.json()).toMatchObject({ message: 'teapot' });
  expect(failure.headers.getSetCookie()).toHaveLength(1);
});

test('the client sees the response end only after the store has saved the session', async () => {
  class SlowStore extends session.MemoryStore {
    saved = 0;
    override set(id: string, state: session.SessionData, done?: (error?: unknown) => void) {
      super.set(id, state, error => setTimeout(() => { this.saved++; done?.(error); }, 30));
    }
  }
  const store = new SlowStore();
  const call = await listen(await start({ store }));
  await (await call('/visit')).text();
  expect(store.saved).toBe(1);
});

test('other cookies on the same response stay separate fields', async () => {
  const app = await start();
  app.use((_req: BunRequestWrapper, res: BunResponseWrapper, next: () => void) => {
    res.appendHeader('set-cookie', 'a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT').appendHeader('set-cookie', 'b=2');
    next();
  });
  const cookies = (await (await listen(app))('/visit')).headers.getSetCookie();
  expect(cookies.slice(0, 2)).toEqual(['a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT', 'b=2']);
  expect(cookies).toHaveLength(3);
  expect(cookies[2]).toStartWith('connect.sid=');
});

test('a secure cookie is sent on a TLS listener and withheld on plain HTTP', async () => {
  const plain = await listen(await start({ cookie: { secure: true } }));
  expect((await plain('/visit')).headers.getSetCookie()).toEqual([]);
  const directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-tls-'));
  try {
    const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
    const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stderr: 'ignore' });
    expect(made.exitCode).toBe(0);
    const httpsOptions = { key: await Bun.file(key).text(), cert: await Bun.file(cert).text() };
    const call = await listen(await start({ cookie: { secure: true } }, undefined, { httpsOptions }));
    const secure = await call('/visit', { tls: { rejectUnauthorized: false } } as BunFetchRequestInit);
    expect(secure.headers.getSetCookie()[0]).toContain('; Secure');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('static files behind a session keep byte ranges', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-static-'));
  try {
    await Bun.write(join(directory, 'file.txt'), 'abcdef');
    const adapter = new BunAdapter();
    const app = await start({ saveUninitialized: true }, adapter);
    adapter.useStaticAssets(directory, { prefix: '/public' });
    const call = await listen(app);
    const get = (range?: string) => call('/public/file.txt', { headers: range ? { range } : {} });
    const full = await get();
    expect(full.headers.getSetCookie()).toHaveLength(1);
    expect(await full.text()).toBe('abcdef');
    const range = await get('bytes=1-3');
    expect([range.status, range.headers.get('content-range'), await range.text()]).toEqual([206, 'bytes 1-3/6', 'bcd']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
