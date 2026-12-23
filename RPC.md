# Graceful Redis transport shutdown

`BunRedisServer` closes immediately by default. To give accepted requests and events time to finish, configure the server at startup. The same options work with Nest 11 and 12.

```ts
import { NestFactory } from '@nestjs/core';
import { BunRedisServer } from 'nestjs-bun/microservices';
import { AppModule } from './app.module.js';

const strategy = new BunRedisServer({
  url: Bun.env.REDIS_URL,
  gracefulShutdown: true,
  gracePeriod: 5000,
});

const service = await NestFactory.createMicroservice(AppModule, { strategy });
await service.listen();

// In the shutdown coordinator, before closing shared pools or client connections
await service.close();
```

With graceful shutdown enabled, `gracePeriod` defaults to 10,000 milliseconds. Use an integer between 0 and 2,147,483,647. Zero closes immediately. Further calls to `strategy.close()` during the wait share the same deadline. Wait for close to finish before listening again.

- The server stops admitting messages when the strategy starts closing. It waits for accepted asynchronous deserializers, processing hooks, handler promises, observable streams and the final reply publication. Return the promise or observable from the handler so the server can track it.
- Messages published during the wait may still reach Redis subscribers and be ignored. A publish acknowledgment does not guarantee client receipt. Stop producers first and give callers their own deadlines.
- When the deadline expires, the server logs a warning, cancels remaining observable subscriptions and closes the links. A running promise may still change application state. Returning an observable after that point cannot start a new subscription.
- A Sentinel promotion can interrupt an accepted request. Replies stay bound to the original connection. The server does not replay a request or send an old reply through the new master. Use idempotent handlers before adding retries.

The deadline covers the server's handler wait. Client shutdown, other Nest lifecycle hooks and connection teardown have their own timing. If a dependency closes in an earlier hook or belongs to another application, call `await strategy.close()` from the process coordinator before shutting down that dependency. The Redis module's own Pub/Sub drain is separate.

Processing start hooks should return the continuation promise, for example `strategy.setOnProcessingStartHook((_transport, _context, run) => run())` on Nest versions with that API. If a custom hook defers the continuation, it must handle rejection of the promise it starts. Older Nest releases can leave such rejections unobserved.
