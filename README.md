# nestjs-bun

Native Bun HTTP and WebSocket adapters for NestJS 11 and 12, plus modules for Bun SQL, Redis, and cron.

| Requirement | Supported |
| --- | --- |
| Runtime | Bun 1.4.3 and later. Prefer 1.5.0 or later for Redis subscription recovery. |
| NestJS | `^11.0.1` or `^12.6.0` |
| Module system | ESM with TypeScript declarations, loadable with `require()` under Bun |
| HTTP transport | Bun.serve, including TLS and Unix sockets |
| Optional dependencies | `@nestjs/websockets` for `./ws`, `@nestjs/microservices` for `./microservices` |
| Socket.IO peers | `@nestjs/websockets` and `@nestjs/platform-socket.io` matching Nest (`^11.0.1 || ^12.6.0`), `socket.io@^4.8.0`, `@socket.io/bun-engine@0.1.2` |

## New in 1.5

- 1.5.2 fixes the findings of a security audit, among them requests with a trailing slash that skipped middleware and small JSON bodies that blocked the server. Upgrade from any earlier version and read the [changelog](CHANGELOG.md#152).
- 1.5.1 fixes security-relevant differences from Nest in `BunValidationPipe`, `enableCors({ origin: undefined })` and `strictTrailingSlash`, and many smaller ones. Upgrade from any earlier version and read the [changelog](CHANGELOG.md#151).
- [`BunValidationPipe`](#validation) replaces `ValidationPipe` with the same DTO classes, options and error replies, and served about 1.5× as many requests per second in the [benchmark](#http-adapters).
- [Validation with Zod](#schemas-instead-of-classes) on Nest 11 and 12.

## New in 1.4

- `drainResponse` sets the format of replies to requests refused during [shutdown](OPERATIONS.md#coordinate-several-ports). These replies now also close the connection.
- Requests with an invalid or missing `Host` header are routed by their full path. Earlier versions dropped the first segment, which could bypass path rules in a proxy or in `wrapDispatch`. Upgrade if you rely on such rules.

## New in 1.3

- `getRedisToken()`, `getRedisPubSubToken()` and `getSqlToken()` let a `useFactory` provider inject module connections.
- `req.route.path` holds the matched route pattern, such as `/users/:id`, for metrics and [tracing](MIGRATING-FROM-NODE.md#library-compatibility).

## New in 1.2

- [Moving from Express or Fastify](MIGRATING-FROM-NODE.md) covers what blocks a move, each behavior difference and a rollout with a way back.
- [Handshake authorization](#authorize-connections) accepts or rejects a WebSocket before the upgrade and attaches the user to the client.
- Swagger UI, express-session, Passport sessions, compression and nestjs-pino work. See [Compatibility limits](#compatibility-limits).
- [`examples/api`](https://github.com/hasdfa/nestjs-bun/tree/main/examples/api) is a small service to copy as a starting point. It has JWT login, PostgreSQL, a Redis cache, authorized WebSocket updates, health checks, graceful shutdown and a non-root Docker image.

## New in 1.1

- [HTTP lifecycle and installation](OPERATIONS.md) covers `wrapDispatch`, `await res.result()`, `beginDrain()`, `waitForDispatches()`, `drainTimeoutMs`, coordinating multiple ports and HTTP-only pnpm installation.
- [Routing and responses](ROUTING.md) covers selective body parsing, global 404 handling, static assets, peer addresses, trailing slashes, HEAD, web responses and JSON content types.
- [Redis RPC shutdown](RPC.md) describes how to let accepted requests and events finish before disconnecting.
- [Workers and PostgreSQL](DATA.md) covers `@Interval(ms)`, shutdown order, SQL errors, result keys and time zones.

## Installation

Install [`nestjs-bun`](https://www.npmjs.com/package/nestjs-bun) from the public npm registry. No registry configuration or token is required.

See the [migration guide](MIGRATION.md) for upgrading from 0.3. The 1.x compatibility commitment covers the documented exports for HTTP/1, native WebSockets, SQL, Redis, microservices, multipart, cron, validation and testing. Socket.IO and Bun’s HTTP/2 and HTTP/3 options remain experimental. Internal files under `dist/` are outside the public API.

## HTTP

```sh
bun add nestjs-bun@^1 @nestjs/common@^12.6 @nestjs/core@^12.6 reflect-metadata rxjs
```

For Nest 11, install these versions and use matching versions of any optional Nest packages.

```sh
bun add nestjs-bun@^1 @nestjs/common@^11.0.1 @nestjs/core@^11.0.1 reflect-metadata rxjs
```

For TypeScript, install `@types/bun` and enable `experimentalDecorators` and `emitDecoratorMetadata`. The following example uses `"type": "module"`. In a CommonJS app, put startup in an `async function main()` and run the compiled app with Bun.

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

Use `@Req() req: BunRequestWrapper` to access the WHATWG request at `req.native`. The built-in parser reads JSON, URL-encoded bodies, and text, with a default limit of 1 MiB per type. Set `{ rawBody: true }` in the Nest application options to retain parsed body bytes as a Buffer. To set a 64 KiB JSON limit without retaining the raw body, call `adapter.useBodyParser('json', false, { limit: 65536 })`. For small multipart forms, use `req.native.formData()` on routes without upload interceptors. For streaming uploads, see [File uploads](#file-uploads).

Use `@Res() res: BunResponseWrapper` for a manual reply. Its `raw` property is a Node Writable for piping streams. Use `await pipeline(source, res.raw)` from `node:stream/promises` for a source owned by the request. A disconnect cancels the pipeline. With plain `.pipe()`, the caller owns source cleanup. A raw stream failure before headers returns an empty 500 with `Cache-Control: no-store`. Nest's `@Sse()`, `StreamableFile`, and controller-returned web `Response` work through the usual Nest APIs.

`adapter.useStaticAssets('./public', { prefix: '/assets' })` registers a static-file middleware at its call position. It ignores dotfiles and supports byte ranges and ETags. `app.enableCors(options)` registers a CORS middleware. Register both before `app.init()` or `app.listen()`.

Set TLS through `new BunAdapter({ serve: { tls: { key, cert } } })` or Nest's `httpsOptions`. The latter accepts `key`, `cert`, `ca`, and `passphrase`. The server returned by `adapter.getHttpServer()` exposes the live Bun server at `.bun`.

The adapter passes the experimental `http2` and `http3` options through to Bun.serve. The test suite covers HTTP/1.

### Views

Install the template engine your app uses, for example `bun add ejs`. ejs 7 ships no TypeScript declarations; `declare module 'ejs';` in a `.d.ts` file is enough to compile the examples below. Configure it on the adapter and return the view model from a controller method decorated with `@Render()`.

```ts
import { join } from 'node:path';
import { Controller, Get, Render } from '@nestjs/common';
import ejs from 'ejs';
import { BunAdapter } from 'nestjs-bun';

const adapter = new BunAdapter();
adapter.setViewEngine({ engine: { ejs }, root: join(import.meta.dir, 'views') });
adapter.setLocal('site', 'Docs');

@Controller()
class Pages {
  @Get()
  @Render('index')
  home() { return { title: 'Home' }; }
}
```

Include the controller in your Nest module and pass the adapter to `NestFactory.create`. The string form, `adapter.setBaseViewsDir('views').setViewEngine('ejs')`, imports the installed package on the first render. Use the object form if the package layout or a compiled bundle prevents that import from resolving. Restart the process after installing an engine whose string import has already failed. Nest forwards `app.setBaseViewsDir()`, `app.setViewEngine()`, and `app.setLocal()` at runtime. Use the adapter methods for TypeScript inference.

The adapter uses the first entry in `engine`. It accepts an Express-style `(file, data, callback)` function or a module exposing `__express` or `renderFile`. EJS, Pug, and hbs work with this contract. A function can also return an HTML string or a promise of one. Wrap other engines in a function, as in this Nunjucks example.

```ts
import { relative } from 'node:path';
import nunjucks from 'nunjucks';

const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(views));
adapter.setViewEngine({
  engine: { njk: (file, data, cb) => env.render(relative(views, file), data, cb) },
  root: views,
});
```

`root` (or its alias `templates`) takes a directory or an ordered list of directories and defaults to `views` relative to the working directory. When the view name has no extension, the adapter uses `viewExt` or the engine key. It checks each root for the view file, then checks each root for `<view>/index.<ext>`. Initial lookup rejects absolute names and paths that resolve outside the configured roots. It follows symlinks. The engine resolves its own partials, includes, and layouts.

The adapter merges `defaultContext`, `setLocal()` values, and the handler result in that order. Choose the top-level keys yourself because engines read controls such as hbs's `layout` from the same object. Put request-derived data under a named property such as `return { user: dto }`. The adapter supplies the engine's `settings`.

The `production` option controls view lookup caching and passes the cache flag to the engine. It defaults to `NODE_ENV === 'production'` at adapter construction. Disable it in development so changes to view files show on the next render.

The `options` object is merged into the engine data and also available as `data.settings['view options']`. Engines that take compiler options separately need a wrapper. With EJS 7, pass the view roots and cache flag along with those settings.

```ts
adapter.setViewEngine({
  engine: { ejs: (file, data, cb) => ejs.renderFile(file, data, {
    delimiter: '?',
    views: data.settings.views,
    cache: data.settings['view cache'],
  }, cb) },
  root: ['views', 'shared'],
});
```

Each app uses one engine. The adapter does not provide `res.render()`, `res.locals`, `app.render()`, or streaming views.

## Validation

Nest's `ValidationPipe` works as usual. `class-validator` looks up the rules of a class again for every request, which can take more time than the rest of the request. `BunValidationPipe` reads them once per class:

```sh
bun add class-validator class-transformer
```

```ts
import { BunValidationPipe } from 'nestjs-bun/validation';

app.useGlobalPipes(new BunValidationPipe({ whitelist: true, transform: true }));
```

It extends `ValidationPipe` and takes the same options. Your DTO classes stay the same. In a local HTTP test with `whitelist: true`, server CPU time per request fell from 100 to 51 µs for a DTO with two fields, and from 218 to 77 µs for an order with three nested items.

Values that break a rule go through Nest's own pipe, so error replies do not change. The original pipe also handles whatever the fast path does not cover, at its usual speed:

- classes with `@Transform()`, `@Expose()`, `@Exclude()`, a discriminator or a `@Type()` function with parameters, and classes that contain them
- asynchronous rules
- the options `groups`, `always`, `strictGroups`, `skipMissingProperties`, `skipNullProperties`, `skipUndefinedProperties`, `validatorPackage` and `transformerPackage`, and every `transformOptions` field except `enableImplicitConversion`
- values other than plain JSON-like data, such as `Buffer` or `Map`
- subclasses that override a method such as `validate()`

Custom rules run a second time when a value is invalid, so they should not have side effects. An asynchronous rule that is not declared with `async: true` runs twice for the first request. Errors that a condition, rule or DTO constructor throws reach the client as with `ValidationPipe`.

Decorators applied to a class after the first request that used it, or used a class containing it, are ignored. Keep `ValidationPipe` if you replace class-validator's `Validator` through `useContainer()`, or if another pipe in the application sets `validatorPackage` or `transformerPackage`.

### Schemas instead of classes

A schema library such as [Zod](https://zod.dev) or [Valibot](https://valibot.dev) is faster still, but replaces your DTO classes, and its error messages differ. On Nest 12, use the built-in `StandardSchemaValidationPipe`:

```ts
import { Body, Controller, Post, StandardSchemaValidationPipe } from '@nestjs/common';
import { z } from 'zod';

const CreateOrder = z.object({
  name: z.string().max(80),
  items: z.array(z.object({ sku: z.string(), qty: z.number().int().min(1) })),
});
type CreateOrder = z.infer<typeof CreateOrder>;

@Controller('orders')
class Orders {
  @Post() create(@Body({ schema: CreateOrder }) order: CreateOrder) { return order; }
}

app.useGlobalPipes(new StandardSchemaValidationPipe());
```

The pipe checks only parameters that have a `schema`. Nest 11 has no such pipe. Pass a small one to the parameter, as in `@Body(new ZodPipe(CreateOrder))`:

```ts
import { BadRequestException, type PipeTransform } from '@nestjs/common';

class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: z.ZodType<T>) {}

  transform(value: unknown) {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw new BadRequestException(result.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`));
  }
}
```

## File uploads

`nestjs-bun/multipart` provides `FileInterceptor`, `FilesInterceptor`, `FileFieldsInterceptor`, `AnyFilesInterceptor`, and `NoFilesInterceptor`. Use Nest's `@UploadedFile()` and `@UploadedFiles()` to read files. `@Body()` returns a null-prototype object with strings or arrays for repeated field names. Bracketed names remain literal keys.

```ts
import 'reflect-metadata';
import {
  Body, Controller, MaxFileSizeValidator, Module, ParseFilePipe, Post,
  UploadedFile, UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';
import { FileInterceptor, FilesInterceptor, MultipartModule, diskStorage } from 'nestjs-bun/multipart';
import type { UploadedMultipartFile } from 'nestjs-bun/multipart';

@Controller('upload')
class UploadController {
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  one(@UploadedFile(new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 10 << 20 })] }))
    file: UploadedMultipartFile, @Body() body: Record<string, string | string[]>) {
    return { path: file.path, size: file.size, name: file.originalname, title: body.title };
  }

  @Post('many')
  @UseInterceptors(FilesInterceptor('photos', 5, {
    storage: diskStorage({ destination: './tmp', filename: (_req, _file, cb) => cb(null, crypto.randomUUID()) }),
  }))
  many(@UploadedFiles() files: UploadedMultipartFile[]) { return files.length; }
}

@Module({
  imports: [MultipartModule.register({ dest: '/var/uploads', limits: { fileSize: 50 << 20 } })],
  controllers: [UploadController],
})
class UploadModule {}

const app = await NestFactory.create(UploadModule, new BunAdapter({ serve: { maxRequestBodySize: 1024 ** 3 } }));
await app.listen(3000);
```

Set `dest` or `storage: diskStorage(...)` to stream files to disk. Without either, the interceptor uses `memoryStorage()` and exposes each file's `buffer`. Disk uploads expose `destination`, `filename`, and `path`. With disk storage, Nest's `FileTypeValidator` requires `fallbackToMimetype: true` to validate using the client-supplied MIME type. Set `fileFilter(req, file, cb)` to skip a file with `cb(null, false)`. A skipped file does not count towards `maxCount` or `fileSize`. In `fileFilter` and storage callbacks, `req.body` holds the text fields sent before the file.

Interceptor options override `MultipartModule.register()` defaults. Limit objects merge by key, and a local `dest` overrides module storage. Set `limits` to an object or a function receiving the request. Limits are inclusive.

| Limit | Default | Response on excess |
| --- | --- | --- |
| `fileSize` (bytes per file) | Unlimited | 413 File too large |
| `files` | Unlimited | 400 Too many files |
| `fields` | Unlimited | 400 Too many fields |
| `fieldSize` (bytes per value) | 1 MiB | 400 Field value too long |
| `fieldNameSize` (bytes per name) | 100 | 400 Field name too long |
| `parts` | 1000 | 400 Too many parts |
| `headerPairs` (per part) | 2000 | 400 Multipart: Malformed part header |
| `maxCount` or unlisted file field | Set by the interceptor | 400 Unexpected file field |

Each part's headers also have a 16 KiB cap. Bun's listener-wide `maxRequestBodySize` defaults to 128 MiB and applies to the whole request. Raising it leaves the built-in JSON, URL-encoded, and text parsers' limits in effect. An upload interceptor consumes the multipart body, so read fields and files through the Nest decorators on those routes.

Disk storage creates files with mode `0600` and uses random 32-character hex names by default. `originalname` contains the client's basename unless `preservePath` is set. Custom filename callbacks must return a single filename. An existing name results in a 409 and the existing file is preserved.

Upload failures and client disconnects during parsing clean up partial and completed files. Once the handler starts, the application owns the files even if the client disconnects or the handler throws. Nest 11.2.8 and later 11.x releases, and Nest 12.6 and later 12.x releases, mark pipe rejections. On those versions, the interceptor removes rejected files when the response commits or the client disconnects, whichever happens first. Earlier Nest 11 releases leave files from pipe rejections on disk, as platform-express does. Clear `file.path` if an exception filter moves a file. Reservations are local to the process and use resolved paths, so custom names shared across processes or directory aliases through symlinks can race during deferred cleanup.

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

Clients send `{"event":"join","data":null}`. For messages without an ID, each non-null handler emission is JSON-serialized as returned. A gateway without its own port shares the HTTP listener. Gateways on the same port and path share a server. Topics are scoped by gateway server and process. The wrapper supports `client.subscribe`, `client.unsubscribe`, `client.publish`, `server.publish`, and `server.subscriberCount`.

Configure listener-wide `maxPayloadLength`, `backpressureLimit`, and `idleTimeout` in the second argument to `new BunWsAdapter(app, options)`. The default maximum payload is 1 MiB. The backpressure and idle limits use Bun's defaults and compression is disabled. Clients observe close code 1006 for oversized messages on Bun 1.4.3 and 1009 starting with Bun 1.4.4.

Gateway options support `path` and `perMessageDeflate: false`. Namespaces, `verifyClient` and `allowRequest` stop startup. Early Nest 11 releases ignore the options of a second gateway on the same path. There, the adapter logs a warning instead unless `authorize` is set. Use `authorize` to check handshakes.

Each native WebSocket client shares a limit of 32 active handler invocations and 64 queued invocations across gateways. Tune `maxConcurrentMessages` and `maxQueuedMessages` on `BunWsAdapter`. Use a concurrency of 1 for ordered execution or a queue size of 0 to reject excess work immediately. Overflow closes the connection with code 1013 and discards queued work. Running promises may still finish. A dropped nonempty send also requests a 1013 close if the socket is still open. Bun can disconnect a slow reader first. Buffered sends are never retried. Observe the native client's `disconnect` event for the reason and close code.

Graceful shutdown sends code 1001 to native clients and gives them one second to disconnect before termination. Set Nest's `forceCloseConnections` to `true` for immediate termination. Long-running HTTP requests need their own deadlines.

### Authorize connections

`authorize` runs before every WebSocket upgrade, on the shared port and on separate gateway ports. Return `{ identity }` to accept the connection or a `Response` to reject it.

```ts
import { JwtService } from '@nestjs/jwt';
import { BunWsAdapter } from 'nestjs-bun/ws';
import type { BunWsAuthorize } from 'nestjs-bun/ws';

type User = { id: string; admin: boolean };

const jwt = app.get(JwtService);
const origins = new Set(['https://app.example.com']);

const authorize: BunWsAuthorize<User> = async (request, { path }) => {
  // Browsers do not apply CORS to WebSockets. This prevents cross-site hijacking of cookie sessions.
  if (!origins.has(request.headers.get('origin') ?? '')) {
    return new Response('Origin refused', { status: 403 });
  }
  const token = new Bun.CookieMap(request.headers.get('cookie') ?? '').get('access_token');
  if (!token) return new Response(null, { status: 401 });
  let user: User;
  try {
    const claims = await jwt.verifyAsync<{ sub: string; admin?: boolean }>(token);
    user = { id: claims.sub, admin: claims.admin === true };
  } catch {
    return new Response(null, { status: 401 });
  }
  if (path === '/admin' && !user.admin) return new Response(null, { status: 403 });
  return { identity: user };
};

app.useWebSocketAdapter(new BunWsAdapter(app, { authorize }));
```

Read the identity in `handleConnection` and message handlers by typing the client as `BunWsClient<User>` and using `client.identity`.

The second argument contains the normalized gateway `path`, its declared `port` (0 for the shared listener), the socket's `remoteAddress` and an abort `signal`. Behind a reverse proxy, `remoteAddress` is the proxy. Pass `signal` to database or HTTP calls so they stop when the client disconnects or the check times out.

`identity` must be an object. For checks without a user, return a value such as `{ identity: { anonymous: true } }`. Rejections need status 300 or higher and a new `Response` each time. Errors and invalid results are logged and return an empty 500. Checks that exceed `authorizeTimeoutMs` (5 seconds by default) return 503. Keep that limit below the listener's idle timeout, which is 10 seconds by default. Pending checks have no count limit, so rate limit handshakes at your proxy.

One `authorize` function covers all gateways. Use `path` and `port` to apply different rules. Ordinary HTTP requests on the same path do not run it. Separate gateway ports open before Nest runs `onModuleInit`, so they return 503 until the application is initialized.

`beginDrain()` refuses new and pending handshakes on every port when `authorize` is set, and `waitForDispatches()` includes running checks. `app.close()` waits for them up to `authorizeTimeoutMs`, unless `forceCloseConnections` is `true`.

### Acknowledgments

Send a string or finite number in `id` to request an acknowledgment for a JSON message. The first non-null handler result without an `event` property is sent as `{"id":1,"data":…}` for request ID `1`. Event-shaped results and exceptions are sent as event frames. Each request gets at most one acknowledgment, even when several gateways handle the event.

```ts
import { Ack, MessageBody, SubscribeMessage } from '@nestjs/websockets';

// Inside a gateway
@SubscribeMessage('echo')
echo(@MessageBody() data: string) { return data; }

@SubscribeMessage('slow')
slow(@MessageBody() data: string, @Ack() ack?: (result?: unknown) => void) {
  setTimeout(() => ack?.(data), 20);
}
```

`@Ack()` handles acknowledgment manually and is `undefined` for requests without an ID. Calling it with no value omits `data`. Nest versions without `@Ack()` still support acknowledgments from returned values. The protocol supports a single JSON value per acknowledgment.

For clients using acknowledgments, assign a unique pending ID to every request and keep application pushes event-shaped. This lets the client route frames with `event` to its event handlers and use a `Map` from `id` to pending resolvers for acknowledgment frames. Delete each entry when its acknowledgment resolves or its timeout expires, and reject pending requests on disconnect.

```js
ws.send(JSON.stringify({ event: 'echo', data: 'hello', id: 1 }));
// Receives {"id":1,"data":"hello"}
```

## Socket.IO (experimental)

`BunIoAdapter` is experimental and requires Bun. When sharing the HTTP port, clients must set `transports: ['websocket']`. Long-polling requests receive HTTP 400, and gateways using `cors`, `connectionStateRecovery`, or dynamic namespaces are refused at startup. For full Socket.IO support, use Nest's stock `IoAdapter` on a dedicated port. The shared-port adapter requires exactly `@socket.io/bun-engine@0.1.2` and patches its heartbeat scheduling to clear pending timers before replacing them.

```sh
# Nest 12. For Nest 11 use @^11.0.1 for both Nest packages.
bun add @nestjs/websockets@^12.6 @nestjs/platform-socket.io@^12.6 socket.io@^4.8 @socket.io/bun-engine@0.1.2
```

```ts
import { BunIoAdapter } from 'nestjs-bun/socket.io';

// Before app.init() or app.listen(), with BunAdapter as the HTTP adapter
app.useWebSocketAdapter(new BunIoAdapter(app));
```

Use `@WebSocketGateway({ transports: ['websocket'] })` on shared-port gateways (port 0). Configure clients with `io(url, { transports: ['websocket'] })`. The default path is `/socket.io/`. Use the same spelling for every gateway sharing a path, including a consistent choice about specifying the default explicitly. The first gateway on a path owns the server options.

Supported shared-port server options are `path`, `transports: ['websocket']`, `pingInterval`, `pingTimeout`, `connectTimeout`, `maxHttpBufferSize`, `adapter`, and `parser`. Timeouts and the frame limit must be positive safe integers. Both `connectTimeout` and the sum of `pingInterval` and `pingTimeout` must fit in 2,147,483,647 ms. The frame limit defaults to 1,000,000 bytes or the listener limit if lower. It cannot exceed the listener limit, which defaults to 1 MiB. If you configure a listener-wide WebSocket `idleTimeout`, keep it longer than the heartbeat interval.

At startup the shared-port adapter also refuses other transport configurations and the options `allowRequest`, `verifyClient`, `upgradeTimeout`, `cleanupEmptyChildNamespaces`, `serveClient`, `cookie`, `perMessageDeflate`, `httpCompression`, `allowEIO3`, `allowUpgrades`, `initialPacket`, `wsEngine`, `destroyUpgrade*`, `addTrailingSlash`, `httpRequestBodyTimeout`, `maxBufferedChunks`, and unknown options. Gateways with their own port, such as `@WebSocketGateway(3001)`, are delegated to Nest's stock `IoAdapter` on a Node HTTP listener.

Register authorization middleware on each namespace in the gateway's `afterInit`. Use `server.use` for the root namespace and `namespace.use` for a named namespace. Browsers do not apply CORS to WebSocket upgrades, so check the origin explicitly where required.

```ts
// Inside the root gateway
afterInit(server: import('socket.io').Server) {
  server.use((socket, next) => {
    if (socket.handshake.headers.origin !== 'https://app.example.com') {
      return next(new Error('Origin refused'));
    }
    next();
  });
}
```

Put checks that must run before Engine.IO creates a session in a reverse proxy.

| Behavior | Nest 12.6.x | Nest 11.0.1 through 11.x |
| --- | --- | --- |
| Creating gateway and namespaced joins | Adapter validates the supplied options at startup | Same |
| Later gateway sharing a path without a namespace | Nest rejects differing connection hooks and warns about other ignored options | Before 11.2.10, Nest uses the first gateway's options. The adapter logs a warning for `allowRequest` and `verifyClient` |
| Different spellings of the same path | Rejected | Rejected |
| Acknowledgments | Returned values and manual `@Ack()` | Returned values throughout. Manual `@Ack()` requires a version that exports it, such as 11.2.14 |
| Message handling | Nest's per-event concurrency limits, error isolation, and repeated-binary checks | Inherits the installed Nest adapter's behavior. Those checks are absent in 11.0.1 |
| `createWithoutListener` | Inherited from Nest | Unavailable in 11.0.1 |
| `return503OnClosing` during shutdown hooks | Returns 503 for new handshakes | Nest 11.0.1 does not call the HTTP adapter's `beforeClose` hook |

Stock `IoAdapter` and `WsAdapter` gateways fail at startup on the shared Bun HTTP port. Use `BunIoAdapter` for Socket.IO and `BunWsAdapter` for native WebSocket gateways on that port.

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

The options are passed to `new Bun.SQL()`, including `{ adapter: 'sqlite', filename: ':memory:' }`. Use `sql.begin(tx => …)` for transactions. `forRootAsync({ name, imports, inject, useFactory })` accepts a synchronous or asynchronous configuration factory. To pass a pool to another library's factory, list `getSqlToken(name)` in `inject`. Notifications are subscribed during bootstrap and require a PostgreSQL pool. Connections and notification subscriptions are closed on application shutdown.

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

`await pubSub.subscribe(channel, handler)` returns an async unsubscribe function. `pubSub.publish(channel, message)` publishes through the primary connection. Named clients use `@InjectRedis(name)` and `@InjectRedisPubSub(name)`. In `inject` lists, use `getRedisToken(name)` and `getRedisPubSubToken(name)`. Both `forRoot` and `forRootAsync` accept `{ url, options, sentinel }` as connection configuration.

Register each Redis connection name only once per Nest application, including the default connection. Active exact and pattern subscriptions are restored after reconnection. Redis Pub/Sub offers at-most-once delivery. Messages published during an outage can be lost. Use durable storage for work that must survive a disconnect.

Use `await pubSub.psubscribe('users.*', (message, channel, pattern) => …)` to subscribe to a Redis glob. The third argument to the handler is the matched pattern, and the returned function unsubscribes that listener. The pattern socket opens on first use and resubscribes after reconnecting. When constructing `RedisPubSub` directly, pass the publisher's endpoint as the second argument, `new RedisPubSub(client, { url, options })`. If your app changes the host or port in `REDIS_URL` or `VALKEY_URL` after startup, pass `url` explicitly so the publisher and subscriber use the same endpoint.

Bun stops reconnecting after `maxRetries` attempts, 20 by default. After a longer outage the client stays disconnected until the process restarts. For a long-running service, set `options: { maxRetries: 2_147_483_647 }`. With `enableOfflineQueue: false`, commands fail at once while Redis is unreachable. In that case await `redis.connect()` in `onModuleInit` before the first command.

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

The transport exchanges requests, streaming replies, events, and packet metadata with the stock Nest Redis transport. Set `wildcards: true` on `BunRedisServer` to subscribe handlers as Redis glob patterns. For example, `@MessagePattern('users.*')` answers `send('users.created', data)` on `users.created.reply`. `RedisContext.getChannel()` returns the concrete channel. `maxWildcardChannelLength` limits the concrete channel of a wildcard-matched request to 1024 characters by default. Set it to `0` to disable the limit. Exact matches and events bypass the limit. On a wildcard server, `unwrap()[1]` is `undefined` because pattern subscriptions use a separate socket.

A `BunRedisClient` accepts up to `maxPendingRequests` (default 1024) simultaneous RPCs. The default `requestTimeoutMs` is 30,000 ms from registration to the first reply and between subsequent replies. Increase it for long-running calls. Set it to 0 only when the caller enforces its own deadline. A timeout or disconnect can leave the outcome of an operation unknown. The client does not replay requests. Use idempotent handlers before adding retries.

Monitor `status` for connection changes. Bun may report a transient loss only when reconnecting. The transport waits for subscription restoration before reporting recovery. Without automatic Sentinel failover, close and reconnect the transport after retry exhaustion.

### Wildcards and stock Nest 11

With a stock Nest 11 wildcard server, requests matched by a pattern go unanswered because replies are sent to the subscribed pattern's reply channel (`users.*.reply`). Use `BunRedisServer` or Nest 12 for wildcard request/reply.

### Redis Sentinel

Pass `sentinel` to `BunRedisModule.forRoot`, `BunRedisServer` or `BunRedisClient`. At connect, the package asks the listed Sentinels in order for the master's address and checks that the candidate reports the master role. The package replaces the host and port in `url` and preserves its scheme, credentials, and database. Each Sentinel URL carries its own credentials. Data-node TLS options go in `options` and Sentinel TLS options go in `sentinel.options`. `sentinel.options.connectionTimeout` bounds each attempt and defaults to 2000 ms.

```ts
BunRedisModule.forRoot({
  url: 'rediss://:data-pw@redis-master',
  sentinel: { name: 'mymaster', sentinels: ['redis://:sentinel-pw@sentinel-1:26379', 'redis://:sentinel-pw@sentinel-2:26379'] },
});
```

By default discovery runs once. Reconnects use the same address. After a promotion, writes to the former master can fail with `READONLY`. Restart the module’s application or close and reconnect the transport to discover the new master.

To follow promotions automatically, opt in on **both** sides of the microservice transport. Use the same master name and Sentinel list. This option does not change `BunRedisModule` or redirect previously injected clients.

```ts
const config = {
  url: Bun.env.REDIS_URL,
  sentinel: { name: 'mymaster', sentinels: ['redis://sentinel-1:26379', 'redis://sentinel-2:26379'] },
  sentinelFailover: true,
};
const server = new BunRedisServer(config);
const client = new BunRedisClient(config);
```

Each opted-in transport checks Sentinel and verifies the master role one second after the previous check finishes. Budget for those connections and grant the data client permission to run `ROLE`. A Sentinel outage alone leaves a working connection in place. If the current node reports a replica role, the transport disconnects while it looks for a master. The data client’s `options.connectionTimeout` bounds replacement setup (default 10 seconds). The transport handles reconnection itself and disables native reconnect and offline queuing. During a switch, interrupted calls fail, server subscriptions are recreated and `status` returns to `connected` after setup. An in-flight operation may already have run on the old master. Messages during the gap can be lost. Design retries around idempotent handlers.

### Redis Cluster

Classic pub/sub, pattern subscriptions, and the Redis transport work against a single cluster node because Redis broadcasts those messages across the cluster. The connection stays pinned to that node. Bun's Redis client does not follow cluster redirects. For key commands on a cluster, use `ioredis.Cluster` directly. The stock Nest Redis transport creates a plain ioredis client.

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

During Nest shutdown, the cron registry, PostgreSQL notification registry and each module-managed Redis subscriber stop accepting work and wait up to five seconds each for running handlers. Return a promise for work that needs to finish. A timeout logs a warning and lets shutdown proceed. Remaining promises can outlive their connections.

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

// Without sessionId, a token issued to one user is valid for every other user.
const csrfToken = Bun.CSRF.generate(csrfSecret, { sessionId });
const valid = Bun.CSRF.verify(csrfToken, { secret: csrfSecret, sessionId });

await Bun.s3.write('reports/summary.json', JSON.stringify(summary));
```

## Compatibility limits

The response wrapper supports connect-style middleware that listens for `finish` and `close` or replaces `writeHead`, `write` and `end`. Integration tests on Nest 11 and 12 cover Helmet, cookie-parser, `@nestjs/swagger`, `@nestjs/passport` with local, JWT and session login, express-session, compression, `@nestjs/throttler` and nestjs-pino. For a complete body, `finish` means the body was handed to Bun. Middleware mounted on a path sees the full `req.url` and `req.path`.

Middleware that reads the Node request stream does not work. This includes multer and proxy middleware. Use `nestjs-bun/multipart` for uploads. `@nestjs/apollo` rejects adapters it does not know, so queries and mutations need a [small driver subclass](MIGRATING-FROM-NODE.md#graphql). GraphQL subscriptions are not supported.

JSON replies use Bun's `application/json;charset=utf-8` (no space before `charset`); compare media types rather than exact header strings.

Node.js can import the package for tooling and unit tests. The first Bun-backed operation throws a `requires the Bun runtime` error.

| Feature | Nest 11 | Nest 12 |
| --- | --- | --- |
| HTTP, native WebSockets, Redis transport, SQL, Redis and cron | 11.0.1+ | 12.6+ |
| SSE disconnect during a guard | Before 11.1.25, the producer may subscribe and is torn down once. From 11.1.25, it stays unsubscribed. | Producer stays unsubscribed |
| Async SSE setup can outlast `serve.idleTimeout` | 11.1.25+. Raise `serve.idleTimeout` for long setup on earlier patches. | Yes |
| `@SseSignal` | 11.2.0+ | Yes |
| `return503OnClosing`, controller-returned web `Response`, Nest cookie decorators and Redis packet metadata | Unavailable | Yes |
| Not-found handler with a global prefix | Nest JSON 404 on all paths | Nest JSON 404 under the prefix and on excluded paths. Bare 404 elsewhere. |

Routes use `path-to-regexp` 8 syntax on both majors.

| Route | Dispatch behavior |
| --- | --- |
| `a/*` | Matches `/a/`, `/a/x` and `/a/x/y`. `/a` returns 404. |
| `*` | Matches all paths including `/`. |
| `a/*/b` | Matches `/a/x/b`. |
| `ab*cd` | `*cd` is a named wildcard. Matches `/abcd`, `/abXcd` and `/abXYZ`. |
| `f/:id?` or `f/:id(\\d+)` | Registration fails. Use braces for optional segments, such as `f{/:id}`. |

For a TypeScript CommonJS consumer, use `module: nodenext` with TypeScript 5.8 or later, or `module: commonjs` with `moduleResolution: node10`. Bundlers can use `moduleResolution: bundler`. TypeScript's `node16` resolution rejects CommonJS imports of this ESM build.

### Building without the HTTP dependency

A runtime flag controls startup. Bun can still hoist external imports out of a dynamically imported local module when bundling a single file. Keep the package installed for runtime switching. To ship without it, use a separate entry point or remove the entire HTTP branch during the build.

```ts
// entry.ts
if (process.env.HTTP_BUILD !== 'excluded' && process.argv[2] === 'on') {
  await import('./http');
}
```

```sh
bun build entry.ts --target=bun --format=esm --external nestjs-bun \
  --define 'process.env.HTTP_BUILD="excluded"' --minify-syntax --outfile=excluded.js
```

Keep all HTTP and testing imports inside the excluded module. Verify the emitted file contains no package imports and run it outside the project without the dependency. CI checks this on supported Bun versions.

### CommonJS with gateways

In a Nest 11 CommonJS app that uses HTTP and WebSocket gateways, compile this entry point and run it with `bun dist/main.js`.

```ts
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from 'nestjs-bun';
import { BunWsAdapter } from 'nestjs-bun/ws';
import { AppModule } from './app.module';

async function main() {
  const app = await NestFactory.create(AppModule, new BunAdapter());
  app.useWebSocketAdapter(new BunWsAdapter(app));
  await app.listen(3000);
}
void main();
```

The release uses an ordered router inside one `Bun.serve` fetch handler. NestJS 10, Redis Cluster routing, Socket.IO long polling on the shared port, and multer storage engines are outside its scope.

## Benchmarks

### Application with Postgres and Redis

[Full results](https://nestjs-bun-120-app-benchmark.seemyslop.online/results.md) · [Raw data](https://nestjs-bun-120-app-benchmark.seemyslop.online/app-benchmark-1.2.0-raw.tar.gz) · [Benchmark run](https://github.com/hasdfa/nestjs-bun/actions/runs/51695556364) · [Method and limits](https://github.com/hasdfa/nestjs-bun/blob/main/bench/app/README.md)

One application with JWT authentication, validation, Postgres and Redis, compared with the same code on Fastify and Node 24. Values are median ratios over ten paired rounds.

| Workload | Requests/s, same drivers | Requests/s, Bun SQL and Redis | Server CPU per request, same drivers | Server CPU per request, Bun SQL and Redis |
| --- | ---: | ---: | ---: | ---: |
| Read cached in Redis | 2.24× | 2.29× | 0.45× | 0.44× |
| List from Postgres | 1.10× | 1.16× | 0.64× | 0.52× |
| Create in Postgres | 1.44× | 1.81× | 0.69× | 0.55× |
| Mixed, 80/15/5 | 1.61× | 1.98× | 0.57× | 0.49× |

Postgres limited the list workload, so throughput rose little there while CPU use fell. Peak memory was 0.42–0.56× of Fastify's. In the mixed workload p99 latency varied too much between rounds to rank the platforms. The server had one CPU core and the databases ran on the same machine, so expect smaller gains over a real network.

### HTTP adapters

[Version 1.5.1 HTTP comparison run and raw data](https://github.com/hasdfa/nestjs-bun/actions/runs/52188996072)

With `BunValidationPipe`, the ValidationPipe workload served 1.49× as many requests per second as with Nest's `ValidationPipe` (range 1.38–1.52×). That is 1.47× `@tsgonest/platform-bun@0.20.0` and 2.21× Fastify on Node 24, which both used Nest's pipe. The DTO has two fields.

With the same pipe everywhere, the 1.5.1 code had a higher paired median throughput than `@tsgonest/platform-bun@0.20.0` on five of six HTTP workloads (1.03–1.09×) and was level on ValidationPipe (0.99×). It won 24 of 30 paired rounds. Against Fastify it served 1.50–2.27× as many requests per second. Fastify had lower median p99 latency on JSON and plain text. Compared with 1.5.0, paired medians ranged from 0.96× to 1.03×, within the variation between rounds. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.5.0

[Version 1.5.0 HTTP comparison run and raw data](https://github.com/hasdfa/nestjs-bun/actions/runs/51809649132)

With `BunValidationPipe`, the ValidationPipe workload served 1.57× as many requests per second as with Nest's `ValidationPipe` (range 1.35–1.66×). That is 1.58× `@tsgonest/platform-bun@0.20.0` and 2.06× Fastify on Node 24, which both used Nest's pipe. The DTO has two fields.

With the same pipe everywhere, the 1.5.0 code had a higher paired median throughput than `@tsgonest/platform-bun@0.20.0` on all six HTTP workloads (1.01–1.11×) and won 27 of 30 paired rounds. ValidationPipe was effectively a tie at 1.01×. Against Fastify it served 1.32–2.51× as many requests per second. Fastify had lower median p99 latency on plain text and ValidationPipe in this run. That ranking has changed between runs on different VMs. Compared with 1.4.0, paired medians ranged from 0.92× on POST JSON to 1.04×. A separate check that swapped the two builds found no consistent difference on POST JSON. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.4.0

[Version 1.4.0 HTTP comparison run and raw data](https://github.com/hasdfa/nestjs-bun/actions/runs/51792606384)

The 1.4.0 code had a higher paired median throughput than `@tsgonest/platform-bun@0.20.0` on all six HTTP workloads (1.02–1.12×) and won 25 of 30 paired rounds. ValidationPipe was close to a tie at 1.02×. Against Fastify on Node 24 it served 1.76–2.28× as many requests per second. The runs do not rank p99 latency against Fastify: on plain text the median ratio was 0.89× for 1.3.0 and 1.13× for 1.4.0, and builds that had not changed moved the same way between the two VMs. Compared with 1.3.0, paired medians ranged from 0.96× to 1.06×, within the variation between rounds. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.3.0

[Version 1.3.0 HTTP comparison run and raw data](https://github.com/hasdfa/nestjs-bun/actions/runs/51773991880)

The 1.3.0 code had a higher paired median throughput than `@tsgonest/platform-bun@0.20.0` on all six HTTP workloads (1.01–1.12×) and won 24 of 30 paired rounds. ValidationPipe was effectively a tie at 1.01×. Against Fastify on Node 24 it served 1.73–2.67× as many requests per second. Compared with 1.2.0, paired medians ranged from 0.96× to 1.01×, within the variation between rounds. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.2.0

[Version 1.2.0 HTTP comparison run and raw data](https://github.com/hasdfa/nestjs-bun/actions/runs/51654632858)

The 1.2.0 code had a higher paired median throughput than `@tsgonest/platform-bun@0.20.0` on five of six HTTP workloads (1.02–1.16×) and was level on plain text (0.99×). It won 20 of 30 paired rounds. Against Fastify on Node 24 it served 1.50–2.56× as many requests per second. Fastify had lower p99 latency on plain text and POST JSON. Compared with 1.1.1, paired medians ranged from 0.94× to 1.03×. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.1.1

[Version 1.1.1 HTTP comparison and raw data](https://nestjs-bun-http-ff110d5.seemyslop.online/) · [Benchmark run](https://github.com/hasdfa/nestjs-bun/actions/runs/51373810885)

The 1.1.1 code led `@tsgonest/platform-bun@0.20.0` in median throughput on all six HTTP workloads and won 24 of 30 paired rounds. The ValidationPipe gap was only 0.15%, effectively a tie. Each workload used a separate GitHub-hosted VM with Nest 12.6.3, Bun 1.5.0 and 128 HTTP/1.1 connections.

### Version 1.1.0

[Version 1.1.0 HTTP comparison](https://github.com/hasdfa/nestjs-bun/blob/main/bench/HTTP-1.1.0.md) · [Interactive charts](https://nestjs-bun-110-http-4596811.seemyslop.online)

Across six Nest 12.6.3 workloads, nestjs-bun had the highest median throughput in four. `@tsgonest/platform-bun@0.20.0` led on JSON GET and ValidationPipe. Against Fastify on Node 24, nestjs-bun served 1.41–2.69× as many requests per second by paired median. Fastify had lower p99 latency on JSON GET. Each workload used a separate GitHub-hosted VM and 128 HTTP/1.1 connections.

### Earlier benchmarks

See [native load checks](https://github.com/hasdfa/nestjs-bun/blob/main/bench/SOAK.md) for the sustained workload and Redis recovery test and [endurance checks](https://github.com/hasdfa/nestjs-bun/blob/main/bench/ENDURANCE.md) for two-hour HTTP and WebSocket runs. The comparative measurements below cover the 0.1 release.

With Nest's default body parser enabled, `nestjs-bun` served a median 28,461 text requests/s, 28,547 JSON requests/s, and 24,315 params-and-query requests/s. The paired median throughput ratios against Fastify on Node 24 were 2.254×, 2.501×, and 2.167×.

`nestjs-bun` was slower than `@tsgonest/platform-bun@0.19.0` on text, JSON, and middleware + guard + interceptor (paired medians 0.915×, 0.932×, 0.897×, below 1.0 in every round) and on par on params + query, POST JSON, and POST + ValidationPipe (0.979×, 1.064×, 0.981×, with round ranges spanning 1.0). Against `nestjs-platform-bun@0.1.0` it was faster on POST JSON (2.449×) and POST + ValidationPipe (1.652×) and on par on the other four HTTP workloads (0.917–1.075×). It was faster than `@nathapp/nestjs-platform-bun@0.1.1` on all six (1.619–2.277×). Throughput across the six HTTP workloads was 0.508–0.824× raw `Bun.serve`.

In the Postgres query workload, Bun SQL reached 0.803× of postgres.js (range 0.701–0.940×) and was on par with pg (1.075×, range 0.938–1.177×). Bun Redis reached 1.538× of ioredis (range 1.281–1.928×).

Native WebSocket fan-out reached 86,850 deliveries/s, on par with Zaki's native adapter and Bun's platform-ws loop given the variation across rounds. The paired medians were 0.931× and 0.949×, with ranges of 0.867–1.170× and 0.920–1.052×.

Measurements ran over loopback on a single shared VPS with two CPUs allotted to the server. WebSocket fan-out used stop-and-wait publication to 1,000 subscribers. The native HTTP routes experiment compared parser-disabled builds. Paired throughput was 1.040× on text, 0.990× on JSON, and 0.988× on params and query. The roadmap requires 1.100× on all three workloads. [Full results and reproduction commands](https://github.com/hasdfa/nestjs-bun/blob/main/BENCHMARKS.md)

## Roadmap

Future work includes cross-process WebSocket topics through Redis, native CookieMap access, and S3 and cache modules.
