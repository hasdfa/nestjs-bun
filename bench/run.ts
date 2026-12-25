import { randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarios, subscriberCount, payloadBytes } from './scenarios.js';
import type { Scenario } from './scenarios.js';

type Runtime = 'Node' | 'Bun';
export type Target = { runtime: Runtime; adapter: string; driver?: string; package?: string };
type Task = { target: Target; scenario: Scenario };
type OhaResult = {
  summary: { total: number; requestsPerSec: number };
  metrics: { latency_ms: { p50: number; p99: number } };
  statusCodeDistribution: Record<string, number>;
  errorDistribution: Record<string, number>;
};
type FanoutMetrics = { receivers: number; publications: number; elapsed: number; deliveries: number; deliveriesPerSecond: number; p50: number; p99: number };
type FanoutResult = { error?: string; warmup?: FanoutMetrics; measure?: FanoutMetrics };
export type Metrics = { rate: number; p50: number; p99: number; startupMs: number; idleRssKiB: number; afterRssKiB: number };
export type Run = Task & { round: number; invalid?: string; context: CpuSample[]; warmup?: unknown; measure?: unknown; metrics?: Metrics };
export type Validation = Task & { eligible: boolean; reason?: string };
type CpuSample = { elapsedMs: number; load: number[]; cores: Record<string, { utilization: number; steal: number }> };
type GeneratorSample = { elapsedMs: number; utilization: number };
type Child = { kill(signal?: number | NodeJS.Signals): void; exited: Promise<number>; exitCode: number | null };

const root = fileURLToPath(new URL('../', import.meta.url));
const oha = findOha();
const fixture = resolve(root, 'bench/dist/bootstrap.js');
const nativeDist = resolve(root, process.env.PLATFORM_BUN_NATIVE_DIST ?? 'bench/.artifacts/native');
const quick = process.argv.includes('--quick');
const soak = process.argv.includes('--soak');
const httpScenario = process.env.BENCH_HTTP_SCENARIO;
const httpCases = ['text', 'json', 'params', 'post', 'validated', 'chain'] as const;
if (httpScenario && (quick || soak || !httpCases.some(name => name === httpScenario))) {
  throw new Error('Expected a standalone HTTP scenario: ' + httpCases.join(', '));
}
const rounds = httpScenario ? 5 : quick || soak ? 1 : 7;
const warmup = httpScenario ? 3 : quick ? 1 : 5;
const measure = httpScenario ? 6 : quick ? 1 : soak ? 60 : 10;
const processes = new Set<Child>();
const activeEnvs = ['PLATFORM_BUN_TEST_POSTGRES', 'PLATFORM_BUN_TEST_REDIS'];
const env = { ...process.env, NODE_ENV: 'production', PLATFORM_BUN_NATIVE_DIST: nativeDist };

function findOha() {
  const executable = Bun.which(process.env.OHA ?? 'oha', { cwd: root });
  if (!executable) throw new Error('Install oha on PATH or set OHA to its executable');
  return executable;
}

function subprocess(command: string[], cwd = root) {
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  processes.add(child);
  void child.exited.then(() => processes.delete(child));
  return child;
}

async function stop(child: Child) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([child.exited, Bun.sleep(1500)]);
  if (child.exitCode === null) child.kill('SIGKILL');
  await child.exited;
}

process.once('SIGINT', () => { void Promise.all([...processes].map(stop)).then(() => process.exit(130)); });
process.once('SIGTERM', () => { void Promise.all([...processes].map(stop)).then(() => process.exit(143)); });

function sanitized(value: unknown): string {
  let text = value instanceof Error ? value.message : String(value);
  for (const name of activeEnvs) {
    const url = process.env[name];
    if (!url) continue;
    text = text.replaceAll(url, '[disposable connection URL]');
    const password = new URL(url).password;
    if (password) text = text.replaceAll(password, '[disposable password]');
  }
  return text.replaceAll(root, '').replaceAll(nativeDist, '[native build]')
    .replace(/\/(?:home|Users|tmp)\/[^\s:'"\])]+/g, '[local path]');
}

function command(args: string[]) {
  const result = Bun.spawnSync(args, { cwd: root, env });
  if (result.exitCode !== 0) throw new Error(sanitized(result.stderr.toString() || args.join(' ')));
  return result.stdout.toString().trim();
}

function deadline<T>(task: Promise<T>, ms: number, description: string) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(description)), ms);
    task.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const affinity = command(['taskset', '-pc', String(process.pid)]).split(':').at(-1)!.trim();
