# nestjs-bun benchmark

588 of 588 timed runs were valid. 0 workload preflights were ineligible.

The native-route experiment reached a 10% paired gain in 0 of three scenarios. The v0.2 roadmap threshold requires all three.

Source [2026-12-10T18-52-07.143Z.json](bench/results/2026-12-10T18-52-07.143Z.json) · [HTML report](report/index.html)

## Method

Measured over loopback on a single shared VPS (QEMU Virtual CPU version 2.5+, Linux 6.12.107+deb13-amd64). The server used 2 CPUs and the generator used 4 separate CPUs. These CPUs were available to other processes.

Each of the 7 rounds independently shuffled all eligible workloads. Each run used 5 seconds of warmup and 10 seconds of measurement. HTTP used 128 keep-alive connections, oha 1.17.0, 4 generator workers, and a 5-second per-request deadline. Oha counts each status and waits for pending requests at the end of the run.

Against raw Bun.serve, the generator used 30.8% of its allotted CPUs overall and peaked at 31.4% across the one-second samples. The test required a peak below 70%.

Preflight verifies the status, media type, exact response body, and the middleware header when applicable. Non-expected statuses, errors, or timeouts invalidate the run. Raw results retain invalid runs and per-run load average, CPU utilization, and steal. Shared-host contention is reported for context and does not invalidate a run.

Each table uses the median and range from valid rounds. A result needs at least five valid rounds. Ratios use the median of within-round throughput ratios and require five valid pairs. Latencies are measured at achieved throughput.

HTTP uses one TypeScript-compiled Nest fixture in Node and Bun. All headline Nest targets use the default body parser. The chain scenario adds middleware, a guard, and an interceptor. The explicitly labeled no-parser control and native-route experiment both disable the parser so the same routes can be promoted. Raw targets provide comparable responses and share the DTO validation pipeline for the validated POST.

Postgres clients use the same parameterized query and pool size of 10. Bun SQL and postgres.js disable prepared statements, and pg uses an unnamed statement. Redis clients disable auto-pipelining and return the same GET value.

WebSocket fan-out uses 1,000 connected subscribers, a 256-byte sequence-numbered payload, and compression disabled. The generator waits for subscription acknowledgments, then uses stop-and-wait publication, confirming delivery to every receiver before sending the next message. Latency spans a publication to its final delivery. Socket.IO rooms use their own wire protocol.

Startup is the time from process launch to the first successful GET /text. RSS is sampled after that request and after load.

The sampled one-minute load average had a median of 3.79 and a maximum of 8.17. The highest sampled steal on a measured CPU was 16.7%.

## Paired comparisons

Ratios below 1.000× indicate lower throughput for the first target.

nestjs-bun trailed @tsgonest/platform-bun@0.19.0 on Text 0.894× (-10.6%), JSON 0.858× (-14.2%), Params + query 0.868× (-13.2%), POST JSON 0.886× (-11.4%), POST + ValidationPipe 0.916× (-8.4%), Middleware + guard + interceptor 0.914× (-8.6%).

nestjs-bun trailed nestjs-platform-bun@0.1.0 on Text 0.952× (-4.8%), JSON 0.875× (-12.5%), Middleware + guard + interceptor 0.924× (-7.6%).

