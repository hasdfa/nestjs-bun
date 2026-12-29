# Changelog

## Unreleased

Security fixes:

- Middleware bound to patterns such as `files/{:id}` or `files/*path`, or to a regular expression such as `/^\/admin\/.*/`, did not run for `/files/` or `/admin/`, although a wildcard route could answer it.
- `exclude('files')` also skipped the middleware for `/files/` when only a wildcard route such as `files/{*path}` answers it. This needs Nest 11.2.10 or later. Earlier versions do the same on Express.
- JSON bodies and WebSocket or Socket.IO messages nested deeper than 5000 levels are refused. On Bun, a small message of this kind could block the server for seconds when it was echoed, logged or repeated in an error reply. HTTP answers 400, `BunWsAdapter` ignores the message and `BunIoAdapter` closes the connection.
- An empty port or `serve.unix` no longer drops the hostname and listens on every interface.
- Empty `httpsOptions` or `serve.tls` now stop startup instead of serving plain HTTP. Pass `undefined` to turn TLS off.
- `enableCors()` allows credentials only for `credentials: true`, as on Express. The string `'false'` enabled them.
- Close files and streams passed to a response that was already sent or cannot have a body. Each such request left a file open.
- Stop a source piped to `res.raw` when the reply has no body, such as for `HEAD`. A source that is still running after 10 seconds is cut off.
- Fix high CPU use when multipart part headers arrive in very small chunks.
- `BunValidationPipe` reused the first instance of a constraint class from the class-validator container if the class was named `CustomConstraint`.
- Reject Redis request ids longer than 256 characters, like Nest 12. Every streamed reply repeats the id.
- Keep the Redis password out of pattern subscription errors.
- Route `CONNECT` requests by their full target. The first path segment could be dropped, which could bypass path rules in `wrapDispatch`.
- Report malformed content types of uploaded files as `text/plain`, as Multer does.
- Require `path-to-regexp` 8.4.0, because 8.3.0 has known vulnerabilities.
- Bind the tokens of the CSRF example to a session. A token of one user was valid for every other user. Check your code if you copied the example.
- Build the npm package separately from its smoke test, and verify its checksum before publishing.

Other fixes:

- Keep reconnecting Redis pattern subscriptions after a temporary refusal, such as `max number of clients reached`, and when a pattern is not well-formed Unicode.
- Answer Redis requests with a numeric id.
- `BunSqlModule` disconnects queries that are still running five seconds after shutdown starts closing its pools.
- An async CORS origin check that rejects behind an options delegate now answers with an error instead of leaving the request open.
- `BunValidationPipe` failed the first request with a `TypeError` if a rule returned a thenable without `catch()`.
- Warn at startup when a Socket.IO gateway on the shared port sets `allowRequest` or `verifyClient`, which Nest before 11.2.10 ignores on a second gateway with the same path.
- `req.socket.encrypted` is `true` on TLS connections whose `Host` header is missing or invalid.
- The tracing, gateway and note cache examples handle invalid `Host` headers and IDs in upper case.

Performance:

- Find dynamic routes and mounted middleware by their whole literal prefix. With 100 routes under a shared prefix such as `/api`, the lookup is several times faster.
- Reduce the work for empty and `Buffer` replies, idle WebSocket clients, uploads that arrive in one chunk, and escaped forms in other charsets than UTF-8.

## 1.5.1

Security-relevant fixes:

- `BunValidationPipe` with `whitelist` removed the unknown fields of nested objects too early. A condition or rule of the parent that reads such a field could accept a body that `ValidationPipe` rejects. The fields also disappeared when `@ValidateIf()` skipped the nested object.
- `BunValidationPipe` ignored options that a subclass sets after `super()`, and methods that it overrides with class fields.
- `BunValidationPipe` kept the first instance of a constraint class from the class-validator container and used it for later requests.
- `enableCors({ origin: undefined })` allowed every origin. It now sends no CORS headers, as on Express.
- With `strictTrailingSlash`, middleware bound with `forRoutes(Controller)` did not run for the root route of the controller.

Validation:

- Errors of conditions, rules and DTO constructors are no longer hidden by a second attempt.
- `@Type()` functions run for each value. One that throws no longer breaks requests without its field.
- Pipes share the rules they have read, so request-scoped pipes neither read them again nor use more memory with each request.

HTTP:

- Decode gzip, deflate and Brotli bodies, and bodies in the charset they declare. Unknown encodings and charsets get 415.
- Answer 413 to URL-encoded bodies with more than 1000 fields. The rest was dropped without an error.
- `app.use()` accepts lists of paths and regular expressions. Such middleware ran for every path.
- Support `next('route')`, and a trailing slash after optional route groups.
- Encode the `Location` header, keep `rawBody` when parsing fails, and send error replies as JSON on routes with another `@Header('content-type')`.
- Call the error handler of a `StreamableFile` that fails while it is sent, and check that the file can be read on HEAD requests.

Uploads:

- `fileFilter` and storage callbacks can read the text fields sent before the file. Skipped files no longer count towards `maxCount` and `fileSize`.
- The default type of a file is `text/plain`, other `multipart/*` types get 415, and declared charsets and `%22` in file names are decoded.

WebSocket:

- Numeric `@SubscribeMessage()` patterns work with `BunWsAdapter`, and `client.close()` without a code sends none.
- Socket.IO on the shared port provides `request.socket`, relative request URLs and the `initial_headers` and `headers` hooks.

## 1.5.0

- Add `BunValidationPipe` in `nestjs-bun/validation`. It takes the options of `ValidationPipe`, reads the rules of each DTO class once and leaves error replies unchanged.
- Document validation with Zod on Nest 11 and 12.
- Reduce the work per request for URL parsing and mounted middleware.

## 1.4.0

- Add `drainResponse` to `BunAdapter`. It builds the reply to requests refused during shutdown, which was always plain text.
- Send `Connection: close` with those replies, as Express and Fastify do.
- Route the full path when the `Host` header is invalid or missing. Previously the first path segment was dropped, so `GET /x/items` ran the route for `/items` and could pass a path rule in a proxy or in `wrapDispatch`.
- Ignore a raw `#` and everything after it when matching a request path.
- Return a rejected promise from `waitForDispatches()` instead of throwing when tracking or draining is not active.
- Keep every `serve` option optional in projects that do not load Bun's global types.

## 1.3.0

- Export `getRedisToken`, `getRedisPubSubToken` and `getSqlToken`, so that `useFactory` providers can inject module connections.
- Set `req.route.path` to the matched route pattern before guards and handlers run. It is empty when no route answered the request.
- Add a library compatibility table and an OpenTelemetry tracing recipe to the migration guide, tested on Nest 11 and 12.
- Document how Drizzle's `bun-sql` driver differs from `node-postgres`, including JSON columns stored as strings, with a tested workaround.
- Add an application benchmark with Postgres and Redis against Express and Fastify on Node.js.

## 1.2.0

- Add `authorize` to `BunWsAdapter`. It checks WebSocket handshakes before the upgrade, with a chosen rejection status, a timeout and a typed `client.identity`.
- Support Node response events and middleware that replaces `writeHead`, `write` or `end`. Swagger UI, express-session, Passport sessions, compression and nestjs-pino now work on Nest 11 and 12.
- Add `res.write()`, `res.writeHead()`, `res.type()`, `res.redirect(url)`, `req.path` and `req.connection`.
- Send every kind of reply through a replaced `res.end`. Previously JSON and streamed replies bypassed it. `res.end()` now also closes a stream started through `res.raw`, where it did nothing before.
- Behind middleware that replaces `writeHead`, `write` or `end`, `getHeader('set-cookie')` returns an array when several cookies are set, as in Node.
- Accept a status message in `res.raw.writeHead()`.
- Warn at startup when a gateway sets `verifyClient` or `allowRequest` and an early Nest 11 release would ignore it.
- Connect the first `RedisPubSub` subscription when `enableOfflineQueue` is `false`.
- Restore the `error` text in upload error replies on Nest 11, and warn when `useBodyParser()` gets an unsupported type.
- Add a guide for moving from Express or Fastify, and an example application tested end to end in Docker.