const allowed = affinity.split(',').flatMap(range => {
  const [first, last] = range.split('-').map(Number);
  return Array.from({ length: (last ?? first) - first + 1 }, (_, idx) => first + idx);
});
const fullServerCores = httpScenario ? 1 : 2;
const fullGeneratorCores = httpScenario ? 3 : 4;
if (allowed.length < (quick ? 2 : fullServerCores + fullGeneratorCores)) throw new Error(quick
  ? 'Quick benchmark requires two affinity CPUs'
  : `Benchmark requires ${fullServerCores + fullGeneratorCores} affinity CPUs`);
const serverCores = allowed.slice(0, Math.min(fullServerCores, allowed.length - 1));
const generatorCores = allowed.slice(serverCores.length, serverCores.length + fullGeneratorCores);
const fullConnections = 128;
const quickConnectionsPerCore = 8;
const connections = generatorCores.length === fullGeneratorCores ? fullConnections : generatorCores.length * quickConnectionsPerCore;
const sampled = [...serverCores, ...generatorCores];
const onServer = ['taskset', '-c', serverCores.join(',')];
const onGenerator = ['taskset', '-c', generatorCores.join(',')];

function targets(): Task[] {
  if (soak) {
    const target: Target = { runtime: 'Bun', adapter: 'nestjs-bun' };
    return [
      { scenario: 'json', target },
      { scenario: 'validated', target },
      { scenario: 'sql', target: { ...target, driver: 'bun-sql' } },
      { scenario: 'redis', target: { ...target, driver: 'bun-redis' } },
      { scenario: 'ws', target: { ...target, driver: 'native topics' } },
    ];
  }
  const native = existsSync(resolve(nativeDist, 'http/index.js'));
  const http: Target[] = [
    { runtime: 'Node', adapter: 'raw', driver: 'node:http' },
    ...['Express', 'Fastify', 'platform-node'].map(adapter => ({ runtime: 'Node' as const, adapter })),
    { runtime: 'Bun', adapter: 'raw', driver: 'Bun.serve' },
    ...['Express', 'Fastify', 'nestjs-bun'].map(adapter => ({ runtime: 'Bun' as const, adapter })),
    { runtime: 'Bun', adapter: 'tsgonest', package: '@tsgonest/platform-bun@0.20.0' },
    { runtime: 'Bun', adapter: 'nathapp', package: '@nathapp/nestjs-platform-bun@0.1.1' },
    { runtime: 'Bun', adapter: 'zaki', package: 'nestjs-platform-bun@0.1.0' },
  ];
  if (httpScenario && process.env.BENCH_NPM_BASELINE) {
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    http.push({ runtime: 'Bun', adapter: 'npm', package: 'nestjs-bun@' + version });
  }
  const work: Task[] = [];
  for (const scenario of httpCases) {
    if (httpScenario) {
      if (scenario === httpScenario) {
        for (const target of http) if (target.adapter !== 'raw') work.push({ scenario, target });
        if (scenario === 'validated') work.push({ scenario, target: { runtime: 'Bun', adapter: 'nestjs-bun/validation' } });
      }
      continue;
    }
    for (const target of http) work.push({ scenario, target });
    if (native && (scenario === 'text' || scenario === 'json' || scenario === 'params')) {
      work.push({ scenario, target: { runtime: 'Bun', adapter: 'nestjs-bun/no-parser' } });
      work.push({ scenario, target: { runtime: 'Bun', adapter: 'native-routes' } });
    }
  }
  if (httpScenario) return work;
  for (const driver of ['bun-sql', 'pg', 'postgres']) work.push({ scenario: 'sql', target: { runtime: 'Bun', adapter: 'nestjs-bun', driver } });
  for (const driver of ['pg', 'postgres']) work.push({ scenario: 'sql', target: { runtime: 'Node', adapter: 'Fastify', driver } });
  for (const driver of ['bun-redis', 'ioredis']) work.push({ scenario: 'redis', target: { runtime: 'Bun', adapter: 'nestjs-bun', driver } });
  const fanoutTargets: Target[] = [
    { runtime: 'Bun', adapter: 'nestjs-bun', driver: 'native topics' },
    { runtime: 'Node', adapter: 'platform-ws', driver: 'loop' },
    { runtime: 'Bun', adapter: 'platform-ws', driver: 'loop' },
    { runtime: 'Node', adapter: 'Socket.IO', driver: 'rooms' },
    { runtime: 'Bun', adapter: 'zaki', driver: 'native topics', package: 'nestjs-platform-bun@0.1.0' },
  ];
  for (const target of fanoutTargets) work.push({ scenario: 'ws', target });
  return work;
}