| Workload | Comparison | Valid pairs | Paired median |
| --- | --- | --- | --- |
| Text | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.395× (+139.5%) |
| Text | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.641× (+64.1%) |
| JSON | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.211× (+121.1%) |
| JSON | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.600× (+60.0%) |
| Params + query | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.079× (+107.9%) |
| Params + query | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.513× (+51.3%) |
| POST JSON | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.232× (+123.2%) |
| POST JSON | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.519× (+51.9%) |
| POST + ValidationPipe | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 1.633× (+63.3%) |
| POST + ValidationPipe | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.287× (+28.7%) |
| Middleware + guard + interceptor | nestjs-bun on Bun 1.4.5 vs Fastify on Node 24.21.0 | 7/7 | 2.176× (+117.6%) |
| Middleware + guard + interceptor | nestjs-bun vs Fastify on Bun 1.4.5 | 7/7 | 1.604× (+60.4%) |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.560× (-44.0%) |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.894× (-10.6%) |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.852× (+85.2%) |
| Text | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 0.952× (-4.8%) |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.633× (-36.7%) |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.858× (-14.2%) |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.726× (+72.6%) |
| JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 0.875× (-12.5%) |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.709× (-29.1%) |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.868× (-13.2%) |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.791× (+79.1%) |
| Params + query | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.066× (+6.6%) |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.620× (-38.0%) |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.886× (-11.4%) |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.894× (+89.4%) |
| POST JSON | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.841× (+84.1%) |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.730× (-27.0%) |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.916× (-8.4%) |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.525× (+52.5%) |
| POST + ValidationPipe | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 1.497× (+49.7%) |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · raw · Bun.serve | 7/7 | 0.488× (-51.2%) |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 0.914× (-8.6%) |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 1.580× (+58.0%) |
| Middleware + guard + interceptor | Bun 1.4.5 · nestjs-bun vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 0.924× (-7.6%) |
| Postgres query | Bun 1.4.5 · nestjs-bun · bun-sql vs Bun 1.4.5 · nestjs-bun · pg | 7/7 | 1.172× (+17.2%) |
| Postgres query | Bun 1.4.5 · nestjs-bun · bun-sql vs Bun 1.4.5 · nestjs-bun · postgres | 7/7 | 0.864× (-13.6%) |
| Postgres query | Node 24.21.0 · Fastify · pg vs Node 24.21.0 · Fastify · postgres | 7/7 | 0.693× (-30.7%) |
| Redis GET | Bun 1.4.5 · nestjs-bun · bun-redis vs Bun 1.4.5 · nestjs-bun · ioredis | 7/7 | 1.506× (+50.6%) |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Node 24.21.0 · platform-ws · loop | 7/7 | 1.415× (+41.5%) |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Bun 1.4.5 · platform-ws · loop | 7/7 | 0.992× (-0.8%) |
| WebSocket fan-out | Bun 1.4.5 · nestjs-bun · native topics vs Bun 1.4.5 · nestjs-platform-bun@0.1.0 · native topics | 7/7 | 1.031× (+3.1%) |

## Native routes on Bun

The experiment and the shipped router both ran with body parsing disabled for this comparison.

| Workload | Valid pairs | Paired median | R1 | R2 | R3 | R4 | R5 | R6 | R7 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Text | 7/7 | 1.028× (+2.8%) | 1.163× | 1.016× | 1.028× | 1.035× | 1.028× | 1.063× | 0.981× |
| JSON | 7/7 | 1.064× (+6.4%) | 1.056× | 1.156× | 0.990× | 1.144× | 1.064× | 1.144× | 1.038× |
| Params + query | 7/7 | 1.021× (+2.1%) | 1.009× | 0.968× | 0.940× | 1.077× | 1.154× | 1.050× | 1.021× |

## Text

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 14,641 (12,917–15,578) | 7.67 | 20.43 | 702.9 | 102.4 / 127.3 |
| Node 24.21.0 · Express | 7/7 | 7,199 (6,061–7,895) | 15.68 | 32.47 | 983.2 | 116.1 / 143.2 |
| Node 24.21.0 · Fastify | 7/7 | 11,959 (10,765–12,898) | 9.39 | 23.18 | 1,131.5 | 119.4 / 147.2 |
| Node 24.21.0 · platform-node | 7/7 | 11,523 (10,631–12,939) | 9.86 | 23.31 | 1,110.1 | 117.0 / 142.5 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 49,906 (46,073–53,075) | 2.13 | 12.89 | 411.2 | 67.3 / 72.7 |
| Bun 1.4.5 · Express | 7/7 | 12,507 (11,370–12,952) | 9.17 | 22.37 | 591.3 | 81.8 / 115.1 |
| Bun 1.4.5 · Fastify | 7/7 | 15,820 (14,122–18,641) | 7.08 | 19.73 | 717.3 | 84.5 / 116.8 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 27,633 (22,431–29,296) | 4.01 | 15.75 | 479.1 | 74.4 / 85.8 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 30,079 (27,267–34,249) | 3.65 | 14.91 | 453.9 | 73.8 / 85.5 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 15,010 (12,490–15,859) | 7.46 | 20.70 | 490.4 | 77.6 / 96.0 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 29,408 (24,226–30,816) | 3.73 | 15.19 | 487.7 | 75.7 / 87.6 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 30,197 (28,249–31,282) | 3.60 | 15.04 | 483.9 | 74.5 / 84.8 |
| Bun 1.4.5 · native-routes | 7/7 | 31,351 (29,247–32,972) | 3.50 | 14.91 | 454.6 | 74.9 / 87.2 |

