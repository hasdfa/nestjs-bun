# HTTP lifecycle and installation

## Observe dispatch

`wrapDispatch` builds one function per adapter. It runs before body parsing, middleware, guards and controllers, including requests made by `inject()`. The wrapper receives the original Request and an optional native server. Pass both arguments through. Upgrades and Socket.IO requests intercepted by the shared listener bypass the wrapper, as do requests rejected by Bun or the drain gate.

Bun leaves `request.url` relative, such as `/users?page=2`, when the `Host` header is missing or invalid, and `new URL(request.url)` then throws. Use `URL.parse(request.url)` in `wrapDispatch`, `drainResponse` and `authorize`, and handle `null`.

```ts
import { BunAdapter } from 'nestjs-bun';

let active = 0;
const adapter = new BunAdapter({
  drainTimeoutMs: 10_000,
  wrapDispatch: next => async (request, server) => {
    active++;
    try {
      return await next(request, server);
    } finally {
      active--;
    }
  },
});
```

Connect middleware's `next()` returns immediately. To record the selected status from middleware, call `next()` and then read `(await res.result()).status`. The result is a web Response or a promise for one. The body can still be streaming. Neither a disconnect nor a forced stop guarantees settlement when a handler never produces a response. Avoid reading the body from instrumentation. Use `req.native.signal` for cancellation and keep cleanup in the operation's own `finally` block. An early response or work detached from the returned promise needs its own lifetime management.

Bun's `serve.idleTimeout` uses seconds. A slow admin route can call `req.socket.setTimeout(60_000)` before waiting for a long query. The adapter rounds milliseconds up to whole seconds for Bun. Set an independent deadline for the query. SSE setup can also take longer than the idle budget, especially on older Nest 11 patches.

## Coordinate several ports

Configure every adapter with a finite `drainTimeoutMs` as shown above. Each adapter binds one listener. Create a separate Nest application and adapter per port. Provide shared data clients through a process-owned value without Nest shutdown hooks. On a partial startup failure, close all created applications, including the one whose bind failed, before releasing the shared client.

```ts
import type { INestApplication } from '@nestjs/common';
import type { BunAdapter } from 'nestjs-bun';

function coordinate(
  ports: { app: INestApplication; adapter: BunAdapter }[],
  stopWorkers: () => Promise<void>,
  closeShared: () => Promise<void>,
) {
  let stopping: Promise<void> | undefined;
  async function stop() {
    for (const { adapter } of ports) adapter.beginDrain();
    const results = await Promise.allSettled([
      Promise.resolve().then(stopWorkers),
      ...ports.map(async ({ adapter, app }) => {
        await Promise.all([adapter.waitForDispatches(), adapter.close()]);
        await app.close();
      }),
    ]);
    const failures = results.filter(r => r.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(r => r.reason));
    await closeShared();
  }
  return () => stopping ??= stop();
}
```

Register one process signal handler that calls the returned function and handles errors. Avoid a second shutdown handler per application. On Nest 11, call `beginDrain()` explicitly before closing. On Nest 12 the adapter also calls it from `beforeClose()` when `drainTimeoutMs` or Nest's `return503OnClosing` is set. Call it for every port before awaiting any hooks.

- `beginDrain()` is idempotent and returns immediately. New HTTP requests and shared-port upgrades receive 503 while the listener remains open. Once native stop starts, new connections can fail at the TCP level.
- Closing the listener refuses requests in the same way, also without `drainTimeoutMs` and with `return503OnClosing: false`. This affects requests that arrive on connections opened earlier. They skip `wrapDispatch`, so count or log them in `drainResponse`.
- Refused requests get a plain text 503 with `Connection: close`, so that clients reconnect to another instance. Set `drainResponse` to use your own format. It runs before middleware and filters, so build the reply from the request alone, and return a new `Response` each time. The adapter adds `Connection: close`. If the function throws or returns anything else, the error is logged and the default reply is sent.

  ```ts
  new BunAdapter({
    drainTimeoutMs: 10_000,
    drainResponse: () => Response.json(
      { statusCode: 503, message: 'Service Unavailable' },
      { status: 503, headers: { 'retry-after': '5' } },
    ),
  });
  ```
- `drainTimeoutMs` accepts integers from 0 to 2,147,483,647. The budget starts at the first drain or listener close. Without it there is no HTTP deadline. With it the listener tracks pending dispatches across client disconnects and waits for Bun to finish sending bodies. Even if a Nest hook stalls, the deadline starts native shutdown. The server logs outstanding counts when it has to force connections closed. Rebinding starts a fresh cycle.
- With tracking configured, call `adapter.waitForDispatches()` after `beginDrain()` and before rebinding. It waits for the admitted dispatches in that cycle, even after the socket deadline or immediate force. Rebinding does not change a previously returned promise. This wait has no time limit. If a handler can stall indefinitely, enforce an overall process deadline and report that the shutdown failed instead of closing resources underneath active work.
- Nest's `forceCloseConnections: true` skips the wait at listener close. Otherwise native WebSocket clients get code 1001 and up to one second to disconnect within the remaining budget. A separate WebSocket port has its own lifecycle. With [`authorize`](README.md#authorize-connections), `beginDrain()` also refuses its handshakes and `waitForDispatches()` covers its checks.
- This limits the listener only. A timeout cannot stop arbitrary JS, transactions or Nest hooks. Use a supervisor for the whole process deadline. Drain consumers before dependencies. When HTTP must finish before Nest destroys providers, await both the listener close and the dispatch wait before `app.close()`. See [background handlers](DATA.md) and [Redis transport](RPC.md).

For a staged rollout, enable one instance first. Compare accepted requests, completed responses, 503s, timeouts and outstanding work during SIGTERM. Test with slow clients. Roll back by removing new options and restoring the previous manifest and lockfile. Migrate workers and SQL separately.

## Multiple server implementations

Keep Bun's native Request, Response and Headers in shared processes. For example, pass `overrideGlobalObjects: false` to `serve()` from `@hono/node-server`. If another server replaces web globals unconditionally, run it separately. The mixed listener test checks both import orders, three Set-Cookie fields and a static file.

## HTTP-only pnpm projects

Install `nestjs-bun` from npm. Keep `@nestjs/common` and `@nestjs/core` on matching versions. Install `reflect-metadata`, `rxjs` and TypeScript's `@types/bun` explicitly. The HTTP adapter does not require the other transports.

The CI smoke test installs the built tarball with automatic peers enabled and disabled, then repeats each install with a frozen lockfile. It does not depend on registry credentials.