## 1.1.1

- Cache route candidates for native GET requests and speed up routes with a single trailing parameter.
- Reduce work when parsing request bodies, reading headers and query parameters, and creating JSON or text responses.
- Add regression tests for middleware order, injected requests, body setter errors, and header changes during JSON serialization.

## 1.1.0

- Support an HTTP dispatch wrapper and bounded shutdown across Nest 11 and 12. Add optional graceful shutdown to Redis servers.
- Add opt-in body parser selection, global not-found handling, strict trailing slashes, explicit HEAD precedence, JSON media types and static response headers.
- Expose the socket peer address and preserve native web responses in direct adapter replies.
- Add non-overlapping interval jobs and application migration examples for PostgreSQL.
- Exercise HTTP-only pnpm consumers, mixed listeners, multi-port shutdown and background handlers using shared connections.

## 1.0.0

- Stabilize the documented HTTP/1, WebSocket, multipart, SQL, Redis, microservice, cron and testing APIs for Nest 11 and 12. See [migration from 0.3](MIGRATION.md).
- Add opt-in Sentinel master tracking to the Redis transport with `sentinelFailover: true`. Discovery remains one-shot by default and for module-injected clients.
- Clear stale file headers before handling a `StreamableFile` error so clients can read the failure response and caches do not retain it.
- Fix Socket.IO adapter declarations for Nest 11 projects that check dependency types. The shared-port Socket.IO adapter and HTTP/2 and HTTP/3 options remain experimental.
- Test the published entry points, repeated Redis disconnects, Sentinel promotion and long-lived HTTP and WebSocket traffic.

## 0.3.0

- Settle early raw response failures, propagate request cancellation and match empty trailing wildcards in routes, middleware and prefix exclusions.
- Bound native WebSocket work per client, disconnect overloaded clients, drain sockets during graceful shutdown and reject Socket.IO timer overflow.
- Restore Redis subscriptions across reconnects, limit pending RPCs, time out idle requests and tear down streaming replies on shutdown.
- Reject duplicate Redis connections and drain active cron, notification and Redis module handlers before closing connections.
- Test Bun 1.5.0 and the scoped package archive in CI.

## 0.2.0

- Support NestJS 11.0.1 and later in the 11.x series, including early Nest 11 SSE and Redis transport behavior.
- Load the ESM package from CommonJS apps running on Bun, with TypeScript declarations for all subpaths.
- Allow imports on Node.js and throw a clear runtime error on the first Bun-backed operation.
- Support `@Render()`, `setViewEngine()`, `setBaseViewsDir()`, and `setLocal()` with Express-style template engines.
- Add Nest file upload interceptors with streaming disk storage, memory storage, multipart limits, and cleanup.
- Add Redis glob subscriptions and wildcard request and event patterns to the Bun Redis server.
- Add one-shot Sentinel master discovery for the Redis module and transport.
- Native `BunWsAdapter` acknowledges requests with a string or finite numeric `id`. Existing clients sending such an `id` now receive `{id,data}` for non-event return values.
- Native WebSocket exception frames now reach clients on Nest 11, and an `exception` emitted on the client by a custom filter is sent as a frame on both majors.
- Skip the body parser for GET and HEAD requests arriving through `Bun.serve`.
- Stock Nest WebSocket adapters now fail at startup when they try to attach to the shared Bun HTTP listener.
- Experimental `nestjs-bun/socket.io` adapter for Socket.IO gateways over WebSocket on the shared Bun HTTP port. Requires the optional Socket.IO peers and exactly `@socket.io/bun-engine@0.1.2`.

## 0.1.0

- Bun.serve HTTP adapter with ordered routing, middleware, versioning, streaming, SSE, TLS, static assets, and socketless testing.
- Native WebSocket gateways with isolated topic subscriptions.
- Dependency injection and shutdown for Bun SQL pools, PostgreSQL notifications, and Redis clients.
- Bun Redis microservice transport compatible with Nest's Redis wire format.
- In-process Bun cron integration.
- Reproducible Node and Bun benchmarks, including a separate native-routes experiment.
