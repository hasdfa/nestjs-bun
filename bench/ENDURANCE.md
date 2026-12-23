# HTTP and WebSocket endurance check

Run from the repository root on Linux with Bun. The driver uses a separate Nest process and the compiled adapters. It starts the existing fan-out fixture in production mode on an ephemeral loopback port. No external services are required.

```sh
bun install --frozen-lockfile
bun run build
bun node_modules/typescript/bin/tsc -p bench/tsconfig.json
bun bench/endurance.ts --quick
bun bench/endurance.ts
```

The quick check lasts ten seconds. The full check keeps one server alive for two hours. Each cycle starts four parallel HTTP requests for text, JSON, route parameters with a query and a validated JSON POST. It also publishes one numbered 256-byte message to eight subscribers. Cycles start about 200 ms apart, with only one cycle in flight. One subscriber reconnects each minute, while seven stay connected.

The driver checks HTTP status, media type and exact response body, and requires one matching WebSocket delivery per subscriber. It fails on timeouts, unexpected closes, missing or duplicate messages, fewer than 90% of planned cycles or an unsuccessful listener shutdown.

The driver prints its output filename at startup and updates the JSON under `bench/.artifacts/endurance/` every minute. Check `complete`, `end` and `errors` before using the results. Each sample records cumulative cycles plus listener RSS in KiB and open descriptor count from Linux procfs. Compare samples after warmup. RSS alone cannot identify a memory leak. This workload exercises HTTP and native WebSockets only, at a deliberately low rate.

## Release verification on December 22–23, 2026

Both processes completed two hours on Bun 1.5.0 and Nest 12.6.3. All response and delivery checks passed, and both listeners shut down cleanly. The baseline uses the 0.3 HTTP and WebSocket code. The candidate includes the file-response fix. Later release changes to Redis and Socket.IO do not participate in this workload.

| Run | HTTP responses | WebSocket deliveries | Subscriber replacements | Slowest cycle |
| --- | ---: | ---: | ---: | ---: |
| [Baseline](results/endurance/2026-12-22T23-07-35.964Z.json) | 143,844 | 287,688 | 119 | 506 ms |
| [1.0 candidate](results/endurance/2026-12-22T23-10-15.097Z.json) | 143,864 | 287,728 | 119 | 296 ms |

From minute ten through shutdown, every sample recorded 19 open descriptors per listener. Candidate RSS ranged from 49,672 to 74,340 KiB and ended at 55,860 KiB. These are once-per-minute observations on a shared host. The runs overlapped each other, builds and the higher-rate [load checks](SOAK.md).