## JSON

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 12,505 (11,376–12,978) | 9.05 | 22.59 | 747.3 | 102.3 / 127.9 |
| Node 24.21.0 · Express | 7/7 | 6,328 (5,738–6,492) | 17.93 | 34.50 | 1,093.8 | 116.1 / 143.7 |
| Node 24.21.0 · Fastify | 7/7 | 11,692 (9,005–12,221) | 9.56 | 23.66 | 1,166.3 | 119.2 / 147.6 |
| Node 24.21.0 · platform-node | 7/7 | 12,883 (11,341–14,202) | 8.58 | 22.28 | 1,012.9 | 117.4 / 141.8 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 39,416 (34,321–41,665) | 2.77 | 13.89 | 373.1 | 67.3 / 73.5 |
| Bun 1.4.5 · Express | 7/7 | 10,552 (9,752–12,748) | 10.93 | 24.46 | 555.1 | 82.0 / 113.7 |
| Bun 1.4.5 · Fastify | 7/7 | 15,692 (13,815–16,504) | 7.08 | 20.34 | 677.3 | 84.4 / 114.1 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 24,468 (23,658–26,113) | 4.46 | 16.36 | 462.9 | 74.6 / 84.9 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 29,587 (26,924–31,271) | 3.73 | 15.10 | 484.9 | 74.2 / 80.2 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 14,166 (13,448–14,765) | 7.90 | 21.26 | 560.8 | 78.0 / 99.2 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 27,336 (25,139–29,015) | 4.00 | 15.49 | 503.0 | 76.0 / 84.9 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 27,164 (24,351–30,265) | 4.02 | 15.75 | 472.9 | 74.7 / 85.4 |
| Bun 1.4.5 · native-routes | 7/7 | 29,403 (27,782–31,390) | 3.78 | 15.21 | 476.3 | 75.1 / 83.6 |

## Params + query

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 11,649 (10,777–12,784) | 9.49 | 23.61 | 705.8 | 102.6 / 128.1 |
| Node 24.21.0 · Express | 7/7 | 5,952 (5,650–6,674) | 19.42 | 35.28 | 994.9 | 115.8 / 143.8 |
| Node 24.21.0 · Fastify | 7/7 | 10,966 (9,035–11,415) | 10.28 | 24.19 | 1,090.1 | 119.5 / 147.4 |
| Node 24.21.0 · platform-node | 7/7 | 11,785 (10,139–12,768) | 9.47 | 23.79 | 1,059.3 | 117.2 / 142.7 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 32,383 (25,479–34,592) | 3.42 | 14.74 | 362.0 | 67.3 / 75.8 |
| Bun 1.4.5 · Express | 7/7 | 10,741 (9,387–11,475) | 10.70 | 24.66 | 559.1 | 81.8 / 116.5 |
| Bun 1.4.5 · Fastify | 7/7 | 15,282 (13,757–15,946) | 7.31 | 20.14 | 671.4 | 84.2 / 113.3 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 23,025 (19,195–23,733) | 4.74 | 16.91 | 460.0 | 74.7 / 88.3 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 24,551 (22,926–26,521) | 4.53 | 16.18 | 489.8 | 74.0 / 83.9 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 12,418 (11,580–12,874) | 9.14 | 22.40 | 522.1 | 77.6 / 97.2 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 21,198 (19,848–23,700) | 5.25 | 17.19 | 486.6 | 75.8 / 89.0 |
| Bun 1.4.5 · nestjs-bun/no-parser | 7/7 | 22,828 (21,834–24,571) | 4.82 | 16.91 | 495.5 | 74.6 / 86.3 |
| Bun 1.4.5 · native-routes | 7/7 | 23,776 (22,214–25,795) | 4.69 | 16.60 | 458.0 | 74.8 / 86.0 |