function shuffle<T>(input: T[]) {
  const values = [...input];
  for (let i = values.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

function sampleCores() {
  const lines = readFileSync('/proc/stat', 'utf8').split('\n');
  return Object.fromEntries(sampled.map(cpu => {
    const values = lines.find(line => line.startsWith(`cpu${cpu} `))!.split(/\s+/).slice(1, 9).map(Number);
    return [String(cpu), { total: values.reduce((a, b) => a + b, 0), idle: values[3] + values[4], steal: values[7] }];
  }));
}

function monitor(samples: CpuSample[]) {
  let previous = sampleCores();
  const start = performance.now();
  const take = () => {
    const next = sampleCores();
    const cores: CpuSample['cores'] = {};
    for (const core of Object.keys(next)) {
      const current = next[core];
      const before = previous[core];
      const total = current.total - before.total;
      cores[core] = {
        utilization: total ? 1 - (current.idle - before.idle) / total : 0,
        steal: total ? (current.steal - before.steal) / total : 0,
      };
    }
    const load = readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).map(Number);
    samples.push({ elapsedMs: performance.now() - start, load, cores });
    previous = next;
  };
  const timer = setInterval(take, 1000);
  return () => { clearInterval(timer); take(); };
}

function rssKiB(pid: number) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
}

async function serverFor({ target, scenario }: Task) {
  const start = performance.now();
  const executable = target.runtime === 'Bun' ? process.execPath : 'node';
  const child = subprocess([...onServer, executable, fixture, target.runtime, target.adapter, scenario, target.driver ?? '']);
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const readReady = async () => {
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error(await stderr || `Server exited with code ${await child.exited}`);
      text += decoder.decode(value, { stream: true });
      const match = /^BENCH_READY (http:\/\/[^\r\n]+)\r?\n/m.exec(text);
      if (match) return new URL(match[1]);
    }
  };
  try {
    const url = await deadline(readReady(), 12000, 'Timed out before listener became ready');
    void reader.cancel().catch(() => undefined);
    return { child, url, start };
  } catch (error) {
    await stop(child);
    throw error;
  }
}

async function validateResponse(server: URL, scenario: Scenario) {
  const expected = scenarios[scenario];
  const input = 'input' in expected ? expected.input : undefined;
  const url = new URL(expected.path, server);
  const response = await fetch(url, {
    method: input ? 'POST' : 'GET', body: input, headers: input ? { 'content-type': 'application/json' } : {},
    signal: AbortSignal.timeout(3500),
  });
  const body = await response.text();
  if (response.status !== expected.status) throw new Error(`expected HTTP ${expected.status}, received ${response.status}`);
  const mediaType = response.headers.get('content-type')?.split(';')[0];
  if (mediaType !== expected.type) throw new Error(`expected ${expected.type}, received ${mediaType ?? 'no content type'}`);
  if (body !== expected.body) throw new Error(`expected ${JSON.stringify(expected.body)}, received ${JSON.stringify(body.slice(0, 180))}`);
  if ('header' in expected && response.headers.get('x-benchmark') !== expected.header) {
    throw new Error('middleware effect missing');
  }
  return url;
}

