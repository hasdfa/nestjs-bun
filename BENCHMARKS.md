# nestjs-bun benchmark

588 of 588 timed runs were valid. 0 workload preflights were ineligible.

The native-route experiment reached a 10% paired gain in 0 of three scenarios. The v0.2 roadmap threshold requires all three.

Source [2026-12-10T22-10-53.105Z.json](bench/results/2026-12-10T22-10-53.105Z.json) · [HTML report](report/index.html)

## Method

Measured over loopback on a single shared VPS (QEMU Virtual CPU version 2.5+, Linux 6.12.107+deb13-amd64). The server used 2 CPUs and the generator used 4 separate CPUs. These CPUs were available to other processes.

Each of the 7 rounds independently shuffled all eligible workloads. Each run used 5 seconds of warmup and 10 seconds of measurement. HTTP used 128 keep-alive connections, oha 1.17.0, 4 generator workers, and a 5-second per-request deadline. Oha counts each status and waits for pending requests at the end of the run.

The per-request deadline rose from 2 s to 5 s after Node targets showed first-byte delays above 2 s. Instrumented handlers stayed under 21 ms. The cause of the first-byte delays remains unconfirmed.

The highest observed HTTP latency in the measured phases was 2.213 s for Express on Node, 1.756 s for Fastify on Node, 1.730 s for platform-node, 1.629 s for raw node:http, and 0.167 s across Bun targets.

Against raw Bun.serve, the generator used 31.1% of its allotted CPUs overall and peaked at 32.2% across the one-second samples. The test required a peak below 70%.

Preflight verifies the status, media type, exact response body, and the middleware header when applicable. Non-expected statuses, errors, or timeouts invalidate the run. Raw results retain invalid runs and per-run load average, CPU utilization, and steal. Shared-host contention is reported for context and does not invalidate a run.

Each table uses the median and range from valid rounds. A result needs at least five valid rounds. Ratios use the median of within-round throughput ratios and require five valid pairs. Latencies are measured at achieved throughput.

HTTP uses one TypeScript-compiled Nest fixture in Node and Bun. All headline Nest targets use the default body parser. The chain scenario adds middleware, a guard, and an interceptor. The explicitly labeled no-parser control and native-route experiment both disable the parser so the same routes can be promoted. Raw targets provide comparable responses and share the DTO validation pipeline for the validated POST.

Postgres clients use the same parameterized query and pool size of 10. Bun SQL and postgres.js disable prepared statements, and pg uses an unnamed statement. Redis clients disable auto-pipelining and return the same GET value.

WebSocket fan-out uses 1,000 connected subscribers, a 256-byte sequence-numbered payload, and compression disabled. The generator waits for subscription acknowledgments, then uses stop-and-wait publication, confirming delivery to every receiver before sending the next message. Latency spans a publication to its final delivery. Socket.IO rooms use their own wire protocol.

Startup is the time from process launch to the first successful GET /text. RSS is sampled after that request and after load.

The sampled one-minute load average had a median of 3.64 and a maximum of 16.30. The highest sampled steal on a measured CPU was 14.3%.

The 39 invalid runs from the 2-second-deadline benchmark remain in [2026-12-10T15-23-29.165Z.json](bench/results/2026-12-10T15-23-29.165Z.json).

The measured trees are tagged `bench-2026-12-10-release` and `bench-2026-12-10-native-routes`; the commit SHAs inside the results file predate the public history.

## Paired comparisons

Ratios below 1.000× indicate lower throughput for the first target. A comparison counts as led or trailed only when every paired round agrees; otherwise it is on par.

Against @tsgonest/platform-bun@0.19.0, nestjs-bun trailed on Text 0.915× (-8.5%) (0.820–0.997×), JSON 0.932× (-6.8%) (0.819–0.977×), Middleware + guard + interceptor 0.897× (-10.3%) (0.752–0.952×); was on par on Params + query 0.979× (-2.1%) (0.899–1.323×), POST JSON 1.064× (+6.4%) (0.883–1.134×), POST + ValidationPipe 0.981× (-1.9%) (0.902–1.113×).

