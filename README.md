# nestjs-bun

Native Bun HTTP and WebSocket adapters for NestJS 12, plus modules for Bun SQL, Redis, and cron.

| Requirement | Supported |
| --- | --- |
| Runtime | Bun 1.4.3 and later |
| NestJS | 12.6 and later in the 12.x series |
| Module system | ESM with TypeScript declarations |
| HTTP transport | Bun.serve, including TLS and Unix sockets |
| Optional dependencies | `@nestjs/websockets` for `./ws`, `@nestjs/microservices` for `./microservices` |

## HTTP

```sh
bun add nestjs-bun @nestjs/common@^12.6 @nestjs/core@^12.6 reflect-metadata rxjs
```

For TypeScript, install `@types/bun` for the package's Bun type declarations. Enable `experimentalDecorators` and `emitDecoratorMetadata` in `tsconfig.json` and set `"type": "module"` in `package.json`.

```ts
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';

@Controller()
class HealthController {
  @Get('health')
  check() { return { ok: true }; }
}

@Module({ controllers: [HealthController] })
class AppModule {}

const adapter = new BunAdapter({ serve: { maxRequestBodySize: 8 * 1024 * 1024 } });
const app = await NestFactory.create(AppModule, adapter);
await app.listen(3000);
```

Use `@Req() req: BunRequestWrapper` to access the WHATWG request at `req.native`. The built-in parser reads JSON, URL-encoded bodies, and text, with a default limit of 1 MiB per type. Set `{ rawBody: true }` in the Nest application options to retain parsed body bytes as a Buffer. Use `req.native.formData()` for multipart requests. To set a 64 KiB JSON limit without retaining the raw body, call `adapter.useBodyParser('json', false, { limit: 65536 })`.

Use `@Res() res: BunResponseWrapper` for a manual reply. Its `raw` property is a Node Writable for piping streams. Nest's `@Sse()`, `StreamableFile`, and controller-returned web `Response` work through the usual Nest APIs.

`adapter.useStaticAssets('./public', { prefix: '/assets' })` registers a static-file middleware at its call position. It ignores dotfiles and supports byte ranges and ETags. `app.enableCors(options)` registers a CORS middleware. Register both before `app.init()` or `app.listen()`.

Set TLS through `new BunAdapter({ serve: { tls: { key, cert } } })` or Nest's `httpsOptions`. The latter accepts `key`, `cert`, `ca`, and `passphrase`. The server returned by `adapter.getHttpServer()` exposes the live Bun server at `.bun`.

The adapter passes the experimental `http2` and `http3` options through to Bun.serve. The test suite covers HTTP/1.

## WebSocket gateways

```sh
bun add @nestjs/websockets@^12.6
```

```ts
import { ConnectedSocket, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { BunWsAdapter, BunWsClient, BunWsServer } from 'nestjs-bun/ws';

@WebSocketGateway({ path: '/events' })
class EventsGateway {
  @WebSocketServer() server!: BunWsServer;

  @SubscribeMessage('join')
  join(@ConnectedSocket() client: BunWsClient) {
    client.subscribe('updates');
    return { event: 'joined', data: client.subscriptions };
  }

  announce(message: string) {
    this.server.publish('updates', JSON.stringify({ event: 'update', data: message }));
  }
}

// Include EventsGateway in the module's providers.
// Call before app.init() or app.listen().
app.useWebSocketAdapter(new BunWsAdapter(app));
```

Clients send `{"event":"join","data":null}`. Each non-null handler emission is JSON-serialized as returned. A gateway without its own port shares the HTTP listener. Gateways on the same port and path share a server. Topics are scoped by gateway server and process. The wrapper supports `client.subscribe`, `client.unsubscribe`, `client.publish`, `server.publish`, and `server.subscriberCount`.

Configure listener-wide `maxPayloadLength`, `backpressureLimit`, and `idleTimeout` in the second argument to `new BunWsAdapter(app, options)`. The default maximum payload is 1 MiB. The backpressure and idle limits use Bun's defaults and compression is disabled. Clients observe close code 1006 for oversized messages on Bun 1.4.3 and 1009 starting with Bun 1.4.4.

Gateway options support `path` and `perMessageDeflate: false`. Namespace and handshake hooks such as `verifyClient` and `allowRequest` are unsupported. For handshake-time authorization or origin checks, configure a trusted reverse proxy or choose a WebSocket adapter with handshake hooks.

## SQL pools and PostgreSQL notifications

```ts
import { Injectable, Module } from '@nestjs/common';
import { BunSqlModule, InjectSql, OnPgNotify } from 'nestjs-bun/sql';

@Injectable()
class Inventory {
  constructor(@InjectSql('inventory') private readonly sql: Bun.SQL) {}

  find(id: number) {
    return this.sql`select * from inventory where id = ${id}`;
  }

  @OnPgNotify('inventory_changed', { connection: 'inventory' })
  onChange(payload: string) {
    console.log(payload);
  }
}

@Module({
  imports: [BunSqlModule.forRoot({ name: 'inventory', url: Bun.env.DATABASE_URL })],
  providers: [Inventory],
})
class InventoryModule {}
```