function cpuTicks(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(fields[11]) + Number(fields[12]);
}

async function jsonProcess<T>(args: string[], timeout: number, sampling?: GeneratorSample[]) {
  const child = subprocess(args);
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    if (sampling) {
      const ticksPerSecond = Number(command(['getconf', 'CLK_TCK']));
      const start = performance.now();
      let prev = start;
      let ticks = cpuTicks(child.pid);
      timer = setInterval(() => {
        if (child.exitCode !== null) return;
        try {
          const now = performance.now();
          const currentTicks = cpuTicks(child.pid);
          sampling.push({ elapsedMs: now - start,
            utilization: (currentTicks - ticks) / ticksPerSecond / ((now - prev) / 1000) / generatorCores.length });
          prev = now;
          ticks = currentTicks;
        } catch {
          // The process may exit between the check and the proc read.
        }
      }, 1000);
    }
    const [stdout, stderr, status] = await deadline(Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]), timeout, 'Load generator timed out');
    let result: T;
    try { result = JSON.parse(stdout); } catch { throw new Error(stderr || 'Load generator returned no JSON'); }
    return { result, status, cpuMicros: Number(child.resourceUsage()?.cpuTime.total ?? 0n) };
  } finally {
    clearInterval(timer);
    await stop(child);
  }
}

function httpLoad(url: URL, scenario: Scenario, duration: number, sampling?: GeneratorSample[]) {
  const expected = scenarios[scenario];
  const input = 'input' in expected ? ['-m', 'POST', '-H', 'Content-Type: application/json', '-d', expected.input] : [];
  return jsonProcess<OhaResult>([
    ...onGenerator, oha, '--no-tui', '--output-format', 'json', '--http-version', '1.1',
    '--worker-threads', String(generatorCores.length),
    // Keep the smoke test below saturation on shared CI runners.
    ...(quick && soak ? ['-q', '1000'] : []),
    '-c', String(connections), '-z', duration + 's', '-w', '-t', '5s', ...input, String(url),
  ], (duration + 8) * 1000, sampling);
}

function fanout(server: URL, target: Target, warmup: number, duration: number, count: number) {
  return jsonProcess<FanoutResult>([
    ...onGenerator, process.execPath, resolve(root, 'bench/fanout.ts'),
    server.origin, target.adapter, String(warmup), String(duration), String(count),
  ], (warmup + duration + 30) * 1000);
}

function validity(data: OhaResult, expected: number, status: number, seconds: number) {
  if ((soak || httpScenario) && (!(data.summary.total >= seconds) || !(data.summary.requestsPerSec > 0) ||
    !Number.isFinite(data.metrics.latency_ms.p50) || !Number.isFinite(data.metrics.latency_ms.p99))) {
    return 'Incomplete HTTP load result';
  }
  const errors = Object.entries(data.errorDistribution).filter(([, count]) => count > 0);
  const badStatuses = Object.entries(data.statusCodeDistribution).filter(([code, count]) => +code !== expected && count > 0);
  if (status || errors.length || badStatuses.length || !data.statusCodeDistribution[expected]) {
    return `load process exited ${status}, unexpected statuses ${JSON.stringify(badStatuses)}, errors ${JSON.stringify(errors)}`;
  }
}

const compatibility: { target: Target; check: string; expected: number; actual: number | string }[] = [];

async function checkHttp(server: URL, target: Target) {
  const cases = [
    ['missing route', '/missing', 'GET', 404],
    ['HEAD', '/json', 'HEAD', 200],
    ['invalid DTO', '/validated', 'POST', 400, '{"name":"test","count":"oops"}'],
    ['malformed JSON', '/post', 'POST', 400, '{'],
    ['whitelist', '/validated', 'POST', 201, '{"name":"Bun","count":7,"extra":true}'],
  ] as const;
  for (const [check, path, method, expected, body] of cases) {
    try {
      const response = await fetch(new URL(path, server), {
        method, body, headers: body ? { 'content-type': 'application/json' } : {},
        signal: AbortSignal.timeout(3500),
      });
      const text = await response.text();
      const wrongBody = (check === 'HEAD' && text !== '') ||
        (check === 'whitelist' && text !== scenarios.validated.body);
      compatibility.push({ target, check, expected, actual: wrongBody ? response.status + ' unexpected body' : response.status });
    } catch (error) {
      compatibility.push({ target, check, expected, actual: sanitized(error) });
    }
  }
}