Against @nathapp/nestjs-platform-bun@0.1.1, nestjs-bun led on Text 1.938× (+93.8%) (1.768–2.153×), JSON 2.052× (+105.2%) (1.848–2.195×), Params + query 1.933× (+93.3%) (1.841–2.057×), POST JSON 2.277× (+127.7%) (1.524–2.480×), POST + ValidationPipe 1.619× (+61.9%) (1.559–2.069×), Middleware + guard + interceptor 1.709× (+70.9%) (1.526–1.817×).

Against nestjs-platform-bun@0.1.0, nestjs-bun led on POST JSON 2.449× (+144.9%) (1.574–2.529×), POST + ValidationPipe 1.652× (+65.2%) (1.477–1.917×); was on par on Text 0.917× (-8.3%) (0.856–1.075×), JSON 1.030× (+3.0%) (0.883–1.089×), Params + query 1.075× (+7.5%) (0.974–1.160×), Middleware + guard + interceptor 1.075× (+7.5%) (0.872–1.352×), WebSocket fan-out 0.931× (-6.9%) (0.867–1.170×).

| Workload | Comparison | Valid pairs | Paired median | Round range | Outcome |
| --- | --- | --- | --- | --- | --- |
| Text | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.254× (+125.4%) | 1.881–2.524× | led |
| Text | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.715× (+71.5%) | 1.570–1.858× | led |
| JSON | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.501× (+150.1%) | 2.179–2.654× | led |
| JSON | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.763× (+76.3%) | 1.567–1.924× | led |
| Params + query | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.167× (+116.7%) | 1.907–2.465× | led |
| Params + query | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.711× (+71.1%) | 1.347–1.783× | led |
| POST JSON | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.973× (+197.3%) | 1.846–3.345× | led |
| POST JSON | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.856× (+85.6%) | 1.348–2.793× | led |
| POST + ValidationPipe | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 1.838× (+83.8%) | 1.805–2.173× | led |
| POST + ValidationPipe | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.463× (+46.3%) | 1.316–1.601× | led |
| Middleware + guard + interceptor | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.215× (+121.5%) | 1.807–2.414× | led |
| Middleware + guard + interceptor | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.549× (+54.9%) | 1.385–1.622× | led |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.585× (-41.5%) | 0.568–0.647× | trailed |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.915× (-8.5%) | 0.820–0.997× | trailed |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.938× (+93.8%) | 1.768–2.153× | led |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 0.917× (-8.3%) | 0.856–1.075× | on par |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.706× (-29.4%) | 0.608–0.933× | trailed |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.932× (-6.8%) | 0.819–0.977× | trailed |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 2.052× (+105.2%) | 1.848–2.195× | led |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.030× (+3.0%) | 0.883–1.089× | on par |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.721× (-27.9%) | 0.670–0.875× | trailed |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.979× (-2.1%) | 0.899–1.323× | on par |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.933× (+93.3%) | 1.841–2.057× | led |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.075× (+7.5%) | 0.974–1.160× | on par |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.720× (-28.0%) | 0.546–0.808× | trailed |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 1.064× (+6.4%) | 0.883–1.134× | on par |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 2.277× (+127.7%) | 1.524–2.480× | led |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 2.449× (+144.9%) | 1.574–2.529× | led |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.824× (-17.6%) | 0.784–0.845× | trailed |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.981× (-1.9%) | 0.902–1.113× | on par |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.619× (+61.9%) | 1.559–2.069× | led |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.652× (+65.2%) | 1.477–1.917× | led |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.508× (-49.2%) | 0.384–0.572× | trailed |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.897× (-10.3%) | 0.752–0.952× | trailed |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.709× (+70.9%) | 1.526–1.817× | led |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.075× (+7.5%) | 0.872–1.352× | on par |
| Postgres query | Bun 1.4.5 · nestjs-bun · bun-sql vs Bun 1.4.5 · nestjs-bun · pg | 7/7 | 1.075× (+7.5%) | 0.938–1.177× | on par |
| Postgres query | Bun 1.4.5 · nestjs-bun · bun-sql vs Bun 1.4.5 · nestjs-bun · postgres | 7/7 | 0.803× (-19.7%) | 0.701–0.940× | trailed |
| Postgres query | Node 24.21.0 · Fastify · pg vs Node 24.21.0 · Fastify · postgres | 7/7 | 0.713× (-28.7%) | 0.596–0.771× | trailed |
| Redis GET | Bun 1.4.5 · nestjs-bun · bun-redis vs Bun 1.4.5 · nestjs-bun · ioredis | 7/7 | 1.538× (+53.8%) | 1.281–1.928× | led |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Node 24.21.0 · platform-ws · loop | 7/7 | 1.387× (+38.7%) | 1.263–1.506× | led |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Bun 1.4.5 · platform-ws · loop | 7/7 | 0.949× (-5.1%) | 0.920–1.052× | on par |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 · native topics | 7/7 | 0.931× (-6.9%) | 0.867–1.170× | on par |

