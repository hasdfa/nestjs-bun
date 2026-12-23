# nestjs-bun 1.1.0 · HTTP comparison

[Interactive charts](https://nestjs-bun-110-http-4596811.seemyslop.online) · [Release](https://github.com/hasdfa/nestjs-bun/releases/tag/v1.1.0) · [Benchmark run](https://github.com/hasdfa/nestjs-bun/actions/runs/51358145361/attempts/2) · [Release CI](https://github.com/hasdfa/nestjs-bun/actions/runs/51356618588)

270 valid timed runs out of 270 attempted. Each HTTP workload ran on its own GitHub-hosted Ubuntu VM. Compare adapters within a column. Absolute numbers across columns can reflect different host performance.

nestjs-bun had the highest median throughput on text, parameters with a query, JSON POST and the middleware chain. @tsgonest/platform-bun led on JSON GET and ValidationPipe. JSON GET varied across rounds. nestjs-bun won three of the five pairs despite a lower overall median. On ValidationPipe, @tsgonest won all five pairs.

Against Node.js, nestjs-bun served more requests in all five pairs of every workload. The paired median ratios ranged from 1.318× to 2.534× against platform-node, 1.414× to 2.687× against Fastify and 1.907× to 4.110× against Express. Higher throughput did not always mean lower latency. On JSON GET, Fastify on Node recorded a 3.48 ms p99 compared with 4.02 ms for nestjs-bun.

## Median requests per second

| Adapter | JSON | Text | Params + query | POST JSON | ValidationPipe | Middleware + guard + interceptor |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| @tsgonest/platform-bun@0.20.0 | 78,804 | 37,272 | 118,504 | 48,628 | 42,342 | 68,089 |
| nestjs-bun@1.1.0 | 75,311 | 40,419 | 120,776 | 50,417 | 40,434 | 69,215 |
| nestjs-platform-bun@0.1.0 | 72,120 | 40,269 | 114,335 | 33,382 | 34,164 | 63,880 |
| Bun / Fastify | 54,889 | 25,520 | 91,567 | 32,626 | 31,916 | 47,149 |
| Node / platform-node | 50,467 | 15,803 | 68,417 | 22,228 | 29,938 | 45,340 |
| Node / Fastify | 50,323 | 15,747 | 63,818 | 19,679 | 29,693 | 41,247 |
| @nathapp/nestjs-platform-bun@0.1.1 | 50,112 | 21,607 | 79,388 | 25,845 | 28,553 | 48,434 |
| Bun / Express | 41,656 | 19,361 | 71,486 | 20,803 | 24,834 | 42,241 |
| Node / Express | 31,733 | 10,838 | 37,964 | 11,888 | 22,114 | 28,177 |

## Median of per-run p99 latencies in milliseconds

| Adapter | JSON | Text | Params + query | POST JSON | ValidationPipe | Middleware + guard + interceptor |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| @tsgonest/platform-bun@0.20.0 | 3.94 | 6.49 | 3.40 | 5.55 | 7.12 | 4.72 |
| nestjs-bun@1.1.0 | 4.02 | 6.04 | 3.24 | 5.47 | 7.22 | 5.01 |
| nestjs-platform-bun@0.1.0 | 4.29 | 6.27 | 3.53 | 7.62 | 8.86 | 5.02 |
| Bun / Fastify | 5.25 | 9.94 | 2.34 | 7.41 | 9.51 | 5.80 |
| Node / platform-node | 3.51 | 10.36 | 2.16 | 8.36 | 6.07 | 4.27 |
| Node / Fastify | 3.48 | 10.43 | 2.40 | 9.31 | 7.55 | 4.77 |
| @nathapp/nestjs-platform-bun@0.1.1 | 6.31 | 10.85 | 4.55 | 9.47 | 10.53 | 5.19 |
| Bun / Express | 6.58 | 13.04 | 3.53 | 11.64 | 10.45 | 6.24 |
| Node / Express | 5.88 | 16.86 | 4.02 | 13.67 | 9.11 | 6.88 |

## Paired throughput ratio of nestjs-bun to each adapter

| Adapter | JSON | Text | Params + query | POST JSON | ValidationPipe | Middleware + guard + interceptor |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| @tsgonest/platform-bun@0.20.0 | 1.033 | 1.084 | 1.020 | 1.039 | 0.955 | 1.025 |
| nestjs-bun@1.1.0 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| nestjs-platform-bun@0.1.0 | 1.044 | 1.013 | 1.057 | 1.506 | 1.153 | 1.085 |
| Bun / Fastify | 1.280 | 1.591 | 1.322 | 1.512 | 1.267 | 1.393 |
| Node / platform-node | 1.454 | 2.534 | 1.765 | 2.225 | 1.318 | 1.560 |
| Node / Fastify | 1.560 | 2.687 | 1.897 | 2.476 | 1.414 | 1.678 |
| @nathapp/nestjs-platform-bun@0.1.1 | 1.503 | 1.871 | 1.544 | 1.893 | 1.325 | 1.428 |
| Bun / Express | 1.764 | 2.088 | 1.699 | 2.343 | 1.562 | 1.631 |
| Node / Express | 2.474 | 3.855 | 3.168 | 4.110 | 1.907 | 2.470 |

A value above 1 means nestjs-bun served more requests per second. Each cell is the median of within-round ratios. Latency was measured at achieved throughput, not at a fixed request rate.

## HTTP behavior

| Adapter | Preflights | 404 | HEAD | Invalid DTO | Malformed JSON | Whitelist |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| @tsgonest/platform-bun@0.20.0 | 6/6 | OK | OK | OK | 201 (expected 400) | OK |
| nestjs-bun@1.1.0 | 6/6 | OK | OK | OK | OK | OK |
| nestjs-platform-bun@0.1.0 | 6/6 | OK | OK | OK | OK | OK |
| Bun / Fastify | 6/6 | OK | OK | OK | OK | OK |
| Node / platform-node | 6/6 | OK | OK | OK | OK | OK |
| Node / Fastify | 6/6 | OK | OK | OK | OK | OK |
| @nathapp/nestjs-platform-bun@0.1.1 | 6/6 | OK | OK | OK | OK | OK |
| Bun / Express | 6/6 | OK | OK | OK | OK | OK |
| Node / Express | 6/6 | OK | OK | OK | OK | OK |

The malformed JSON probe sent a single opening brace to POST /post with Content-Type application/json. @tsgonest/platform-bun 0.20.0 returned 201 with an empty body on a separate repeat of the same fixture. All other configurations returned 400.

Each preflight checks status, media type, exact response body and the middleware header where applicable. The JSON job also checks an unknown route (404), HEAD on the JSON route (200 with no response body), invalid DTO and malformed JSON (400 each), and stripping extra DTO fields (201). These five probes are diagnostic and do not exclude an adapter from throughput tests. They cover a small subset of Nest behavior.

## Release compatibility

| Nest | Bun | Passed | Skipped | Failed |
| --- | --- | ---: | ---: | ---: |
| 11.0.1 | 1.4.3 | 288 | 20 | 0 |
| 11.2.15 | 1.5.0 | 299 | 9 | 0 |
| 12.6.3 | 1.4.3 | 307 | 1 | 0 |
| 12.6.3 | 1.4.5 | 307 | 1 | 0 |
| 12.6.3 | 1.5.0 | 307 | 1 | 0 |
| 12.7.6 | 1.5.0 | 307 | 1 | 0 |

Release CI ran the project suite with PostgreSQL and Redis. The published package also passed HTTP-only pnpm 10.30.0 installs on Nest 11.0.1 and 12.7.6 with automatic peer installation enabled and disabled, frozen reinstalls and mixed listeners. Node.js is the runtime for the official Nest adapters tested here. Native nestjs-bun operations require Bun.

## Reproduction

Run the [HTTP comparison workflow](../.github/workflows/benchmark.yml) at commit `4596811`. Its build step compares the entire compiled dist directory to the public npm archive before timing. The workload uses Nest 12.6.3 with default parsing, Bun 1.5.0, Node.js 24.21.0 and oha 1.17.0. The three third-party Bun adapters use the fixture's Nest peers.

Five independently shuffled rounds per workload, a fresh process per adapter and round, 3 seconds of warmup followed by 6 seconds of measurement, HTTP/1.1 loopback, 128 keep-alive connections, 5-second timeout. One logical CPU for the server and three for the load generator. Calibration requires less than 70% peak generator CPU against raw Bun.serve. Invalid runs include timeouts, errors and unexpected statuses during warmup or measurement. Cells with fewer than three valid runs or pairs are omitted. These are short synthetic HTTP tests without database or external service calls.

## Run data

The original runner also scheduled unrelated WebSocket workloads between HTTP runs and attempted SQL and Redis preflights without configured services. The archived files preserve those entries. To reproduce these tables, select only runs and validations whose scenario matches the file's httpScenario. For the five extra checks, use the JSON file's compatibility entries without a target driver. Subsequent runs of the HTTP workflow exclude the extra workloads.

| Workload | CPU | Peak generator use | Valid / attempted |
| --- | ---: | ---: | ---: |
| [POST JSON](results/http/1.1.0/post.json) | AMD EPYC 9V74 80-Core Processor | 43.7% | 45/45 |
| [Middleware + guard + interceptor](results/http/1.1.0/chain.json) | AMD EPYC 9V45 96-Core Processor | 43.3% | 45/45 |
| [Params + query](results/http/1.1.0/params.json) | Intel(R) Xeon(R) 6975P-C | 50.9% | 45/45 |
| [JSON](results/http/1.1.0/json.json) | AMD EPYC 9V45 96-Core Processor | 43.0% | 45/45 |
| [ValidationPipe](results/http/1.1.0/validated.json) | AMD EPYC 9V45 96-Core Processor | 45.0% | 45/45 |
| [Text](results/http/1.1.0/text.json) | AMD EPYC 7763 64-Core Processor | 44.3% | 45/45 |
