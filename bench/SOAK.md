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
