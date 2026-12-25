# Application benchmark

Measures what an existing NestJS application gains by moving from Node.js with Express or Fastify to nestjs-bun. The application has a JWT guard, `ValidationPipe`, Postgres and Redis. It is a reduced form of [examples/api](../../examples/api).

## Variants

All variants run the same compiled modules, controllers, DTOs, guard and service. Only the adapter and the two driver classes differ.

| Variant | Runtime | Adapter | Drivers |
| --- | --- | --- | --- |
| `node-express` | Node | Express | pg, ioredis |
| `node-fastify` | Node | Fastify | pg, ioredis |
| `bun-express` | Bun | Express | pg, ioredis |
| `nestjs-bun` | Bun | nestjs-bun | pg, ioredis |
| `nestjs-bun-native` | Bun | nestjs-bun | Bun SQL, Bun Redis |

- `nestjs-bun` against a Node variant shows the change of runtime and adapter with the same drivers.
- `nestjs-bun` against `bun-express` shows the adapter alone.
- `nestjs-bun-native` against `nestjs-bun` shows the drivers alone.

## Scenarios

| Scenario | Request | Work |
| --- | --- | --- |
| `cached` | `GET /notes/:id` | One Redis read, over 100 notes |
| `list` | `GET /notes?limit=20` | One Postgres query, never cached |
| `create` | `POST /notes/:id/comments` | One insert, then one cache delete |
| `mixed` | 80% `cached`, 15% `list`, 5% `create` | Creates invalidate the notes that are read, so some reads miss the cache |

## Run it

You need Linux, Docker, four CPUs, Bun 1.5.0, Node 24.21.0 and [oha](https://github.com/hatoo/oha) 1.17.0 on `PATH` or in `OHA`.

```sh
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd bench/app
bun bench/app/run.ts parity         # only compare the replies of all variants
bun bench/app/run.ts mixed --smoke  # one round of 1 second, to check that it works
bun bench/app/run.ts mixed          # one scenario, about 16 minutes
bun bench/app/summarize.ts bench/app/results/mixed-*
```

The runner starts its own Postgres and Redis containers with generated passwords and no published ports, and removes them at the end.

For numbers worth quoting, start the [Application benchmark workflow](../../.github/workflows/app-benchmark.yml). Each scenario gets its own VM and measures all variants there. Compare variants within a scenario, never absolute numbers between scenarios, because the VMs can have different CPUs.

## Method

- **Parity first.** Each variant must return the same status, body and headers for 21 requests that cover success, 400, 401 and 404. The check ignores `Date`, connection headers, optional whitespace in `Content-Type`, generated IDs and times, and the parser's message for malformed JSON. A difference stops the run.
- **Rounds.** Ten rounds. Each variant takes each position in the order twice.
- **Each run.** Reseed the database, empty Redis, start a new server process, warm up for 5 seconds, measure for 10 seconds with 64 keep-alive connections. Warmup is stored in its own directory, and the summary does not read it.
- **Validity.** One error, timeout or unexpected status in warmup or measurement invalidates the run. So does a generator that used more than 70% of its CPU, or a rate above half of what the generator reaches against a static server with replies of the same size.
- **Generators.** oha sends the single-request scenarios. It cannot mix methods, so `mixed-load.ts` sends the mixed workload with a fixed random seed. The static server check covers both.
- **Server cost.** CPU time is user plus system time of the server process in the measured phase. Peak RSS is the kernel's high-water mark, reset after warmup.
- **Summary.** Ratios are computed within each round. The table shows their median and the lowest and highest round.

These settings are equal for all variants: SQL text, prepared statements, 10 Postgres connections, one Redis connection, a 5 second statement timeout, a 60 second cache lifetime, HS256 tokens, no request logging and `NODE_ENV=production`. Express runs without `ETag` and `X-Powered-By`, because the other platforms do not send them.

## Limits

- **Everything shares one VM.** The server gets one core, Postgres and Redis two, the load generator one. They still share memory bandwidth, CPU caches and possibly physical cores, and the network is loopback. The databases answer faster than over a real network, so the platform's share of each request is larger than in most deployments. Expect smaller gains there.
- **The databases can be the limit.** When the summary shows server CPU use well below 100%, the variants waited for Postgres or Redis. Then compare CPU per request, because requests/s understates the difference.
- **One core for the server.** Garbage collection and JIT threads compete with requests. A process with spare cores can behave differently.
- **Closed loop.** Each connection waits for its reply, so latency is measured at full load and at a different rate for each variant. It is not the latency at a fixed request rate.
- **Drivers keep their defaults** apart from the settings above. Bun Redis pipelines commands automatically and ioredis does not.
- **Faster variants write more.** In `create` and `mixed` a faster variant inserts more rows in the same time, so its table and indexes are slightly larger by the end of the run.
- **Short runs.** Ten seconds do not show memory growth over hours.
- **Small application.** Slow queries, large replies or CPU work in handlers reduce the platform's share further.
