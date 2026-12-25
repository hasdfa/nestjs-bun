import 'reflect-metadata';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { NestFactory } from '@nestjs/core';
import type { AbstractHttpAdapter } from '@nestjs/core';
import type { INestApplication, ValidationPipe, WebSocketAdapter } from '@nestjs/common';
import { Input, Fixture, chainMiddleware, pipe } from './fixture.js';
import type { Store } from './fixture.js';
import { scenarios, sqlQuery, redisKey, redisValue, jsonBody, textBody } from './scenarios.js';
import type { Scenario, WsMode } from './scenarios.js';

const [runtime, adapterName, scenarioName, driver] = process.argv.slice(2);
const scenario = scenarioName as Scenario;
const host = '127.0.0.1';

const vendors: Record<string, { folder: string; package: string }> = {
  tsgonest: { folder: 'tsgonest', package: '@tsgonest/platform-bun' },
  nathapp: { folder: 'nathapp', package: '@nathapp/nestjs-platform-bun' },
  zaki: { folder: 'zaki', package: 'nestjs-platform-bun' },
};

function vendor(name: string, subpath?: ''): Promise<{ BunAdapter: new () => AbstractHttpAdapter }>;
function vendor(name: string, subpath: '/websockets'): Promise<{
  BunWsAdapter: new (app: INestApplication, options: { perMessageDeflate: boolean }) => WebSocketAdapter;
}>;
function vendor(name: string, subpath = ''): Promise<unknown> {
  const entry = vendors[name];
  const resolve = createRequire(new URL(`../prior-art/${entry.folder}/package.json`, import.meta.url)).resolve;
  return import(pathToFileURL(resolve(entry.package + subpath)).href);
}

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function storeFor(): Promise<Store> {
  const store: Store = {
    async sql() { throw new Error('No SQL driver configured'); },
    async redis() { throw new Error('No Redis driver configured'); },
    async close() {},
  };
  if (scenario === 'sql') {
    const url = requireEnv('PLATFORM_BUN_TEST_POSTGRES');
    type Row = { value: number };
    if (driver === 'bun-sql') {
      const pool = new Bun.SQL({ url, max: 10, prepare: false });
      store.sql = async () => (await pool.unsafe<Row[]>(sqlQuery, [7]))[0].value;
      store.close = () => pool.close();
    } else if (driver === 'pg') {
      const { Pool } = await import('pg');
      const pool = new Pool({ connectionString: url, max: 10 });
      store.sql = async () => (await pool.query<Row>(sqlQuery, [7])).rows[0].value;
      store.close = () => pool.end();
    } else if (driver === 'postgres') {
      const { default: postgres } = await import('postgres');
      const pool = postgres(url, { max: 10, prepare: false });
      store.sql = async () => (await pool.unsafe<Row[]>(sqlQuery, [7]))[0].value;
      store.close = () => pool.end();
    }
  } else if (scenario === 'redis') {
    const url = requireEnv('PLATFORM_BUN_TEST_REDIS');
    if (driver === 'bun-redis') {
      const client = new Bun.RedisClient(url, { enableAutoPipelining: false });
      await client.set(redisKey, redisValue);
      store.redis = () => client.get(redisKey);
      store.close = async () => client.close();
    } else if (driver === 'ioredis') {
      const { Redis } = await import('ioredis');
      const client = new Redis(url, { enableAutoPipelining: false });
      await client.set(redisKey, redisValue);
      store.redis = () => client.get(redisKey);
      store.close = async () => { await client.quit(); };
    }
  }
  return store;
}

async function rawReply(url: URL, parseBody: () => Promise<unknown>) {
  switch (scenario) {
    case 'text': return textBody;
    case 'json': return jsonBody;
    case 'params': return { id: url.pathname.split('/')[2], q: url.searchParams.get('q') };
    case 'post': return await parseBody();
    case 'validated': return await pipe.transform(await parseBody(), { type: 'body', metatype: Input });
    case 'chain': {
      const req: { benchmark?: boolean } = {};
      chainMiddleware(req, { setHeader() {} }, () => {});
      if (!req.benchmark) throw new Error('Benchmark middleware did not run');
      return { ...jsonBody, intercepted: true };
    }
    default: throw new Error(`Unsupported raw scenario ${scenario}`);
  }
}

