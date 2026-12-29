# Moving from Express or Fastify on Node.js

This guide moves an existing NestJS application from `@nestjs/platform-express` or `@nestjs/platform-fastify` on Node.js to `nestjs-bun` on Bun. To upgrade nestjs-bun itself from 0.3, see [MIGRATION.md](MIGRATION.md).

Every difference below was observed by running the same application on the old and the new platform. The runs used Nest 12.7.6 and 11.2.15, Express 5, Fastify 5, Node 24.21 and Bun 1.5.0. Where the two Nest majors differ, the text says so.

## Check before you start

These stop a move today.

- **The process must run on Bun.** Bun 1.4.3 or later and Nest `^11.0.1` or `^12.6.0` are required. On Node, `new BunAdapter()` throws `BunAdapter requires the Bun runtime`. `nest start` runs Node, so it fails the same way.
- **GraphQL subscriptions do not work.** Queries and mutations work through a small driver subclass. See [GraphQL](#graphql). `@nestjs/mercurius` refuses to start with `No support for current HttpAdapter: bun`.
- **Middleware that reads the Node request stream does not work.** This includes `express.json()`, multer and its storage engines, and proxy middleware. `http-proxy-middleware` answers 500 and then ends the process. See [Express middleware](#express-middleware).
- **Fastify plugins, hooks, decorators and route options do not carry over.** Each needs a Nest or connect-style replacement. See [Fastify hooks, plugins and decorators](#fastify-hooks-plugins-and-decorators).
- **Socket.IO long polling is not served on the HTTP port.** Use WebSocket-only clients, or give Socket.IO its own port. See [From platform-socket.io](#from-platform-socketio).
- **`@nestjs/serve-static` serves files but its HTML fallback answers 500.** Use the adapter's static assets and the fallback in [ROUTING.md](ROUTING.md#static-cache-policy-and-html-fallback).

These need code changes but do not block a move.

- Express response helpers such as `res.sendFile()`, `res.cookie()` and `res.render()` are not on the response wrapper. See [Request and response objects](#request-and-response-objects).
- Express matches routes without regard to case. nestjs-bun, like Fastify, is case sensitive.
- Express adds an `ETag` to replies with a body and answers `If-None-Match` with 304. nestjs-bun does this for static files only.
- Supertest cannot take `app.getHttpServer()`. See [Testing](#testing).

Middleware that works unchanged includes helmet, cookie-parser, compression, express-session, passport with sessions, morgan and nestjs-pino. Swagger UI through `@nestjs/swagger` and `@nestjs/throttler` also work.

### Library compatibility

Each row was tested in an application on `BunAdapter` with Bun 1.5.0, Nest 11.2.15 and 12.7.6, and real PostgreSQL 18 and Redis 7 where the library needs them. The versions are the same for both majors unless a row says otherwise.

| Library and tested version | Nest | Result | What to do |
| --- | --- | --- | --- |
| `@nestjs/terminus` 12.2.1 | 11, 12 | Works. Healthy checks answer 200, failing checks 503 with details. TypeORM and custom Redis indicators work. | `gracefulShutdownTimeoutMs` keeps other routes open while checks answer 503. On Nest 12, `drainTimeoutMs` refuses every route with a 503 from the start of that wait. Leave it unset if a load balancer needs the wait. |
| OpenTelemetry: `sdk-node` 0.303.0, `instrumentation-http` 0.303.0, `instrumentation-undici` 0.37.0 | 11, 12 | Partial. Outgoing `fetch()` and `node:http` calls loaded with `require()` get client spans and send `traceparent`. Context survives `await`. Incoming requests get no server span. | Create server spans with `wrapDispatch`, as shown below. |
| `@opentelemetry/instrumentation-nestjs-core` 0.74.0 | 11 | Controller and handler spans work, with `http.route`. | Load the SDK with `bun --preload ./telemetry.ts src/main.ts`. |
| `@opentelemetry/instrumentation-nestjs-core` 0.74.0 | 12 | No spans. Nest 12 is ESM and is not patched on Bun. | Use the interceptor below. |
| `@nestjs/bullmq` 12.1.0, `bullmq` 6.9.1, `ioredis` 6.2.0 | 11, 12 | Works: enqueue, process, retry. `app.close()` waits for the active job and closes the connections. | Nothing. |
| The same with `Bun.RedisClient` | 11, 12 | Works through BullMQ's wrapper. An unwrapped client is mistaken for options, which default to `127.0.0.1:6379`. | Pass `createBunRedisClient(client)` from `bullmq` as the connection. Call its `quit()` after `app.close()`. To reuse the settings of `BunRedisModule`, inject `getRedisToken()` into the factory and wrap `await client.duplicate()`. Do not wrap the module's own client, because BullMQ treats its shutdown as a lost connection. |
| Prisma 8.0.1 (`@prisma/orm-postgres`) | 11, 12 | Works: CRUD, rollback, shutdown. `prisma contract emit` and `prisma db init` run on Bun. | Call `close()` in `onApplicationShutdown`. |
| Prisma 7.10.1 (`@prisma/client`, `@prisma/adapter-pg`) | 11, 12 | Works: CRUD, rollback, shutdown. `prisma generate` runs on Bun. | Set `runtime = "bun"` in the generator. Call `$disconnect()` in `onApplicationShutdown`. |
| `drizzle-orm` 0.45.4 with `bun-sql` | 11, 12 | Works: CRUD, relational queries, savepoints, migrations, shutdown. JSON columns and string timestamps need care. | Pass the client from `BunSqlModule` to `drizzle({ client })`. The module closes it. Read [Drizzle on Bun SQL](#drizzle-on-bun-sql) first. |
| `drizzle-orm` 0.45.4 with `node-postgres` (`pg` 8.23.1) | 11, 12 | Works: CRUD, rollback, shutdown. | Call `pool.end()` in `onApplicationShutdown`. |
| `@nestjs/typeorm` 12.0.4, `typeorm` 1.1.4, `pg` 8.23.1 | 11, 12 | Works: CRUD, rollback, shutdown. | Nothing. |
| `@nestjs/config` 12.1.2 | 11, 12 | Works. Bun loads `.env` before Nest starts, so its values win over a custom `envFilePath`. | Start with `bun --no-env-file` when you use a custom `envFilePath` beside a `.env`. |
| `@nestjs/schedule` 12.0.5 | 11, 12 | Works. Jobs stop on `app.close()`, which waits for a cron job with `waitForCompletion`. | Nothing. |
| `@nestjs/event-emitter` 12.0.4 | 11, 12 | Works. | Nothing. |
| `@nestjs/cqrs` 12.2.0 | 12 | Works: commands, queries, events, sagas. | Nothing. |
| `@nestjs/cqrs` 11.0.3 | 11 | Works. Version 12 does not accept Nest 11. | Stay on version 11 until you move to Nest 12. |
| `@nestjs/cache-manager` 12.0.6, `cache-manager` 7.2.12, `keyv` 6.2.0, `@keyv/redis` 6.2.0 | 11, 12 | Works in memory and with Redis. `CacheInterceptor` sets `X-Cache` and skips POST, files and event streams. | Nothing. |

In every database row, a request that is running a query when `app.close()` starts still gets its reply before the pool closes.

This traces incoming requests with public API only. The server span ends when the response is ready, before a streamed body is sent.

```ts
// src/tracing.ts
import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { SpanKind, SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import type { BunAdapterOptions, BunRequestWrapper } from 'nestjs-bun';
import { finalize } from 'rxjs';

const tracer = trace.getTracer('app');
const headers = { keys: (carrier: Headers) => [...carrier.keys()], get: (carrier: Headers, key: string) => carrier.get(key) ?? undefined };

const requests = new WeakMap<Request, BunRequestWrapper>();

/** Middleware that lets the server span read the matched route. */
export function trackRoute(req: BunRequestWrapper, _res: unknown, next: () => void) {
  requests.set(req.native, req);
  next();
}

/** Starts a server span per request. It ends when the response is ready, before a streamed body is sent. */
export const traceRequests: BunAdapterOptions['wrapDispatch'] = next => (request, server) => {
  const parent = propagation.extract(context.active(), request.headers, headers);
  const attributes = { 'http.request.method': request.method, 'url.path': URL.parse(request.url)?.pathname };
  return tracer.startActiveSpan(request.method, { kind: SpanKind.SERVER, attributes }, parent, async span => {
    try {
      const response = await next(request, server);
      span.setAttribute('http.response.status_code', response.status);
      const route = requests.get(request)?.route?.path;
      if (route) span.setAttribute('http.route', route).updateName(`${request.method} ${route}`);
      if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      return response;
    } finally {
      span.end();
    }
  });
};

/** Starts a span per controller call. Nest 12 needs it because its ES modules cannot be patched on Bun. */
@Injectable()
export class ControllerSpans implements NestInterceptor {
  intercept(execution: ExecutionContext, next: CallHandler) {
    const span = tracer.startSpan(`${execution.getClass().name}.${execution.getHandler().name}`);
    return context.with(trace.setSpan(context.active(), span), () => next.handle()).pipe(finalize(() => span.end()));
  }
}
```

Pass `new BunAdapter({ wrapDispatch: traceRequests })` to `NestFactory.create`, then call `app.use(trackRoute)` before `app.listen()`. On Nest 12, also register `ControllerSpans` as an `APP_INTERCEPTOR`.

### Drizzle on Bun SQL

Inject the module's pool into a factory:

```ts
import { drizzle } from 'drizzle-orm/bun-sql';
import { getSqlToken } from 'nestjs-bun/sql';

export const DRIZZLE = Symbol('drizzle');
export const drizzleProvider = {
  provide: DRIZZLE,
  inject: [getSqlToken()],
  useFactory: (client: Bun.SQL) => drizzle({ client, schema }),
};
```

The `bun-sql` driver of `drizzle-orm` 0.45.4 differs from `node-postgres` in these ways:

- **`json()` and `jsonb()` columns store a JSON string instead of the JSON value.** Drizzle reads it back correctly, but SQL operators such as `meta->>'key'` return `NULL`, and other clients see a string. Use the column below.
- **`timestamp({ withTimezone: true, mode: 'string' })` returns the wrong offset** unless the process runs in UTC. Use the default `Date` mode or set `TZ=UTC`.
- **The SQLSTATE of a database error is in `error.cause.errno`,** where `pg` has it in `error.cause.code`. A check such as `code === '23505'` stops matching.
- **`db.execute()` returns the rows as an array** with a `count`, without `rows` and `rowCount`.

```ts
import { sql } from 'drizzle-orm';
import { customType } from 'drizzle-orm/pg-core';

export const bunJsonb = customType<{ data: unknown }>({
  dataType: () => 'jsonb',
  toDriver: value => sql`${JSON.stringify(value)}::text::jsonb`,
});
```

Repair the rows that the default column wrote with one statement per column. Run it only while the default column has written every string in it. A string that was stored correctly makes the statement fail or changes its type:

```sql
UPDATE notes SET meta = (meta #>> '{}')::jsonb WHERE jsonb_typeof(meta) = 'string';
```

If your schema relies on JSON columns, keeping `drizzle-orm/node-postgres` avoids all four differences. In a manual check, `drizzle-orm` 1.0.0-rc.6 stored JSON correctly and rejected string timestamps with an error.

## Dependencies and bootstrap

Keep your Nest major. Remove the old platform only after the rollout is complete. See [Rollout order and the way back](#rollout-order-and-the-way-back).

```sh
bun add nestjs-bun@^1.5.2
bun add --dev @types/bun
```

The [README](README.md#http) lists the peer versions and compiler options.

Pass the adapter to `NestFactory.create`. In an ESM application:

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, new BunAdapter());
await app.listen(process.env.PORT ?? 3000);
```

A CommonJS application keeps its `bootstrap()` function.

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, new BunAdapter());
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

CommonJS projects compile with `module: commonjs` or `module: nodenext`. TypeScript's `node16` resolution rejects the import. The [README](README.md#compatibility-limits) has the details.

### Run on Bun

Bun runs TypeScript sources and compiled output. Both forms were checked for an ESM project on Nest 12 and for CommonJS projects on Nest 11 and 12.

```sh
bun src/main.ts          # development
bun --watch src/main.ts  # restart on change
bun dist/main.js         # after `nest build` or `tsc`
```

Replace `nest start`, `nest start --watch` and `node dist/main` in your package scripts with these. `nest build` still produces the output.

### Calls that change

`NestFactory.create<NestExpressApplication>()` and `create<NestFastifyApplication>()` add typed methods to the application. There is no such interface for nestjs-bun. Nest forwards these calls to the adapter at runtime, so `app.useStaticAssets()` still works in JavaScript. For type checking, keep a reference to the adapter and call it directly.

| Express or Fastify | nestjs-bun |
| --- | --- |
| `app.useStaticAssets(dir, { prefix })` | `adapter.useStaticAssets(dir, { prefix })` |
| `app.useStaticAssets({ root, prefix })` (Fastify) | `adapter.useStaticAssets(root, { prefix })` |
| `app.setBaseViewsDir(dir)`, `app.setViewEngine('ejs')` | `adapter.setBaseViewsDir(dir).setViewEngine('ejs')` |
| `app.setViewEngine({ engine, templates })` (Fastify) | `adapter.setViewEngine({ engine, templates })` |
| `app.useBodyParser('json', { limit: '5mb' })` | `adapter.useBodyParser('json', false, { limit: 5 * 1024 * 1024 })` |
| `app.set('trust proxy', …)`, `new FastifyAdapter({ trustProxy })` | No equivalent. See [Client address and proxies](#client-address-and-proxies). |
| `app.register(plugin)` (Fastify) | No equivalent. See [Fastify hooks, plugins and decorators](#fastify-hooks-plugins-and-decorators). |
| `app.enableCors()`, `app.setGlobalPrefix()`, `app.use()`, `app.enableShutdownHooks()` | Unchanged |

This bootstrap combines the common settings.

```ts
// src/main.ts
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { BunAdapter } from 'nestjs-bun';
import { AppModule } from './app.module.js';

const adapter = new BunAdapter({ drainTimeoutMs: 10_000 });
adapter.useBodyParser('json', false, { limit: 5 * 1024 * 1024 });
adapter.useStaticAssets(join(import.meta.dir, '..', 'public'), { prefix: '/static' });
adapter.setBaseViewsDir(join(import.meta.dir, '..', 'views')).setViewEngine('ejs');

const app = await NestFactory.create(AppModule, adapter);
app.setGlobalPrefix('api', { exclude: ['health'] });
app.enableCors({ origin: ['https://app.example.com'], credentials: true });
app.use(cookieParser());
app.enableShutdownHooks();
await app.listen(process.env.PORT ?? 3000);
```

## Request and response objects

`@Req()` gives a `BunRequestWrapper` and `@Res()` a `BunResponseWrapper`. Handlers that return a value and use `@Body()`, `@Query()`, `@Param()`, `@Headers()`, `@Ip()`, `@Header()`, `@HttpCode()` and `@Redirect()` compile unchanged. The tables in this guide list where their results differ.

### Request

| Member | Express | Fastify | nestjs-bun |
| --- | --- | --- | --- |
| `method`, `url`, `originalUrl`, `headers`, `query`, `params`, `body`, `hostname`, `ip`, `socket` | Yes | Yes | Yes |
| `path` | Yes | No | Yes |
| `host`, `protocol` | Yes | Yes | No |
| `get()`, `header()`, `is()`, `accepts()`, `secure`, `ips`, `baseUrl`, `fresh`, `xhr`, `subdomains`, `res`, `app` | Yes | No | No |
| `route.path` | Yes | No | Yes |
| `id`, `log`, `routeOptions` | No | Yes | No |
| Underlying request | The object itself | `raw` | `native`, a web `Request` |
| `on()` | Any stream event | No | `'close'` only |
| `pipe()` | Yes | No | No |

Replace `req.get('user-agent')` with `req.headers['user-agent']`. Header names are lower case. Replace `req.protocol` and `req.secure` with `req.socket.encrypted`. Read the body as a stream or as bytes from `req.native`. Use `req.native.signal` to learn that the client has gone.

`@Query()` returns the same value on all three platforms. `?a[b]=c&x=1&x=2` gives `{ 'a[b]': 'c', x: ['1', '2'] }`.

### Response

| Member | Express | Fastify | nestjs-bun |
| --- | --- | --- | --- |
| `status()`, `send()`, `type()`, `redirect()`, `getHeader()`, `removeHeader()`, `getHeaders()`, `statusCode` | Yes | Yes | Yes |
| `json()`, `end()`, `write()`, `writeHead()`, `setHeader()`, `appendHeader()`, `flushHeaders()`, `headersSent`, `on()` | Yes | No | Yes |
| `header()` | Yes | Yes | No |
| `set()`, `get()`, `append()`, `cookie()`, `clearCookie()`, `sendFile()`, `download()`, `attachment()`, `sendStatus()`, `render()`, `locals`, `format()`, `vary()`, `location()`, `links()`, `jsonp()` | Yes | No | No |
| `code()`, `headers()`, `hijack()`, `sent` | No | Yes | No |
| `raw` | No | Node `ServerResponse` | Node `Writable` |
| `commit()`, `result()`, `webResponse()` | No | No | Yes |

`res.redirect()` takes `(url)` or `(status, url)`. The [README](README.md#http) covers `res.raw` and streaming.

This controller shows the usual replacements.

```ts
// src/files.controller.ts
import { createReadStream } from 'node:fs';
import { Controller, Delete, Get, Post, Req, Res, StreamableFile } from '@nestjs/common';
import type { BunRequestWrapper, BunResponseWrapper } from 'nestjs-bun';

@Controller('files')
export class FilesController {
  // Express: res.set('Cache-Control', 'no-store').sendFile(path)
  @Get('report')
  report(@Res() res: BunResponseWrapper) {
    res.setHeader('cache-control', 'no-store').commit(Bun.file('./reports/latest.txt'));
  }

  // Express: res.download(path, 'report.txt')
  @Get('download')
  download() {
    return new StreamableFile(createReadStream('./reports/latest.txt'), {
      type: 'text/plain',
      disposition: 'attachment; filename="report.txt"',
    });
  }

  // Express: res.sendStatus(204)
  @Delete('report')
  remove(@Res() res: BunResponseWrapper) {
    res.status(204).end();
  }

  // Express: req.get('user-agent') and a body read from the request stream
  @Post('import')
  async import(@Req() req: BunRequestWrapper) {
    const bytes = await req.native.bytes();
    return { agent: req.headers['user-agent'], size: bytes.byteLength };
  }
}
```

`res.commit(Bun.file(path))` sets the content type from the file name and answers `Range` requests. `req.native.bytes()` applies no size limit of its own. [ROUTING.md](ROUTING.md#keep-selected-bodies-unread) shows a reader with a limit.

### Reply defaults

| Reply | Express | Fastify | nestjs-bun |
| --- | --- | --- | --- |
| Handler returns an object | `application/json; charset=utf-8` | Same | `application/json;charset=utf-8` |
| Handler returns a string | `text/html; charset=utf-8` | `text/plain; charset=utf-8` | `text/plain;charset=utf-8` |
| Handler returns a number or boolean | `text/html` | JSON | JSON |
| Handler returns a `Buffer` | JSON such as `{"type":"Buffer","data":[…]}` | Bytes, `application/octet-stream` | Bytes, `application/octet-stream` |
| Handler returns `null` | Empty body | The JSON text `null` | Empty body |
| `ETag` on handler replies, 304 for `If-None-Match` | Yes | No | No |
| `X-Powered-By` | `Express` | None | None |
| `@Redirect()` body | Short text | Empty | Empty |
| `Content-Length` on `HEAD` for a JSON route | Yes | Yes | No |
| Route `/Users` matches `/users` | Yes | No | No |
| Route `/users` matches `/users/` | Yes | No | Yes |

There is no space before `charset`, so compare media types and not whole header strings. `jsonContentType` and `strictTrailingSlash` in [ROUTING.md](ROUTING.md#route-matching-errors-and-json) change two of these rows.

The Nest error body for 404 and for thrown exceptions is the same on all three platforms.

## Body parsing, limits and raw body

| Request | Express | Fastify | nestjs-bun |
| --- | --- | --- | --- |
| 150 kB JSON or URL-encoded body | 413 | Accepted | Accepted |
| 1.5 MB JSON body | 413 | 413 | 413 |
| `user[name]=x&tags[]=1&tags[]=2` URL-encoded | `{ user: { name: 'x' }, tags: ['1', '2'] }` | `{ 'user[name]': 'x', 'tags[]': ['1', '2'] }` | Same as Fastify |
| `text/plain` | Not parsed | String | String |
| Other `text/*`, such as `text/csv` | Not parsed | 415 | String |
| `application/vnd.api+json` | Not parsed | 415 | Parsed as JSON |
| JSON primitive, such as `"text"` | 400 | Accepted | Accepted |
| Empty body with a JSON content type | `{}` | 400 | `undefined` |
| Other types, such as `application/octet-stream` | `undefined` | 415 | `undefined` |
| More than 1000 URL-encoded fields | 413 | Accepted | 413 |
| gzip, deflate or Brotli body | Decoded | 400 | Decoded, and the limit applies to the decoded size |
| JSON with a charset such as `iso-8859-1` | 415 | Decoded as UTF-8 | Decoded as declared, or 415 for an unknown charset |
| `rawBody: true` keeps | JSON, URL-encoded | JSON, URL-encoded | JSON, URL-encoded, text |

The default limit is 1 MiB for each parser type. The 413 body is `{"message":"Payload Too Large","statusCode":413}`. Malformed JSON gives 400 with the message `Invalid request body`. Both texts differ from Express and Fastify.

Set a limit with a number of bytes. A string such as `'5mb'` stops startup with `Body parser limit must be a nonnegative byte count`. The parser types are `json`, `urlencoded` and `text`. `useBodyParser('raw')` logs a warning and does nothing. Read binary bodies from `req.native` as in the controller above.

With `bodyParser: false`, `req.body` stays `undefined` and `req.native` is unread. To skip parsing on selected routes, and for the listener-wide limit, see [ROUTING.md](ROUTING.md#keep-selected-bodies-unread).

## Cookies

cookie-parser works unchanged and fills `req.cookies` and `req.signedCookies`. It replaces `@fastify/cookie` for reading.

To set a cookie on Nest 12, use the adapter. It works on all three platforms and signs with the `cookies.secret` application option. `maxAge` is in seconds.

```ts
// src/session.controller.ts
import { Controller, Post, Res } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { BunResponseWrapper } from 'nestjs-bun';

@Controller('session')
export class SessionController {
  constructor(private readonly host: HttpAdapterHost) {}

  @Post()
  create(@Res({ passthrough: true }) res: BunResponseWrapper) {
    this.host.httpAdapter.setCookie(res, 'theme', 'dark', { httpOnly: true, maxAge: 3600, path: '/' });
    return { ok: true };
  }
}
```

Nest 12 also reads cookies with `@Cookies()` and `@SignedCookies()` without cookie-parser. On Nest 11, replace `res.cookie()` and `reply.setCookie()` with `res.appendHeader('set-cookie', new Bun.Cookie(name, value, options).serialize())`. `Bun.Cookie` adds `SameSite=Lax` by default.

## CORS

`app.enableCors(options)` and the `cors: true` application option behave as on Express, including the default `Access-Control-Allow-Methods` of `GET,HEAD,PUT,PATCH,POST,DELETE`. `@fastify/cors` defaults to `GET,HEAD,POST`, so an application coming from Fastify allows more methods by default. Set `methods` to keep the old list.

## Static files

`useStaticAssets` serves files with `ETag`, `Last-Modified` and byte ranges, and skips dotfiles. Compared with Express and Fastify:

- A directory request such as `/static/` does not serve `index.html`, and `/static/sub` does not redirect. Both fall through to the next route.
- No `Cache-Control` header is sent. Express and Fastify send `public, max-age=0`. Set one in `setHeaders`.
- `If-None-Match` gives 304. `If-Modified-Since` is ignored.
- The option type has `prefix` and `setHeaders` only.

[ROUTING.md](ROUTING.md#static-cache-policy-and-html-fallback) has the cache policy callback and a single-page application fallback.

## Views

`@Render()` works. `setBaseViewsDir()` with `setViewEngine('ejs')` carries over from Express, and `setViewEngine({ engine, templates })` carries over from Fastify. `res.render()` and `res.locals` are absent. Use `adapter.setLocal()` for values shared by all views. The [README](README.md#views) covers engines and lookup.

## Global prefix

`setGlobalPrefix()` and `exclude` behave the same. A request outside the prefix that matches nothing differs by platform and Nest major.

| | Nest 11 | Nest 12 |
| --- | --- | --- |
| Express | Nest JSON 404 | Express HTML 404 |
| Fastify | Nest JSON 404 | Nest JSON 404 |
| nestjs-bun | Nest JSON 404 | 404 with an empty body |

Set `globalNotFound: true` to get the Nest JSON body everywhere. See [ROUTING.md](ROUTING.md#route-matching-errors-and-json).

## Route paths and wildcards

Routes use the same path syntax as Express 5 under Nest 11 and 12. All thirteen patterns tried, including `files/*path`, legacy `files/*`, `opt{/:id}` and `:a-:b`, registered and matched as on Express, with the same parameter values. The [README](README.md#compatibility-limits) lists the wildcard forms.

Coming from Fastify, change these.

| Fastify route | nestjs-bun |
| --- | --- |
| `re/:id(\\d+)` | Registration fails. Use `re/:id` and a `ParseIntPipe`. |
| `q/:id?` | Registration fails. Use `q{/:id}`. |
| `files/*` with `params['*']` as one string | The parameter is `path`, an array of segments. |
| Named or mid-path wildcards, such as `files/*path` and `a/*/b` | Now supported. |

## Client address and proxies

`req.ip`, `@Ip()` and `req.socket.remoteAddress` give the address of the TCP peer. Behind a reverse proxy that is the proxy. There is no `trust proxy` setting: `app.set()` does not exist, and `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` are not read. `@nestjs/throttler` therefore counts all clients behind one proxy as one client until you supply the address.

`req.ip` is a getter, so assigning to it throws. Define the property in a middleware that first checks the peer.

```ts
// src/client-ip.middleware.ts
import type { BunRequestWrapper } from 'nestjs-bun';

const trustedProxies = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Trusts the last X-Forwarded-For entry, which is the one a single trusted proxy appends.
export function clientIp(req: BunRequestWrapper, _res: unknown, next: () => void) {
  const peer = req.socket.remoteAddress;
  const forwarded = req.headers['x-forwarded-for'];
  if (peer && trustedProxies.has(peer) && forwarded) {
    const client = forwarded.split(',').at(-1)?.trim();
    Object.defineProperty(req, 'ip', { value: client, configurable: true });
  }
  next();
}
```

Register it first with `app.use(clientIp)`. `@Ip()` then returns the client address. A listener bound without a host name reports IPv4 peers in mapped form, such as `::ffff:127.0.0.1`.

## Fastify hooks, plugins and decorators

`app.register()` and `app.inject()` do not exist. `app.getHttpAdapter().getInstance()` returns the adapter's router. It has no `addHook`, `decorateRequest`, `decorateReply`, `route`, `setErrorHandler` or `addContentTypeParser`.

| Fastify | Replacement |
| --- | --- |
| `onRequest` hook | Middleware registered with `app.use()` |
| `preHandler`, `preValidation` hooks | Guards, pipes and interceptors |
| `onSend`, `onResponse` hooks | An interceptor, or `res.on('finish', …)` in middleware |
| `decorateRequest` | Assign the property in middleware |
| `@fastify/helmet`, `@fastify/cookie`, `@fastify/compress`, `@fastify/session` | helmet, cookie-parser, compression, express-session |
| `@fastify/cors`, `@fastify/static`, `@fastify/view` | `enableCors()`, `useStaticAssets()`, `setViewEngine()` |
| `@fastify/multipart` | `nestjs-bun/multipart`. See [Uploads](#uploads). |
| `@fastify/swagger` | `SwaggerModule` from `@nestjs/swagger` |
| Route `schema` validation and serialization | `ValidationPipe` and DTOs, or [schemas](README.md#schemas-instead-of-classes) |
| `request.raw`, `reply.raw` | `req.native`, `res.raw` |
| `reply.code()`, `reply.header()` | `res.status()`, `res.setHeader()` |

`@RouteConfig()`, `@RouteConstraints()` and `@RouteSchema()` are ignored without a warning. A route limited to one host by `@RouteConstraints({ host })` answers on every host after the move. Use `@Controller({ host })` or a guard.

## Uploads

Change the import. The interceptor names, `@UploadedFile()`, `@UploadedFiles()`, `ParseFilePipe` and the file fields stay the same.

| | Express | Fastify on Nest 12 | nestjs-bun |
| --- | --- | --- | --- |
| Interceptors | `@nestjs/platform-express` | `@nestjs/platform-fastify/multipart` | `nestjs-bun/multipart` |
| Module defaults | `MulterModule.register()` | `MultipartModule.register()` | `MultipartModule.register()` |
| `diskStorage`, `memoryStorage` | `multer` | `@nestjs/platform-fastify/multipart` | `nestjs-bun/multipart` |
| File type | `Express.Multer.File` | `UploadedMultipartFile` | `UploadedMultipartFile` |

```ts
// src/avatar.controller.ts
import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from 'nestjs-bun/multipart';
import type { UploadedMultipartFile } from 'nestjs-bun/multipart';

@Controller('avatar')
export class AvatarController {
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 2 * 1024 * 1024 } }))
  upload(@UploadedFile() file: UploadedMultipartFile) {
    return { name: file.originalname, size: file.size };
  }
}
```

Thirty-three upload requests gave the same status and message on Express and nestjs-bun except for these.

| Case | Express with multer | nestjs-bun |
| --- | --- | --- |
| Field names with brackets, such as `user[name]` | Nested: `{ user: { name } }` | Literal key `'user[name]'` |
| Non-ASCII file name | Decoded as Latin-1, so `žluť.txt` arrives garbled | Decoded as UTF-8 |
| Field name longer than 100 bytes | Accepted | 400 `Field name too long` |
| `limits.headerPairs` | Ignored | Enforced |
| File name that is `.` or `..`, or ends with `/` | File is skipped | File is kept with `originalname` `.`, `..` or empty |
| Field name that is empty or contains `__proto__` | 400 | Kept as a literal key of an object without a prototype |
| Custom `filename` that already exists | File is overwritten | 409 `Upload target already exists` |
| Mode of files written to disk | From the process umask, `0664` in the test | `0600` |

The defaults for parts (1000) and field value size (1 MiB) match. The [README](README.md#file-uploads) lists every limit and its response.

A multer storage engine passed as `storage` gives 500, because the storage interface differs. Store to memory or disk and move the file in the handler. On Nest 12, Fastify's upload interceptors refused a 5 MiB file in memory by default. nestjs-bun accepts it, so set `limits.fileSize`.

## Express middleware

Middleware that uses headers, replaces `writeHead`, `write` or `end`, or listens for `finish` and `close` on the response works. These were run on both Nest majors: helmet, cookie-parser, compression, express-session, passport with `passport.session()`, nestjs-pino, morgan, and `express.static` mounted at the root. morgan prints `-` for `:res[content-length]`.

Middleware fails when it reads the request as a Node stream. `req.on('data')` throws `BunRequestWrapper only supports close listeners`, and `req.pipe` is undefined.

| Middleware | Result on nestjs-bun | Use instead |
| --- | --- | --- |
| `express.json()`, body-parser | 500 | The built-in parser and `useBodyParser()` |
| multer | 500 | `nestjs-bun/multipart` |
| http-proxy-middleware | 500, then the process exits on an unhandled `socket hang up` | `fetch()` and [`adapter.reply()`](ROUTING.md#passing-a-web-response-directly) |

### Mounted middleware sees the full URL

Express and Fastify strip the mount path. nestjs-bun does not.

| Inside middleware for a request to `/api/users/1` | Express | nestjs-bun |
| --- | --- | --- |
| `app.use('/api', fn)`: `req.url` | `/users/1` | `/api/users/1` |
| `app.use('/api', fn)`: `req.baseUrl` | `/api` | `undefined` |
| `consumer.apply(fn).forRoutes('api')`: `req.url` | `/users/1` | `/api/users/1` |
| `req.originalUrl` | `/api/users/1` | `/api/users/1` |

Middleware also cannot change the route or query by assigning to them:

- An assignment to `req.url` changes neither the matched route nor `@Query()`.
- Changes to the object in `req.query` reach `@Query()`. Express 5 parses the query again on each read.
- Outside the global prefix, `OPTIONS` for a route without an OPTIONS handler gets 404. Express answers with an `Allow` header.

Code that reads `req.originalUrl` is unaffected. Two things break:

- An Express `Router` mounted with `app.use('/admin', router)` answers 404. Write full paths in the router and mount it with `app.use(router)`.
- `app.use('/files', express.static(dir))` answers 404. Use `adapter.useStaticAssets(dir, { prefix: '/files' })`.

## WebSockets

### From platform-ws

Replace `WsAdapter` with `BunWsAdapter`. The stock `WsAdapter` stops startup on the Bun listener.

The wire format is unchanged. Clients send `{"event":"…","data":…}`. Event-shaped results, plain results, observables and unknown events behave as with `WsAdapter`. These things differ:

- A message with a string or number `id` and a plain result is answered with `{"id":…,"data":…}`. `WsAdapter` sends the bare result. See [Acknowledgments](README.md#acknowledgments).
- On Nest 11, `WsAdapter` sends nothing when a handler throws. `BunWsAdapter` sends an `exception` frame on both majors, as `WsAdapter` does on Nest 12.
- An upgrade request to a path without a gateway gets 404. `WsAdapter` resets the connection.
- A gateway at `/events` also accepts `/events/`.
- The second argument of `handleDisconnect` is the close reason as text. `WsAdapter` passes the close code. `client.on('disconnect', (reason, code) => …)` receives both.
- `client.on('message')` receives parsed messages that have an `event`. It does not see other text or binary frames.

Gateway code changes where it touches the socket.

| | platform-ws | nestjs-bun |
| --- | --- | --- |
| Client type | `WebSocket` from `ws` | `BunWsClient` |
| Client members | `send`, `close`, `terminate`, `readyState`, `ping`, `protocol`, `bufferedAmount` | `send`, `close`, `terminate`, `readyState`, `subscribe`, `unsubscribe`, `publish`, `subscriptions`, `identity` |
| `@WebSocketServer()` | `Server` from `ws` | `BunWsServer` with `clients`, `publish`, `subscriberCount` |
| Second argument of `handleConnection` | Node `IncomingMessage` | Web `Request` |
| Request URL | `/events?room=1` | `http://host/events?room=1` |
| Request header | `request.headers['x-id']` | `request.headers.get('x-id')` |
| Gateway options | Any `ws` server option | `path`, `perMessageDeflate: false` |

A loop over `server.clients` that calls `client.send()` keeps working. Any other gateway option, such as `maxPayload` or `namespace`, stops startup. Set limits on the adapter. See the [README](README.md#websocket-gateways).

### verifyClient to authorize

`verifyClient` and `allowRequest` in gateway options stop startup. Pass one `authorize` function to the adapter. It runs before every upgrade, for every gateway. `handshake.path` tells them apart.

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';
import { BunWsAdapter } from 'nestjs-bun/ws';
import type { BunWsAuthorize } from 'nestjs-bun/ws';
import { AppModule } from './app.module.js';

type User = { id: string };

// Stands in for your own session or token lookup.
async function findUser(token: string | undefined): Promise<User | undefined> {
  return token === 'demo-token' ? { id: 'user-1' } : undefined;
}

const authorize: BunWsAuthorize<User> = async (request, handshake) => {
  if (handshake.path === '/admin' && request.headers.get('origin') !== 'https://admin.example.com') {
    return new Response(null, { status: 403 });
  }
  const user = await findUser(request.headers.get('authorization')?.replace(/^Bearer /, ''));
  return user ? { identity: user } : new Response(null, { status: 401 });
};

const app = await NestFactory.create(AppModule, new BunAdapter());
app.useWebSocketAdapter(new BunWsAdapter(app, { authorize }));
await app.listen(process.env.PORT ?? 3000);
```

| | `verifyClient` in `ws` | `authorize` |
| --- | --- | --- |
| Where | Per gateway | Once on the adapter |
| Input | `info.req`, a Node `IncomingMessage` | Web `Request` and `{ path, port, remoteAddress, signal }` |
| Accept | `callback(true)` | `{ identity }`, where identity is an object |
| Reject | `callback(false, code, message)` | A `Response` with status 300 or higher |
| Result in the gateway | Nothing | `client.identity` |

A thrown error or any other return value gives an empty 500. A check that takes longer than `authorizeTimeoutMs`, 5000 by default, is refused with 503.

The identity is on the client in `handleConnection` and in every handler.

```ts
// src/events.gateway.ts
import { ConnectedSocket, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { BunWsClient } from 'nestjs-bun/ws';

type User = { id: string };

@WebSocketGateway({ path: '/events' })
export class EventsGateway {
  handleConnection(client: BunWsClient<User>, request: Request) {
    // URL.parse returns null for a request with an invalid Host header, where new URL() throws.
    const room = URL.parse(request.url)?.searchParams.get('room');
    if (room) client.subscribe(room);
  }

  @SubscribeMessage('whoami')
  whoami(@ConnectedSocket() client: BunWsClient<User>) {
    return { event: 'user', data: client.identity.id };
  }
}
```

Browsers do not apply CORS to WebSocket upgrades. Check `Origin` in `authorize` where it matters.

### From platform-socket.io

The stock `IoAdapter` stops startup on the Bun listener. There are two ways forward, both checked with `socket.io-client` on Nest 11 and 12.

- Keep `IoAdapter` and give each gateway its own port: `@WebSocketGateway(3001)`. Polling and WebSocket transports both work. The HTTP application stays on the Bun listener.
- Use the experimental `BunIoAdapter` to share the HTTP port. Clients must set `transports: ['websocket']`. A default client fails with `xhr poll error`, because polling requests get 400. Gateways with `cors` stop startup.

`allowRequest` is refused. Put checks in `server.use()` middleware. The [README](README.md#socketio-experimental) lists the supported options and shows the middleware.

## GraphQL

`@nestjs/apollo` accepts only the Express and Fastify adapters. With the stock `ApolloDriver`, startup fails with `No support for current HttpAdapter: bun`. Subclass the driver and register Apollo's Express middleware on the adapter. Queries, mutations, variables, GET queries and Apollo's error responses work on Nest 11 and 12.

```ts
// src/main.ts
import 'reflect-metadata';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import { ApolloDriver } from '@nestjs/apollo';
import type { ApolloDriverConfig } from '@nestjs/apollo';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Args, GraphQLModule, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BunAdapter } from 'nestjs-bun';
import type { BunRequestWrapper } from 'nestjs-bun';

@Injectable()
class BunApolloDriver extends ApolloDriver {
  override async registerServer({ context, path = '/graphql', ...options }: ApolloDriverConfig) {
    const adapter = this.httpAdapterHost.httpAdapter;
    const server = new ApolloServer(options as ConstructorParameters<typeof ApolloServer>[0]);
    await server.start();
    // Apollo's middleware requires req.body, which is unset for a GET query.
    adapter.use(path, (req: BunRequestWrapper, _res: unknown, next: () => void) => {
      req.body ??= {};
      next();
    });
    const handle = expressMiddleware(server, { context });
    adapter.all(path, (req, res, next) => handle(req, res, error => next?.(error)));
    this.apolloServer = server;
  }
}

@Resolver()
class NotesResolver {
  private readonly notes = ['first'];

  @Query(() => [String])
  list() { return this.notes; }

  @Mutation(() => String)
  add(@Args('text') text: string) {
    this.notes.push(text);
    return text;
  }
}

@Module({
  imports: [GraphQLModule.forRoot<ApolloDriverConfig>({ driver: BunApolloDriver, autoSchemaFile: true })],
  providers: [NotesResolver],
})
class AppModule {}

const app = await NestFactory.create(AppModule, new BunAdapter());
await app.listen(process.env.PORT ?? 3000);
```

The file type checks as an ES module on Nest 12 and, with the last two lines inside a `bootstrap()` function, as CommonJS on Nest 11. In an ES module project on Nest 11 it runs, but TypeScript rejects the assignment to `this.apolloServer`, because `@nestjs/apollo` 13 is CommonJS and resolves a second copy of the `@apollo/server` types. The `@apollo/server`, `@as-integrations/express5`, `@nestjs/apollo`, `@nestjs/graphql` and `graphql` packages are required.

Subscriptions do not work. Setting `subscriptions` in the module options stops startup with `BunHttpServer does not support Node "upgrade" listeners`. Leave it unset.

## Testing

Tests that create the application with `BunAdapter` must run on Bun. On Node, for example under Vitest, the adapter throws the runtime error. `bun test` runs them, and so does `bun --bun vitest run` for a Vitest project.

`request(app.getHttpServer())` does not work. The server object is not a Node `http.Server`, so supertest builds a URL without a port and the test times out. Use one of these.

| Old | nestjs-bun |
| --- | --- |
| `request(app.getHttpServer()).get('/')` | `await app.listen(0, '127.0.0.1')`, then `request(await app.getUrl()).get('/')` |
| `app.inject({ method: 'GET', url: '/' })` (Fastify) | `inject(app, new Request('http://localhost/'))` |
| `response.statusCode`, `response.payload`, `response.json()` (Fastify) | `response.status`, `await response.text()`, `await response.json()` |

```ts
// test/app.e2e-spec.ts
import { afterEach, beforeEach, expect, it } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunAdapter } from 'nestjs-bun';
import { inject } from 'nestjs-bun/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';

let app: INestApplication;

beforeEach(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication(new BunAdapter());
});

afterEach(async () => {
  await app.close();
});

it('answers through the dispatcher', async () => {
  const response = await inject(app, new Request('http://localhost/'));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('Hello World!');
});

it('answers over a socket', async () => {
  await app.listen(0, '127.0.0.1');
  await request(await app.getUrl()).get('/').expect(200).expect('Hello World!');
});
```

`inject()` initializes the application and opens no socket. The [README](README.md#dispatcher-tests) says what it cannot test.

## Shutdown

`app.enableShutdownHooks()` works as before. On `SIGTERM`, a request in flight completed with 200, new connections were refused, `onApplicationShutdown` ran and the process exited. An idle keep-alive connection did not delay the exit.

[OPERATIONS.md](OPERATIONS.md#coordinate-several-ports) covers the deadline for requests in flight (`drainTimeoutMs`), `beginDrain()`, the 503 gate and its format (`drainResponse`), `return503OnClosing` and several ports. The bootstrap in [Calls that change](#calls-that-change) sets a deadline. The [README](README.md#websocket-gateways) covers WebSocket clients during shutdown.

## Rollout order and the way back

Change one thing at a time.

1. **Change the runtime.** Run the unchanged application on Bun: `bun dist/main.js`. Express and Fastify on Bun gave the same results as on Node in the routing, body, cookie, CORS, static file and upload checks made for this guide. Only the wording of JSON parse errors differed. Going back is a change of start command.
2. **Fix what the new platform does not accept, while still on the old one.** Replace request-stream middleware, Fastify plugins and hooks, Express response helpers, mounted routers and route syntax. Most replacements in this guide run on Express and Fastify too.
3. **Add nestjs-bun next to the old platform and choose at startup.** Importing `nestjs-bun` on Node is safe. Only constructing the adapter needs Bun.

   ```ts
   // src/main.ts
   import { NestFactory } from '@nestjs/core';
   import { ExpressAdapter } from '@nestjs/platform-express';
   import { BunAdapter } from 'nestjs-bun';
   import { AppModule } from './app.module.js';

   const adapter = process.env.HTTP_PLATFORM === 'bun' ? new BunAdapter() : new ExpressAdapter();
   const app = await NestFactory.create(AppModule, adapter);
   await app.listen(process.env.PORT ?? 3000);
   ```

   Keep adapter-specific calls, such as `useStaticAssets`, inside the matching branch.
4. **Move the tests.** Run the end-to-end suite against both values of `HTTP_PLATFORM` and compare.
5. **Enable one instance.** Set `HTTP_PLATFORM=bun` on a single instance and compare status codes, error rates and shutdown behaviour. [OPERATIONS.md](OPERATIONS.md#coordinate-several-ports) lists what to watch during `SIGTERM`.
6. **Move the rest, then remove the old platform.** Until then, going back is unsetting one variable. Afterwards it is restoring the previous manifest and lockfile.

Move WebSocket gateways, uploads and GraphQL in the same step as the HTTP adapter. Their adapters and interceptors are tied to it.

## Checklist

- [ ] Bun 1.4.3 or later in development, CI and production images
- [ ] Nest `^11.0.1` or `^12.6.0`
- [ ] No GraphQL subscriptions, Mercurius, or Socket.IO polling on the HTTP port
- [ ] No middleware that reads the request stream: `express.json()`, multer, proxy middleware
- [ ] Fastify plugins, hooks, route schemas and `@RouteConstraints()` replaced
- [ ] `NestFactory.create(AppModule, new BunAdapter())`, with adapter calls for static files, views and body limits
- [ ] Start scripts use `bun`, not `nest start` or `node`
- [ ] `@Req()` and `@Res()` handlers use only members the wrappers have
- [ ] Clients and tests do not depend on `text/html` for strings, `ETag`, `X-Powered-By`, exact `Content-Type` strings, or case-insensitive routes
- [ ] Body limits set in bytes, and nested URL-encoded or multipart field names handled
- [ ] Client address derived from the proxy header where the application sits behind a proxy
- [ ] Mounted middleware and routers do not rely on a stripped `req.url`
- [ ] Upload imports changed to `nestjs-bun/multipart`, with `limits.fileSize` set
- [ ] `WsAdapter` replaced by `BunWsAdapter`, and `verifyClient` by `authorize`
- [ ] Tests run on Bun and use a URL or `inject()` in place of `getHttpServer()`
- [ ] `drainTimeoutMs` set, and `SIGTERM` tested with a slow request
- [ ] The old platform still installed until every instance has moved
