# Native load checks

Run from the repository root on Linux with Bun, Docker, util-linux, OpenSSL and oha 1.17.0 on PATH. The full profile needs six available CPUs. The smoke check needs two. Both use the local release build and disposable test services.

```sh
bun install --frozen-lockfile
./scripts/services.sh up
trap './scripts/services.sh down' EXIT
set -a
source "${PLATFORM_BUN_STATE_DIR:-.tmp}/.service-env"
set +a
bun bench/run.ts --quick --soak
bun bench/run.ts --soak
```

The smoke check uses one second each for warmup and measurement. It caps HTTP traffic at 1,000 requests per second to keep the generator within its CPU budget on shared CI runners. Use it to check functionality only.

The full profile warms up each workload for five seconds and measures it for 60 seconds without a request rate cap. It runs JSON, validated POST, PostgreSQL, Redis and native WebSocket fan-out in sequence. The WebSocket publisher waits for all 1,000 subscribers to receive each 256-byte message. A fresh server process handles each workload.

The command exits with an error on failed calibration, failed preflight, unexpected HTTP status, generator error, missing delivery or incomplete measurement. Check the JSON under `bench/results/soak/` for the actual concurrency, generator CPU use, latency percentiles and process memory snapshots. A single run does not establish a memory leak or a capacity guarantee.

## 0.4 reliability baseline

The [December 22 run](results/soak/2026-12-22T17-53-01.347Z.json) used the 0.3.0 runtime, Bun 1.5.0, Nest 12.6.3 and oha 1.17.0 on Linux. On this shared host the server had two CPUs and the generator had four. Other verification work ran concurrently. The generator peaked at 36.1% of its assigned CPU capacity during calibration.

All 4,298,547 HTTP requests across the four measured windows returned the expected status with 128 concurrent connections.

| Workload | Requests/s | p99 (ms) |
| --- | ---: | ---: |
| JSON | 32,415 | 14.73 |
| Validated POST | 10,802 | 24.63 |
| PostgreSQL | 7,006 | 53.55 |
| Redis | 21,407 | 32.38 |

All 1,000 WebSocket subscribers received all 4,640 publications. The p99 time to deliver one publication to the whole group was 24.47 ms.

With the same disposable Redis fixture, run `bun test test/microservices/redis-recovery.test.ts` to check ten consecutive subscriber disconnects. The test interrupts one in-flight request per cycle, waits for both transports to reconnect and verifies ten fresh requests. It covers subscription recovery while the Redis master stays available.

## 1.0 release candidate

On December 22, the [release candidate](results/soak/2026-12-22T23-20-52.347Z.json) ran on Bun 1.5.0, Nest 12.6.3 and oha 1.17.0 with 128 HTTP connections. All 4,768,825 measured HTTP requests returned the expected status. All 1,000 WebSocket subscribers received all 5,838 publications, giving 5,838,000 deliveries. The WebSocket p99 measures time until the last subscriber received a publication.

| Workload | Requests or deliveries/s | p99 (ms) |
| --- | ---: | ---: |
| JSON | 34,701 | 14.36 |
| Validated POST | 11,617 | 23.77 |
| PostgreSQL | 6,991 | 62.56 |
| Redis | 26,155 | 14.78 |
| WebSocket fan-out | 97,296 | 19.48 |

During an [earlier run](results/soak/2026-12-22T23-12-52.235Z.json), local test suites and TypeScript builds shared the host. All 3,194,900 HTTP requests and 4,155,000 deliveries succeeded. JSON throughput was 22,714 requests/s. The table uses the repeat run after those jobs finished. Two low-rate endurance checks ran throughout both measurements. Host contention varies, so these runs cannot establish a speedup over earlier versions.