## Native routes on Bun

The experiment and the shipped router both ran with body parsing disabled for this comparison.

| Workload | Valid pairs | Paired median | R1 | R2 | R3 | R4 | R5 | R6 | R7 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Text | 7/7 | 1.040× (+4.0%) | 1.042× | 0.924× | 1.158× | 1.077× | 0.988× | 0.905× | 1.040× |
| JSON | 7/7 | 0.990× (-1.0%) | 0.909× | 0.990× | 1.043× | 0.942× | 1.323× | 1.058× | 0.981× |
| Params + query | 7/7 | 0.988× (-1.2%) | 0.855× | 1.030× | 1.142× | 0.983× | 0.988× | 0.961× | 1.059× |

## Text

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 14,562 (12,835–15,886) | 7.80 | 20.63 | 754.9 | 102.2 / 127.5 |
| Node 24.21.0 · Express | 7/7 | 7,552 (5,408–7,688) | 14.98 | 30.30 | 987.5 | 116.8 / 143.7 |
| Node 24.21.0 · Fastify | 7/7 | 12,969 (11,277–14,297) | 8.50 | 22.24 | 1,084.8 | 120.1 / 147.0 |
| Node 24.21.0 · platform-node | 7/7 | 12,290 (11,275–12,754) | 8.95 | 22.61 | 1,031.9 | 117.2 / 142.6 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 49,193 (44,690–51,706) | 2.18 | 13.07 | 359.6 | 67.4 / 70.4 |
| Bun 1.4.5 · Express | 7/7 | 12,476 (9,248–13,429) | 9.25 | 22.65 | 612.8 | 81.5 / 116.9 |
| Bun 1.4.5 · Fastify | 7/7 | 16,652 (15,522–18,131) | 6.63 | 19.98 | 625.8 | 84.5 / 115.5 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 28,461 (26,895–32,326) | 3.95 | 15.31 | 478.3 | 74.5 / 83.4 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 30,906 (28,062–35,582) | 3.52 | 14.76 | 475.2 | 74.0 / 82.6 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 15,016 (13,110–16,712) | 7.45 | 20.43 | 509.1 | 77.6 / 97.2 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 31,408 (30,078–32,537) | 3.51 | 14.89 | 490.1 | 76.1 / 87.5 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 32,712 (30,395–35,802) | 3.36 | 14.60 | 459.0 | 74.6 / 82.3 |
| Bun 1.4.5 · native-routes | 7/7 | 33,155 (28,187–37,294) | 3.32 | 14.48 | 448.0 | 74.9 / 86.0 |