async function validate(work: Task[]): Promise<Validation[]> {
  const validations: Validation[] = [];
  for (const task of work) {
    let server: Awaited<ReturnType<typeof serverFor>> | undefined;
    try {
      server = await serverFor(task);
      await validateResponse(server.url, task.scenario);
      if (task.scenario === 'ws') {
        const { result, status } = await fanout(server.url, task.target, 0, 0, 8);
        if (status || result.measure?.deliveries !== 8) throw new Error(result.error ?? 'WS preflight did not deliver eight frames');
      }
      if (httpScenario === 'json') await checkHttp(server.url, task.target);
      validations.push({ ...task, eligible: true });
    } catch (error) {
      validations.push({ ...task, eligible: false, reason: sanitized(error) });
      console.error(`Preflight ${task.target.runtime}/${task.target.adapter}/${task.target.driver ?? '-'} ${task.scenario}: ${sanitized(error)}`);
    } finally {
      if (server) await stop(server.child);
    }
  }
  for (const failure of validations.filter(item => !item.eligible && item.target.package && item.scenario !== 'ws')) {
    for (const item of validations) {
      if (item.eligible && item.target.package === failure.target.package && item.scenario !== 'ws') {
        item.eligible = false;
        item.reason = `Package failed the ${failure.scenario} HTTP preflight`;
      }
    }
  }
  return validations;
}

async function calibrate() {
  const server = await serverFor({ target: { runtime: 'Bun', adapter: 'raw' }, scenario: 'text' });
  const context: CpuSample[] = [];
  const generatorSamples: GeneratorSample[] = [];
  try {
    const url = await validateResponse(server.url, 'text');
    const duration = quick ? 2 : 10;
    const end = monitor(context);
    try {
      const probe = await httpLoad(url, 'text', duration, generatorSamples);
      const utilization = probe.cpuMicros / 1e6 / probe.result.summary.total / generatorCores.length;
      const peak = Math.max(utilization, ...generatorSamples.map(sample => sample.utilization));
      const invalid = validity(probe.result, 200, probe.status, duration);
      return { tool: command([oha, '--version']), cpuMicros: probe.cpuMicros, utilization, peak, headroom: !invalid && peak < 0.7,
        expectedStatus: 200, invalid, result: probe.result, context, generatorSamples };
    } finally {
      end();
    }
  } finally {
    await stop(server.child);
  }
}

async function run(task: Task, round: number): Promise<Run> {
  const output: Run = { ...task, round, context: [] };
  let server: Awaited<ReturnType<typeof serverFor>> | undefined;
  const done = monitor(output.context);
  try {
    server = await serverFor(task);
    const first = await validateResponse(server.url, 'text');
    const startupMs = performance.now() - server.start;
    const idleRssKiB = rssKiB(server.child.pid);
    const url = task.scenario === 'text' ? first : await validateResponse(server.url, task.scenario);
    if (task.scenario === 'ws') {
      const { result, status } = await fanout(server.url, task.target, warmup, measure, subscriberCount);
      output.warmup = result.warmup;
      output.measure = result;
      const metrics = result.measure;
      if (status || !metrics) throw new Error(result.error ?? 'WS load process failed');
      if (soak) {
        for (const [phase, seconds] of [[result.warmup, warmup], [metrics, measure]] as const) {
          if (!phase || phase.receivers !== subscriberCount || !(phase.elapsed >= seconds) ||
            !(phase.deliveriesPerSecond > 0) || phase.deliveries !== subscriberCount * phase.publications ||
            !Number.isFinite(phase.p50) || !Number.isFinite(phase.p99)) throw new Error('Incomplete WS load result');
        }
      }
      output.metrics = { startupMs, idleRssKiB, afterRssKiB: rssKiB(server.child.pid),
        rate: metrics.deliveriesPerSecond, p50: metrics.p50, p99: metrics.p99 };
    } else {
      const status = scenarios[task.scenario].status;
      const warmed = await httpLoad(url, task.scenario, warmup);
      output.warmup = warmed;
      const measured = await httpLoad(url, task.scenario, measure);
      output.measure = measured;
      output.invalid = validity(warmed.result, status, warmed.status, warmup)
        ?? validity(measured.result, status, measured.status, measure);
      const metrics = measured.result.metrics.latency_ms;
      output.metrics = { startupMs, idleRssKiB, afterRssKiB: rssKiB(server.child.pid),
        rate: measured.result.summary.requestsPerSec, p50: metrics.p50, p99: metrics.p99 };
    }
  } catch (error) {
    output.invalid = sanitized(error);
  } finally {
    done();
    if (server) await stop(server.child);
  }
  return output;
}