The options are passed to `new Bun.SQL()`, including `{ adapter: 'sqlite', filename: ':memory:' }`. Use `sql.begin(tx => …)` for transactions. `forRootAsync({ name, imports, inject, useFactory })` accepts a synchronous or asynchronous configuration factory. Notifications are subscribed during bootstrap and require a PostgreSQL pool. Connections and notification subscriptions are closed on application shutdown.

## Redis

```ts
import { Injectable, Module } from '@nestjs/common';
import { BunRedisModule, InjectRedis, RedisPubSub } from 'nestjs-bun/redis';

@Injectable()
class Cache {
  constructor(@InjectRedis() private readonly redis: Bun.RedisClient, private readonly pubSub: RedisPubSub) {}

  get(key: string) { return this.redis.get(key); }
  subscribe() { return this.pubSub.subscribe('updates', message => console.log(message)); }
}

@Module({
  imports: [BunRedisModule.forRoot({ url: Bun.env.REDIS_URL })],
  providers: [Cache],
})
class CacheModule {}
```

`await pubSub.subscribe(channel, handler)` returns an async unsubscribe function. `pubSub.publish(channel, message)` publishes through the primary connection. Named clients use `@InjectRedis(name)` and `@InjectRedisPubSub(name)`. Both `forRoot` and `forRootAsync` accept `{ url, options }` as connection configuration.

## Redis transport

```sh
bun add @nestjs/microservices@^12.6
```

```ts
import { NestFactory } from '@nestjs/core';
import { BunRedisClient, BunRedisServer } from 'nestjs-bun/microservices';

const config = { url: Bun.env.REDIS_URL };
const service = await NestFactory.createMicroservice(AppModule, { strategy: new BunRedisServer(config) });
await service.listen();

const client = new BunRedisClient(config);
await client.connect();
// Use client.send(pattern, data) or client.emit(pattern, data).
await client.close();
await service.close();
```

The transport exchanges requests, streaming replies, events, and packet metadata with the stock Nest Redis transport. It uses exact patterns.

## Cron

```ts
import { Injectable, Module } from '@nestjs/common';
import { BunCronModule, Cron } from 'nestjs-bun/cron';

@Injectable()
class Tasks {
  @Cron('0 * * * *', { tz: 'Europe/Berlin' })
  hourly() { console.log('hourly job'); }
}

@Module({ imports: [BunCronModule], providers: [Tasks] })
class JobsModule {}
```

Jobs use Bun's in-process scheduler, register at bootstrap, and stop on application shutdown.

## Dispatcher tests

```ts
import { inject } from 'nestjs-bun/testing';

const response = await inject(app, new Request('http://localhost/health'));
console.log(await response.json());
```

`inject()` initializes the app and calls the adapter directly. Use a listener test for transport behavior such as peer IP, upgrades, idle timeouts, TLS, and the listener-level body limit.

## Bun APIs in Nest providers

```ts
const passwordHash = await Bun.password.hash(password);
const matches = await Bun.password.verify(candidate, passwordHash);

const csrfToken = Bun.CSRF.generate(csrfSecret);
const valid = Bun.CSRF.verify(csrfToken, { secret: csrfSecret });

await Bun.s3.write('reports/summary.json', JSON.stringify(summary));
```

## Compatibility limits

The request and response wrappers support connect-style middleware that uses headers and basic reply helpers. Helmet and cookie-parser are covered by integration tests. Middleware requiring Node request streams or response finish events, including multer, compression, passport sessions, and Swagger UI's Express integration, needs a different adapter.

The release uses an ordered router inside one `Bun.serve` fetch handler. Node and Nest 10/11, view engines, Socket.IO, WebSocket acknowledgments, wildcard Redis patterns, Redis Cluster/Sentinel, and multipart streaming to disk are outside the 0.1 scope.

## Benchmarks

With Nest's default body parser enabled, `nestjs-bun` served a median 27,633 text requests/s, 24,468 JSON requests/s, and 23,025 params-and-query requests/s. The median paired throughput ratios against Fastify on Node 24 were 2.395×, 2.211×, and 2.079×. Native WebSocket fan-out delivered 82,170 messages/s, 1.031× Zaki's native adapter and 0.992× the platform-ws loop on Bun.

Throughput ranged from 0.488× to 0.730× raw `Bun.serve` across the six HTTP workloads. Against `@tsgonest/platform-bun@0.19.0`, the paired ratios were 0.894× for text, 0.858× for JSON, 0.868× for params and query, 0.886× for POST, 0.916× for POST with ValidationPipe, and 0.914× for the middleware, guard, and interceptor chain. `nestjs-bun` also trailed `nestjs-platform-bun@0.1.0` on text (0.952×), JSON (0.875×), and the chain (0.924×).

Measurements ran over loopback on a single shared VPS with two CPUs allotted to the server. WebSocket fan-out used stop-and-wait publication to 1,000 subscribers. The native HTTP routes experiment compared parser-disabled builds and gained 2.8% on text, 6.4% on JSON, and 2.1% on params and query. The roadmap requires a 10% gain on all three workloads. [Full results and reproduction commands](BENCHMARKS.md)

## Roadmap

Future work includes cross-process WebSocket topics through Redis, native CookieMap access, S3 and cache modules, WebSocket acknowledgments, streaming multipart uploads, views, Socket.IO, and a Nest 11 build.