## JSON

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 12,357 (11,524–13,527) | 9.01 | 22.69 | 776.6 | 102.8 / 127.9 |
| Node 24.21.0 · Express | 7/7 | 6,767 (5,811–7,111) | 16.50 | 32.31 | 1,011.8 | 116.3 / 144.0 |
| Node 24.21.0 · Fastify | 7/7 | 11,644 (10,756–12,482) | 9.38 | 23.88 | 1,029.1 | 119.8 / 147.3 |
| Node 24.21.0 · platform-node | 7/7 | 12,442 (11,365–13,610) | 9.00 | 22.33 | 1,041.9 | 117.3 / 142.1 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 40,435 (32,657–43,945) | 2.67 | 13.78 | 346.2 | 67.3 / 73.5 |
| Bun 1.4.5 · Express | 7/7 | 11,678 (10,449–12,361) | 9.75 | 23.76 | 554.2 | 81.8 / 117.0 |
| Bun 1.4.5 · Fastify | 7/7 | 16,009 (15,688–17,498) | 7.04 | 19.88 | 743.4 | 84.3 / 112.8 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 28,547 (24,582–30,855) | 3.87 | 15.52 | 468.3 | 74.7 / 81.8 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 30,698 (29,595–32,695) | 3.57 | 15.14 | 455.9 | 73.9 / 80.8 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 13,862 (13,300–14,856) | 8.10 | 21.49 | 513.5 | 77.9 / 97.4 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 28,335 (26,248–29,689) | 3.87 | 15.33 | 463.8 | 75.7 / 83.4 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 32,252 (26,837–33,432) | 3.37 | 14.84 | 458.3 | 74.9 / 84.6 |
| Bun 1.4.5 · native-routes | 7/7 | 31,654 (29,864–35,503) | 3.50 | 14.98 | 488.7 | 75.0 / 84.3 |

## Params + query

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 11,901 (11,002–13,577) | 9.33 | 23.11 | 706.2 | 102.6 / 128.6 |
| Node 24.21.0 · Express | 7/7 | 6,281 (5,766–7,009) | 18.07 | 33.94 | 1,025.1 | 116.5 / 143.5 |
| Node 24.21.0 · Fastify | 7/7 | 11,534 (10,333–12,596) | 9.79 | 24.13 | 1,032.6 | 119.6 / 147.9 |
| Node 24.21.0 · platform-node | 7/7 | 12,707 (11,632–13,034) | 8.69 | 22.68 | 932.2 | 117.4 / 142.1 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 33,713 (29,190–35,832) | 3.17 | 14.42 | 365.4 | 67.2 / 73.6 |
| Bun 1.4.5 · Express | 7/7 | 11,161 (9,868–11,746) | 10.15 | 24.34 | 578.7 | 82.0 / 117.3 |
| Bun 1.4.5 · Fastify | 7/7 | 14,697 (14,027–17,840) | 7.75 | 20.15 | 622.7 | 84.4 / 114.8 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 24,315 (24,013–25,545) | 4.47 | 16.35 | 468.1 | 74.5 / 84.4 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 25,607 (19,253–26,736) | 4.37 | 16.08 | 455.6 | 73.9 / 86.1 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 12,964 (11,688–13,742) | 8.66 | 22.66 | 510.4 | 77.6 / 98.7 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 22,364 (21,514–26,146) | 4.98 | 16.91 | 501.9 | 76.2 / 87.3 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 26,690 (22,895–30,189) | 4.08 | 15.83 | 463.3 | 74.5 / 85.8 |
| Bun 1.4.5 · native-routes | 7/7 | 26,359 (25,104–28,136) | 4.20 | 15.89 | 435.5 | 75.0 / 84.9 |