## POST JSON

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 8,429 (6,867–8,560) | 13.56 | 28.03 | 738.3 | 102.5 / 133.4 |
| Node 24.21.0 · Express | 7/7 | 4,768 (4,175–5,126) | 23.97 | 39.58 | 1,044.3 | 116.3 / 147.9 |
| Node 24.21.0 · Fastify | 7/7 | 7,665 (6,677–8,357) | 14.94 | 30.67 | 1,130.0 | 119.8 / 149.7 |
| Node 24.21.0 · platform-node | 7/7 | 8,577 (7,960–8,847) | 13.30 | 28.20 | 1,070.3 | 116.7 / 144.7 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 27,661 (25,036–31,289) | 3.96 | 15.56 | 400.6 | 67.3 / 74.5 |
| Bun 1.4.5 · Express | 7/7 | 7,437 (7,017–7,813) | 15.62 | 30.33 | 614.9 | 81.7 / 116.7 |
| Bun 1.4.5 · Fastify | 7/7 | 11,633 (10,383–12,058) | 9.84 | 23.86 | 658.3 | 84.2 / 112.0 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 17,525 (15,528–19,136) | 6.38 | 19.40 | 490.5 | 74.8 / 88.9 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 19,778 (17,610–21,599) | 5.74 | 17.97 | 453.8 | 74.1 / 86.3 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 9,118 (8,502–9,849) | 12.63 | 27.30 | 525.6 | 77.6 / 100.3 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 9,371 (8,798–9,950) | 12.39 | 25.18 | 504.3 | 76.1 / 85.0 |

## POST + ValidationPipe

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 5,796 (5,475–6,033) | 19.65 | 36.74 | 721.6 | 102.8 / 138.8 |
| Node 24.21.0 · Express | 7/7 | 3,591 (2,933–3,926) | 31.73 | 48.95 | 991.4 | 116.3 / 152.8 |
| Node 24.21.0 · Fastify | 7/7 | 5,485 (4,577–5,683) | 21.06 | 37.32 | 1,103.0 | 119.6 / 155.6 |
| Node 24.21.0 · platform-node | 7/7 | 5,883 (5,057–6,206) | 19.49 | 35.62 | 1,065.2 | 117.1 / 150.1 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 12,184 (11,725–12,951) | 9.43 | 22.83 | 375.3 | 67.3 / 87.8 |
| Bun 1.4.5 · Express | 7/7 | 4,978 (4,311–5,469) | 23.96 | 39.99 | 620.2 | 81.8 / 127.8 |
| Bun 1.4.5 · Fastify | 7/7 | 6,857 (6,740–7,123) | 16.96 | 31.65 | 658.2 | 84.3 / 127.5 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 9,040 (8,675–9,397) | 12.69 | 27.16 | 459.0 | 74.6 / 101.4 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 9,950 (9,022–10,309) | 11.41 | 25.68 | 455.8 | 73.7 / 98.2 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 5,880 (5,266–6,561) | 19.90 | 36.64 | 564.4 | 77.8 / 109.6 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 6,111 (5,011–6,466) | 19.41 | 34.52 | 539.9 | 75.7 / 94.4 |

## Middleware + guard + interceptor

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · raw · node:http | 7/7 | 11,353 (10,182–13,062) | 9.84 | 23.55 | 767.0 | 102.3 / 128.2 |
| Node 24.21.0 · Express | 7/7 | 5,194 (4,784–5,821) | 22.06 | 38.81 | 1,042.5 | 116.1 / 151.0 |
| Node 24.21.0 · Fastify | 7/7 | 8,114 (7,154–8,909) | 14.06 | 28.49 | 1,100.8 | 119.8 / 156.3 |
| Node 24.21.0 · platform-node | 7/7 | 8,569 (8,309–9,291) | 13.27 | 27.91 | 1,013.2 | 117.4 / 150.0 |
| Bun 1.4.5 · raw · Bun.serve | 7/7 | 35,037 (31,696–38,048) | 3.18 | 14.27 | 381.7 | 67.4 / 73.2 |
| Bun 1.4.5 · Express | 7/7 | 7,635 (7,453–8,494) | 15.09 | 30.55 | 585.7 | 81.9 / 120.0 |
| Bun 1.4.5 · Fastify | 7/7 | 10,572 (10,265–11,048) | 10.79 | 24.96 | 731.1 | 84.2 / 121.6 |
| Bun 1.4.5 · nestjs-bun | 7/7 | 17,427 (16,466–18,581) | 6.47 | 18.97 | 473.7 | 74.5 / 97.7 |
| Bun 1.4.5 · @tsgonest/platform-bun@0.19.0 | 7/7 | 19,140 (15,255–20,683) | 5.86 | 18.10 | 486.3 | 74.0 / 95.3 |
| Bun 1.4.5 · @nathapp/nestjs-platform-bun@0.1.1 | 7/7 | 11,264 (9,811–12,244) | 9.97 | 24.25 | 549.1 | 77.6 / 103.9 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 | 7/7 | 19,277 (16,378–20,755) | 5.70 | 18.11 | 512.9 | 75.7 / 98.5 |

