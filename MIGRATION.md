# Upgrading from 0.3.0 to 1.0

Keep your current Nest major version. Bun 1.4.3 or later and Nest `^11.0.1` or `^12.6.0` are supported. Use matching versions of the Nest packages in your app.

## Install

Install from the public npm registry.

```sh
bun add --exact nestjs-bun@1.0.0
```

If you used a scoped build, remove it and change the import prefix to `nestjs-bun` throughout the application, including subpaths. Remove any registry settings and CI credentials dedicated to that build. Keep a single installed copy so the test helper and WebSocket adapters recognize the HTTP adapter instance.

## Check the application

- Use the root entry for HTTP. The `/multipart`, `/testing`, `/sql`, `/redis` and `/cron` entries need no additional Nest packages. Install `@nestjs/websockets` for `/ws` or `@nestjs/microservices` for `/microservices`.
- For TypeScript, install `@types/bun`, enable `experimentalDecorators` and `emitDecoratorMetadata`, and typecheck the app. CommonJS and ESM consumers can use `module: "NodeNext"` with TypeScript 5.8 or later. Run the application with Bun. Importing the package under Node is supported for tooling.
- Keep existing Sentinel settings for one-time master discovery. To follow master changes, set `sentinelFailover: true` alongside `sentinel` on each `BunRedisClient` and `BunRedisServer`. This option applies only to the transport. An interrupted RPC can already have changed server state. The transport does not replay it. Check idempotency before enabling application retries.
- Socket.IO on the shared port and Bun’s HTTP/2 and HTTP/3 options remain experimental. The `/socket.io` entry requires `@nestjs/websockets`, `@nestjs/platform-socket.io`, `socket.io@^4.8` and exactly `@socket.io/bun-engine@0.1.2`. Configure clients with `transports: ['websocket']`.

Before rollout, start the app, check a real HTTP request and exercise the transports it uses. Verify graceful shutdown with `await app.close()`. If you need to roll back, remove any 1.0-only options and restore the previous manifest and lockfile, then run `bun install --frozen-lockfile`.