const buildSha = command(['git', 'rev-parse', 'HEAD']);
const experimentSha = !httpScenario && !soak && existsSync(resolve(nativeDist, '../native-sha'))
  ? readFileSync(resolve(nativeDist, '../native-sha'), 'utf8').trim() : undefined;
if (!httpScenario && !quick && !soak && !experimentSha) throw new Error('Full run requires the verified native-routes build');
command([process.execPath, 'run', 'build']);
command([process.execPath, 'x', 'tsc', '-p', 'bench/tsconfig.json']);
const work = targets();
const stamp = new Date().toISOString().replaceAll(':', '-');
const path = resolve(root, 'bench/results', httpScenario ? 'http/' + httpScenario : soak ? 'soak' : '.', (quick ? 'quick-' : '') + stamp + '.json');
const order: Task[][] = [];
const runs: Run[] = [];
const validations: Validation[] = [];
const result = {
  httpScenario, compatibility,
  complete: false, quick, soak: soak || undefined, rounds, warmupSeconds: warmup, measuredSeconds: measure, connections, stamp,
  releaseSha: buildSha, experimentSha, serverCores, generatorCores, order, runs, validations,
  host: { platform: platform(), kernel: release(), cpu: cpus()[0]?.model, logicalCpus: availableParallelism(), memory: totalmem() },
  versions: { bun: process.versions.bun, node: soak ? undefined : command(['node', '--version']), oha: command([oha, '--version']),
    toolSha256: command(['sha256sum', oha]).split(' ')[0] },
  settings: { sqlPoolSize: 10, sqlPreparedStatements: false, redisAutoPipelining: false, wsSubscribers: subscriberCount,
    wsPayloadBytes: payloadBytes, wsCompression: false,
    requestTimeoutSeconds: 5, defaultNestBodyParser: true },
  calibration: await calibrate(),
};

async function save() {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path + '.tmp', JSON.stringify(result, null, 2) + '\n');
  await rename(path + '.tmp', path);
}

await save();
console.log(`Results ${path}`);
console.log(`Calibration ${(result.calibration.utilization * 100).toFixed(1)}% of ${generatorCores.length} generator CPUs`);
if (!result.calibration.headroom) throw new Error('Generator failed calibration on raw Bun.serve');

validations.push(...await validate(work));
const eligible = validations.filter(item => item.eligible).map(({ scenario, target }) => ({ scenario, target }));
for (let round = 1; round <= rounds; round++) order.push(soak ? eligible : shuffle(eligible));
await save();
if (soak && eligible.length !== work.length) throw new Error('Soak preflight failed');
for (const [index, round] of order.entries()) {
  console.log(`Round ${index + 1}/${rounds}, ${round.length} targets`);
  for (const task of round) {
    const record = await run(task, index + 1);
    runs.push(record);
    const label = `${task.scenario} ${task.target.runtime}/${task.target.adapter}/${task.target.driver ?? '-'}`;
    console.log(`${runs.length}/${rounds * round.length} ${label} ${record.invalid ?? record.metrics?.rate.toFixed(0)}`);
    await save();
  }
}
if (soak && (runs.length !== work.length || runs.some(record => record.invalid !== undefined || !record.metrics))) {
  throw new Error('Soak failed. See the saved results for invalid or missing measurements.');
}
result.complete = true;
await save();