## Postgres query

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · bun-sql | 7/7 | 8,668 (8,285–9,447) | 13.59 | 28.64 | 482.9 | 75.3 / 100.7 |
| Bun 1.4.5 · nestjs-bun · pg | 7/7 | 7,762 (7,029–8,661) | 15.32 | 28.55 | 502.3 | 75.7 / 115.1 |
| Bun 1.4.5 · nestjs-bun · postgres | 7/7 | 10,044 (9,371–10,770) | 11.61 | 26.04 | 496.3 | 75.9 / 108.4 |
| Node 24.21.0 · Fastify · pg | 7/7 | 4,527 (4,077–4,968) | 26.96 | 43.03 | 1,151.7 | 124.8 / 175.0 |
| Node 24.21.0 · Fastify · postgres | 7/7 | 6,633 (3,803–7,270) | 17.43 | 34.33 | 1,164.7 | 121.8 / 199.0 |

## Redis GET

| Target | Runs | Median req/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · bun-redis | 7/7 | 25,686 (21,954–26,593) | 4.32 | 15.76 | 475.3 | 75.2 / 91.1 |
| Bun 1.4.5 · nestjs-bun · ioredis | 7/7 | 16,390 (14,398–17,503) | 6.96 | 19.80 | 527.1 | 79.6 / 104.9 |

## WebSocket fan-out

| Target | Runs | Median deliveries/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Bun 1.4.5 · nestjs-bun · native topics | 7/7 | 82,170 (75,622–94,778) | 11.24 | 22.66 | 485.8 | 75.0 / 86.7 |
| Node 24.21.0 · platform-ws · loop | 7/7 | 58,118 (55,941–59,447) | 15.53 | 30.33 | 996.7 | 118.7 / 190.5 |
| Bun 1.4.5 · platform-ws · loop | 7/7 | 86,755 (78,146–89,211) | 10.37 | 22.24 | 606.1 | 82.7 / 107.0 |
| Bun 1.4.5 · nestjs-platform-bun@0.1.0 · native topics | 7/7 | 85,264 (75,839–89,978) | 10.74 | 22.58 | 543.7 | 76.6 / 92.1 |

## Socket.IO rooms

| Target | Runs | Median deliveries/s (min–max) | p50 ms | p99 ms | Startup ms | RSS MiB idle / load |
| --- | --- | --- | --- | --- | --- | --- |
| Node 24.21.0 · Socket.IO · rooms | 7/7 | 43,169 (38,506–44,688) | 22.21 | 36.59 | 1,148.0 | 126.2 / 253.6 |

## Failed preflight

All preflight checks passed.

## Invalid timed runs

Every timed round passed response-status validation.

## Reproduce

Set BUN to the absolute path of Bun 1.4.5. On Linux with at least six available CPUs, install Node 24.21.0, Docker, OpenSSL, util-linux, and oha 1.17.0. Put oha on PATH or set OHA to its executable. Oha SHA-256 was 85c6eb98066b8c8bd513b2dd96fafd8f9863249ea653606bae1ca2e3a75c43d2. Service state defaults to .tmp and can be overridden with PLATFORM_BUN_STATE_DIR. The native build defaults to bench/.artifacts/native with its SHA in the sibling native-sha file. You can override the native build path with PLATFORM_BUN_NATIVE_DIST.

```sh
git checkout 323375e55f03aaebcb05bacff79b01edda135d14
mkdir -p .tmp
git worktree add --detach .tmp/native-routes 9cba207978f45ebd57a494bf929f2c6e678e4218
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