## POST JSON

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 8,600 (7,744–8,927) | 13.22 | 28.24 | 722.0 | 102.1 / 133.3 |
| Node 24.21.0 · Express | 7/7 | 4,934 (4,814–5,187) | 23.43 | 40.29 | 977.8 | 116.4 / 148.2 |
| Node 24.21.0 · Fastify | 7/7 | 7,182 (6,818–8,712) | 15.88 | 30.35 | 1,077.6 | 119.6 / 149.3 |
| Node 24.21.0 · platform-node | 7/7 | 8,677 (8,507–9,443) | 12.97 | 27.48 | 1,073.7 | 117.9 / 145.1 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 28,638 (26,381–30,723) | 3.80 | 15.37 | 387.0 | 67.3 / 74.4 |
| Bun 1.4.5 · Express | 7/7 | 7,310 (6,587–7,936) | 15.92 | 31.39 | 590.7 | 81.5 / 117.0 |
| Bun 1.4.5 · Fastify | 7/7 | 11,221 (8,217–12,147) | 10.08 | 24.08 | 677.1 | 84.4 / 112.9 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 20,824 (15,082–22,952) | 5.38 | 17.48 | 473.0 | 74.6 / 85.1 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 20,234 (17,083–21,003) | 5.48 | 17.80 | 422.8 | 74.2 / 86.5 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 9,288 (8,847–9,957) | 12.25 | 26.46 | 517.8 | 77.7 / 98.8 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 8,904 (8,456–9,584) | 13.19 | 27.64 | 474.5 | 75.9 / 85.0 |

## POST + ValidationPipe

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 6,015 (5,611–6,562) | 18.94 | 35.68 | 671.1 | 103.0 / 138.8 |
| Node 24.21.0 · Express | 7/7 | 3,907 (3,853–4,221) | 29.28 | 46.74 | 1,038.0 | 116.5 / 153.7 |
| Node 24.21.0 · Fastify | 7/7 | 5,412 (4,806–5,643) | 21.31 | 37.94 | 1,093.9 | 119.8 / 155.6 |
| Node 24.21.0 · platform-node | 7/7 | 5,842 (5,304–6,081) | 19.72 | 36.89 | 1,044.6 | 117.3 / 150.6 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 12,683 (11,847–13,468) | 9.09 | 22.17 | 374.3 | 67.4 / 88.5 |
| Bun 1.4.5 · Express | 7/7 | 5,373 (4,878–5,624) | 22.12 | 36.89 | 581.6 | 81.8 / 127.2 |
| Bun 1.4.5 · Fastify | 7/7 | 6,978 (6,212–7,603) | 16.75 | 30.98 | 684.8 | 84.0 / 128.4 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 10,128 (9,944–11,208) | 11.32 | 25.09 | 450.3 | 74.6 / 102.4 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 10,345 (10,018–11,019) | 11.02 | 24.57 | 472.2 | 74.0 / 100.4 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 6,242 (4,957–6,450) | 18.78 | 35.20 | 516.2 | 77.7 / 110.0 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 6,060 (5,350–6,781) | 19.54 | 34.49 | 442.7 | 76.3 / 94.4 |

## Middleware + guard + interceptor

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 12,804 (11,538–13,087) | 8.69 | 22.44 | 721.9 | 102.4 / 128.1 |
| Node 24.21.0 · Express | 7/7 | 5,429 (4,936–5,775) | 20.98 | 38.66 | 1,060.5 | 116.6 / 151.2 |
| Node 24.21.0 · Fastify | 7/7 | 8,335 (7,135–9,236) | 13.65 | 28.73 | 1,161.1 | 119.7 / 156.3 |
| Node 24.21.0 · platform-node | 7/7 | 9,033 (8,748–10,053) | 12.36 | 27.48 | 1,087.0 | 117.0 / 150.0 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 36,998 (30,542–40,215) | 2.94 | 14.09 | 363.0 | 67.5 / 73.9 |
| Bun 1.4.5 · Express | 7/7 | 8,271 (7,932–9,700) | 13.89 | 28.26 | 577.3 | 82.1 / 120.3 |
| Bun 1.4.5 · Fastify | 7/7 | 11,936 (10,746–12,561) | 9.54 | 23.18 | 655.8 | 84.5 / 124.7 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 18,213 (15,452–20,367) | 6.20 | 18.64 | 462.9 | 74.4 / 98.9 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 20,558 (18,992–21,856) | 5.40 | 17.57 | 447.8 | 74.2 / 95.7 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 10,443 (9,619–11,920) | 11.16 | 24.79 | 487.1 | 77.7 / 102.9 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 17,186 (15,068–18,808) | 6.57 | 19.16 | 486.8 | 76.0 / 97.2 |

