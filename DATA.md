# Background work and PostgreSQL migration

## Sub-minute workers

Use `@Interval(ms)` for a fixed cadence and `@Cron(expression, options)` for calendar schedules. Register the provider in a module that imports `BunCronModule`.

```ts
import { Injectable, Module } from '@nestjs/common';
import { BunCronModule, Cron, Interval } from 'nestjs-bun/cron';
import { BunSqlModule, InjectSql } from 'nestjs-bun/sql';

@Injectable()
class Workers {
  constructor(@InjectSql() private readonly sql: Bun.SQL) {}

  @Interval(1_000)
  async checkQueue() {
    await this.sql`SELECT count(*) FROM jobs WHERE state = 'queued'`;
  }

  @Interval(10_000)
  async removeExpired() {
    await this.sql`DELETE FROM jobs WHERE expires_at < now()`;
  }

  @Cron('0 * * * *', { tz: 'Europe/Berlin' })
  hourly() { console.log('hourly check'); }
}

@Module({
  imports: [BunCronModule, BunSqlModule.forRoot({ url: Bun.env.DATABASE_URL })],
  providers: [Workers],
})
export class JobsModule {}
```

Choose one schedule per method. The interval accepts an integer from 1 to 2,147,483,647 milliseconds. The first call occurs after one interval. A tick during a running invocation is skipped. Failures are logged and the next tick can run. Await or return all work so the scheduler can track it. Each provider instance has its own timers. Other methods and other processes can run concurrently. Use application-level coordination for shared work.

## Shutdown order

Cron and interval jobs share a registry. PostgreSQL notification handlers share another. Each module-managed Redis connection drains its own exact and pattern subscriptions. When Nest reaches a registry's `beforeApplicationShutdown`, it stops accepting work and waits up to five seconds for active handlers. On timeout it logs one warning and continues. A handler that continues running can lose access to its dependencies.

Nest runs `onModuleDestroy` before those hooks. Keep pools and publishers that handlers need available through the drain phase. The SQL and Redis modules close their connections in `onApplicationShutdown`. The SQL module gives running queries five more seconds, then disconnects. Nest can visit modules sequentially. The five-second budgets can add up, and other registries may still accept work until their hooks run. For multiple applications in one process, have the process owner stop intake on all listeners and workers, enforce a single overall deadline and close shared resources last.

For a manually owned subscriber, wait for the handlers before closing its connections. The first `drain()` call sets the deadline, with a default of 5,000 ms and a range of 0 through 2,147,483,647 ms. Later calls share the pending or completed drain. Closing alone skips the wait. The publisher belongs to the caller.

```ts
import { RedisPubSub } from 'nestjs-bun/redis';

const url = Bun.env.REDIS_URL;
const client = new Bun.RedisClient(url);
const topics = new RedisPubSub(client, { url });

async function shutdown() {
  try {
    await topics.drain(2_000);
    await topics.close();
  } finally {
    client.close();
  }
}
```

## Moving from postgres.js to Bun.SQL

`BunSqlModule` injects the native client. Keep mapping decisions in the application. The [example boundary](https://github.com/hasdfa/nestjs-bun/blob/main/test/sql/driver-boundary.ts) and [PostgreSQL 18 tests](https://github.com/hasdfa/nestjs-bun/blob/main/test/sql/driver-boundary.test.ts) exercise both drivers. Start with one pool and switch workers separately. Keep the previous driver available for rollback until the checks match your production queries.

### Errors

`postgresFailure(error)` first checks the driver's error class, then reads Bun's `errno` and postgres.js's `code` for a five-character SQLSTATE. It reads `constraint` or `constraint_name` and retains the original error as `cause`. Propagate unknown exceptions. Match only a known constraint when treating a duplicate as success.

| SQLSTATE | Example | Recovery decision |
| --- | --- | --- |
| 22012 | Division by zero | Fix the data or query before retrying. |
| 57014 | Statement timeout or cancellation | Honor cancellation and check the remaining deadline. |
| 55P03 | Lock acquisition timed out | For idempotent work, retry the whole transaction with bounded backoff. |
| 23505 | Unique key violation | Check the constraint and previously stored value before recognizing a duplicate. |

### Column names and values

Prefer distinct aliases such as `SELECT large_integer AS "largeInteger" FROM records`. For existing snake-case queries, run `camelRow` on each untransformed row at the application boundary. It converts underscores followed by lowercase ASCII letters at the top level, preserves nested JSON and throws on collisions such as `my_key` and `myKey`. Keep the original result for `count`, `command` and optional `columns` metadata. Two identical names in a SQL projection can already have overwritten one another before mapping.

On Bun 1.4.3 the probe found no `SQL.camel` or `columns` metadata. Bun 1.4.5 and 1.5.0 support native transforms, which can overwrite colliding keys before the application sees them. Use them only for known projections. With default numeric settings, both drivers returned the tested large bigint as a string and the date as a JavaScript Date. Verify your exact types, startup parameters, timezone and transform configuration.

### Civil days

Validate configured regional IANA names on every path into the application, including imported records. The example `region()` accepts only `Europe/Brussels` and `Europe/Berlin`. Replace the list with your approved regions. Resolve historical aliases explicitly using a reviewed mapping and pinned timezone data, or reject them. Never use `resolvedOptions().timeZone` as a portable alias resolver.

At 2026-07-01 22:30 UTC, Brussels is already on July 2. Bun's Intl can retain the spelling `CET` while PostgreSQL interprets it as UTC+01 and counts July 1. Pass the same validated region to Intl and PostgreSQL's `AT TIME ZONE`. Check midnight, winter and both daylight-saving transitions before changing day-based accounting.

## Run the checks

From the repository root with Docker and Bun installed, use a fresh disposable fixture. The calendar test waits for real minute boundaries.

```sh
bun install --frozen-lockfile
./scripts/services.sh up
trap './scripts/services.sh down' EXIT
set -a
source "${PLATFORM_BUN_STATE_DIR:-.tmp}/.service-env"
set +a
bun test test/cron test/sql test/redis/registry.test.ts test/redis/redis.test.ts
```