function ready(url: string, close: () => Promise<unknown>) {
  process.once('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
  console.log('BENCH_READY ' + url);
}

async function raw() {
  const textHeaders = { 'content-type': 'text/plain; charset=utf-8' };
  const headers: Record<string, string> = { 'content-type': scenarios[scenario].type + '; charset=utf-8' };
  if (scenario === 'chain') headers['x-benchmark'] = 'middleware';
  const status = scenarios[scenario].status;
  const encode = (body: unknown) => typeof body === 'string' ? body : JSON.stringify(body);
  if (runtime === 'Bun') {
    const server = Bun.serve({
      port: 0, hostname: host, development: false,
      ...(scenario === 'text' ? { fetch: () => new Response(textBody, { status, headers }) } : {
        async fetch(req: Request) {
          const url = new URL(req.url);
          if (url.pathname === '/text') return new Response(textBody, { headers: textHeaders });
          return new Response(encode(await rawReply(url, () => req.json())), { status, headers });
        },
      }),
    });
    ready(String(server.url), () => server.stop(true));
    return;
  }
  const server = createServer((req, res) => {
    const reply = (body: string) => res.writeHead(status, headers).end(body);
    if (scenario === 'text') {
      reply(textBody);
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/text') {
      res.writeHead(200, textHeaders).end(textBody);
      return;
    }
    void rawReply(url, async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return JSON.parse(Buffer.concat(chunks).toString());
    }).then(body => reply(encode(body)), () => { res.writeHead(500).end(); });
  });
  await new Promise<void>(resolve => server.listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Raw Node listener did not bind TCP');
  ready(`http://${host}:${address.port}`, () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
}

async function nest() {
  let adapter: AbstractHttpAdapter;
  let wsMode: WsMode | undefined;
  let setupWs: ((app: INestApplication) => void) | undefined;
  const parserDisabled = adapterName === 'nestjs-bun/no-parser' || adapterName === 'native-routes';
  if (adapterName === 'nestjs-bun' || adapterName === 'nestjs-bun/validation' || adapterName === 'npm' || parserDisabled) {
    const moduleUrl = adapterName === 'native-routes'
      ? pathToFileURL(requireEnv('PLATFORM_BUN_NATIVE_DIST') + '/http/index.js').href
      : new URL(adapterName === 'npm' ? '../../.tmp/package/dist/http/index.js' : '../../dist/http/index.js', import.meta.url).href;
    const { BunAdapter }: { BunAdapter: new (options: { serve: { development: boolean } }) => AbstractHttpAdapter }
      = await import(moduleUrl);
    adapter = new BunAdapter({ serve: { development: false } });
    if (adapterName === 'nestjs-bun/validation') {
      const { BunValidationPipe }: { BunValidationPipe: typeof ValidationPipe } =
        await import(new URL('../../dist/validation/index.js', import.meta.url).href);
      const fast = new BunValidationPipe({ whitelist: true });
      pipe.transform = (value, metadata) => fast.transform(value, metadata);
    }
    if (scenario === 'ws') {
      const { BunWsAdapter }: { BunWsAdapter: new (app: INestApplication) => WebSocketAdapter } =
        await import(new URL('../../dist/ws/index.js', import.meta.url).href);
      wsMode = 'native';
      setupWs = app => app.useWebSocketAdapter(new BunWsAdapter(app));
    }
  } else if (adapterName in vendors) {
    const { BunAdapter } = await vendor(adapterName);
    adapter = new BunAdapter();
    if (scenario === 'ws') {
      const { BunWsAdapter } = await vendor(adapterName, '/websockets');
      wsMode = 'native';
      setupWs = app => app.useWebSocketAdapter(new BunWsAdapter(app, { perMessageDeflate: false }));
    }
  } else if (adapterName === 'Fastify') {
    const { FastifyAdapter } = await import('@nestjs/platform-fastify');
    adapter = new FastifyAdapter();
  } else if (adapterName === 'platform-node') {
    const { NodeAdapter } = await import('@nestjs/platform-node');
    adapter = new NodeAdapter();
  } else {
    const { ExpressAdapter } = await import('@nestjs/platform-express');
    adapter = new ExpressAdapter();
    if (adapterName === 'platform-ws') {
      const { WsAdapter } = await import('@nestjs/platform-ws');
      wsMode = 'loop';
      setupWs = app => app.useWebSocketAdapter(new WsAdapter(app));
    } else if (adapterName === 'Socket.IO') {
      const { IoAdapter } = await import('@nestjs/platform-socket.io');
      wsMode = 'socket.io';
      setupWs = app => app.useWebSocketAdapter(new IoAdapter(app));
    }
  }

  const store = await storeFor();
  try {
    const app = await NestFactory.create(Fixture.register(store, wsMode), adapter, {
      ...(parserDisabled ? { bodyParser: false } : {}),
      logger: false, abortOnError: false, forceCloseConnections: true,
    });
    setupWs?.(app);
    if (scenario === 'chain') app.use('/chain', chainMiddleware);
    await app.listen(0, host);
    ready(await app.getUrl(), async () => {
      await app.close();
      await store.close();
    });
  } catch (error) {
    await store.close();
    throw error;
  }
}

try {
  if (adapterName === 'raw') await raw();
  else await nest();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