## Postgres query

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · bun-sql | 7/7 | 9,623 (7,969–10,091) | 12.17 | 26.71 | 491.5 | 75.3 / 97.7 |
| Bun 1.4.5 · nestjs-bun · pg | 7/7 | 8,574 (8,445–9,080) | 13.72 | 27.23 | 478.9 | 75.5 / 106.0 |
| Bun 1.4.5 · nestjs-bun · postgres | 7/7 | 11,315 (10,734–12,064) | 10.20 | 23.99 | 498.4 | 76.2 / 108.6 |
| Node 24.21.0 · Fastify · pg | 7/7 | 4,757 (4,348–4,931) | 25.04 | 40.66 | 1,110.0 | 120.6 / 174.8 |
| Node 24.21.0 · Fastify · postgres | 7/7 | 6,726 (6,357–7,298) | 17.35 | 35.17 | 1,068.7 | 121.2 / 199.7 |

## Redis GET

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · bun-redis | 7/7 | 27,024 (21,520–29,347) | 4.18 | 15.16 | 483.1 | 75.2 / 92.8 |
| Bun 1.4.5 · nestjs-bun · ioredis | 7/7 | 17,576 (14,275–18,882) | 6.40 | 19.17 | 505.9 | 79.4 / 106.2 |

## WebSocket fan-out

| Target | Runs | Median deliveries/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · native topics | 7/7 | 86,850 (78,245–89,980) | 10.49 | 22.61 | 468.6 | 75.5 / 86.5 |
| Node 24.21.0 · platform-ws · loop | 7/7 | 58,793 (56,526–66,577) | 15.35 | 30.41 | 1,061.3 | 119.0 / 191.6 |
| Bun 1.4.5 · platform-ws · loop | 7/7 | 85,553 (83,538–91,491) | 10.50 | 21.77 | 609.9 | 82.9 / 107.4 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 · native topics | 7/7 | 86,287 (75,353–96,694) | 10.72 | 21.60 | 488.4 | 76.7 / 92.2 |

## Socket.IO rooms

| Target | Runs | Median deliveries/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · Socket.IO · rooms | 7/7 | 44,614 (41,034–50,813) | 21.59 | 34.64 | 1,173.2 | 126.0 / 252.9 |

## Failed preflight

All preflight checks passed.

## Invalid timed runs

Every timed round passed response-status validation.

## Reproduce

Set BUN to the absolute path of Bun 1.4.5. On Linux with at least six available CPUs, install Node 24.21.0, Docker, OpenSSL, util-linux, and oha 1.17.0. Put oha on PATH or set OHA to its executable. Oha SHA-256 was 85c6eb98066b8c8bd513b2dd96fafd8f9863249ea653606bae1ca2e3a75c43d2. Service state defaults to .tmp and can be overridden with PLATFORM_BUN_STATE_DIR. The native build defaults to bench/.artifacts/native with its SHA in the sibling native-sha file. You can override the native build path with PLATFORM_BUN_NATIVE_DIST.

```sh
git checkout bench-2026-12-10-release
mkdir -p .tmp
git worktree add --detach .tmp/native-routes bench-2026-12-10-native-routes
"$BUN" install --frozen-lockfile
for vendor in tsgonest nathapp zaki; do "$BUN" install --frozen-lockfile --omit peer --cwd "bench/prior-art/$vendor"; done
(cd .tmp/native-routes && "$BUN" install --frozen-lockfile && "$BUN" run build)
mkdir -p bench/.artifacts/native
cp -a .tmp/native-routes/dist/. bench/.artifacts/native/
git -C .tmp/native-routes rev-parse HEAD > bench/.artifacts/native-sha
"$BUN" run build
"$BUN" bench/listener-parity.ts
./scripts/services.sh up
trap './scripts/services.sh down' EXIT
set -a
source "${PLATFORM_BUN_STATE_DIR:-.tmp}/.service-env"
set +a
"$BUN" bench/run.ts --quick
"$BUN" bench/run.ts
"$BUN" bench/report/build.ts
```
