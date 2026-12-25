import { $ } from 'bun';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { parseArgs } from 'node:util';
import { compare, probe } from './parity.js';
import type { Parity } from './parity.js';
import { commentBody, hotNotes, kinds, mix, scenarios, token } from './requests.js';
import type { Kind, Scenario } from './requests.js';
import { startServices } from './services.js';
import { variantNames, variants } from './src/variants.js';
import type { Variant } from './src/variants.js';

export type Load = {
  requests: number; seconds: number; rate: number; p50: number; p95: number; p99: number;
  /** Failed requests plus replies with an unexpected status. */
  errors: number; generatorCpu: number; raw: unknown;
};
export type Run = {
  scenario: Scenario; variant: Variant; round: number; position: number; invalid?: string;
  load?: Load; serverCpuSeconds?: number; peakRssMiB?: number;
  cache?: { hits: number; misses: number }; cores?: Record<string, { busy: number; steal: number }>; stderr?: string;
};
type Child = Bun.Subprocess<'ignore', 'pipe', 'pipe'>;

const { values: flags, positionals } = parseArgs({ allowPositionals: true, options: { smoke: { type: 'boolean', default: false } } });
const parityOnly = positionals[0] === 'parity';
const selected = parityOnly ? [] : positionals.length ? positionals as Scenario[] : [...scenarios];
if (selected.some(name => !scenarios.includes(name))) throw new Error(`Usage: bun run.ts [parity | ${scenarios.join(' | ')}] [--smoke]`);

const settings = flags.smoke
  ? { rounds: 1, warmupSeconds: 1, measuredSeconds: 1, connections: 16 }
  : { rounds: 10, warmupSeconds: 5, measuredSeconds: 10, connections: 64 };
// A run is rejected above either limit, because the generator could then have held the server back.
const limits = { generatorCpu: 0.7, shareOfCeiling: 0.5 };

process.chdir(import.meta.dir);
const affinity = (await $`taskset -pc ${process.pid}`.text()).split(':').at(-1)!.trim();
const allowed = affinity.split(',').flatMap(range => {
  const [first, last = first] = range.split('-').map(Number);
  return Array.from({ length: last! - first! + 1 }, (_, index) => first! + index);
});
if (allowed.length < 4) throw new Error('The benchmark needs four CPUs');
const cores = { server: `${allowed[0]}`, databases: `${allowed[1]},${allowed[2]}`, generator: `${allowed[3]}` };

const oha = Bun.which(process.env.OHA ?? 'oha', { cwd: process.env.PWD });
if (!oha && !parityOnly) throw new Error('Install oha on PATH or set OHA to its absolute path');
await $`bun run build`.quiet();

const secret = randomBytes(32).toString('hex');
// Must outlive a run of all scenarios.
const bearer = token(secret, 86_400);
const children = new Set<Child>();
const services = await startServices(cores.databases);
const { databaseUrl, redisUrl } = services;
const ticksPerSecond = Number(await $`getconf CLK_TCK`.text());

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    for (const child of children) child.kill('SIGKILL');
    void services.stop().finally(() => process.exit(1));
  });
}

function spawn(cpuList: string, command: string[], env: Record<string, string>) {
  const child = Bun.spawn(['taskset', '-c', cpuList, ...command], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  children.add(child);
  void child.exited.then(() => children.delete(child));
  return child;
}

async function startServer(command: string[]) {
  const child = spawn(cores.server, command, { DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, JWT_SECRET: secret });
  const stderr = new Response(child.stderr).text();
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  let output = '';
  for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
    output += chunk;
    const origin = /^READY (\S+)$/m.exec(output)?.[1];
    if (!origin) continue;
    clearTimeout(timer);
    return {
      pid: child.pid, origin,
      async stop() {
        child.kill('SIGKILL');
        await child.exited;
        return (await stderr).slice(0, 4_000);
      },
    };
  }
  throw new Error(`The server did not start: ${await stderr}`);
}

const startVariant = (variant: Variant) =>
  startServer([variants[variant].runtime === 'bun' ? process.execPath : 'node', 'dist/src/main.js', variant]);

type OhaOutput = {
  summary: { total: number; requestsPerSec: number };
  metrics: { latency_ms: { p50: number; p95: number; p99: number } };
  statusCodeDistribution: Record<string, number>; errorDistribution: Record<string, number>;
};
type MixedOutput = {
  seconds: number; cpuSeconds: number; requests: number; p50: number; p95: number; p99: number;
  unexpected: number; errors: Record<string, number>;
};
const sum = (counts: Record<string, number>) => Object.values(counts).reduce((total, count) => total + count, 0);

async function runLoad(scenario: Scenario, origin: string, seconds: number): Promise<Load> {
  const connections = String(settings.connections);
  let command = [process.execPath, 'mixed-load.ts', origin, connections, String(seconds)];
  if (scenario !== 'mixed') {
    const { method, path } = kinds[scenario];
    const urls = `${directory}/urls.txt`;
    writeFileSync(urls, Array.from({ length: hotNotes }, (_, n) => origin + path(n)).join('\n') + '\n');
    command = [oha!, '--no-tui', '--output-format', 'json', '--http-version', '1.1', '--worker-threads', '1',
      '-c', connections, '-z', `${seconds}s`, '-w', '-t', '5s', '-m', method, '-H', `Authorization: Bearer ${bearer}`,
      ...method === 'POST' ? ['-H', 'Content-Type: application/json', '-d', commentBody] : [], '--urls-from-file', urls];
  }
  const child = spawn(cores.generator, command, { TOKEN: bearer });
  const timer = setTimeout(() => child.kill('SIGKILL'), (seconds + 15) * 1_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`The load generator failed with ${code}: ${stderr}`);
  if (scenario === 'mixed') {
    const raw = JSON.parse(stdout) as MixedOutput;
    const { requests, p50, p95, p99 } = raw;
    return { requests, seconds: raw.seconds, rate: requests / raw.seconds, p50, p95, p99,
      errors: raw.unexpected + sum(raw.errors), generatorCpu: raw.cpuSeconds / raw.seconds, raw };
  }
  const raw = JSON.parse(stdout) as OhaOutput;
  const cpuSeconds = Number(child.resourceUsage()!.cpuTime.total) / 1e6;
  const { p50, p95, p99 } = raw.metrics.latency_ms;
  const requests = sum(raw.statusCodeDistribution);
  const expected = raw.statusCodeDistribution[kinds[scenario].status] ?? 0;
  return { requests, seconds: raw.summary.total, rate: requests / raw.summary.total, p50, p95, p99,
    errors: requests - expected + sum(raw.errorDistribution), generatorCpu: cpuSeconds / raw.summary.total, raw };
}

/** User and system time of all threads. */
function cpuSeconds(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) / ticksPerSecond;
}

function coreTicks() {
  const lines = readFileSync('/proc/stat', 'utf8').split('\n');
  return allowed.slice(0, 4).map(cpu => {
    const ticks = lines.find(line => line.startsWith(`cpu${cpu} `))!.split(/\s+/).slice(1, 9).map(Number);
    return { cpu, total: ticks.reduce((a, b) => a + b, 0), idle: ticks[3]! + ticks[4]!, steal: ticks[7]! };
  });
}

function problem(load: Load, ceiling: number) {
  if (load.errors || !load.requests) return `${load.errors} errors in ${load.requests} replies`;
  if (load.generatorCpu > limits.generatorCpu) return `the generator used ${(load.generatorCpu * 100).toFixed(0)}% of its CPU`;
  if (load.rate > ceiling * limits.shareOfCeiling) return `the rate is above half of the generator's ceiling, ${ceiling.toFixed(0)}/s`;
}

async function measure(run: Run, ceiling: number, saveWarmup: (load: Load) => void) {
  await services.reset();
  const server = await startVariant(run.variant);
  try {
    const warmup = await runLoad(run.scenario, server.origin, settings.warmupSeconds);
    saveWarmup(warmup);
    run.invalid = problem(warmup, ceiling);
    if (run.invalid) {
      run.invalid = `warmup: ${run.invalid}`;
      return;
    }
    // Resets the kernel's peak RSS, so that it covers the measured phase only.
    writeFileSync(`/proc/${server.pid}/clear_refs`, '5');
    const cacheBefore = await services.cacheStats();
    const coresBefore = coreTicks();
    const cpuBefore = cpuSeconds(server.pid);
    run.load = await runLoad(run.scenario, server.origin, settings.measuredSeconds);
    run.serverCpuSeconds = cpuSeconds(server.pid) - cpuBefore;
    run.peakRssMiB = Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync(`/proc/${server.pid}/status`, 'utf8'))![1]) / 1024;
    run.cores = Object.fromEntries(coreTicks().map(({ cpu, total, idle, steal }, index) => {
      const before = coresBefore[index]!;
      const elapsed = total - before.total;
      return [cpu, { busy: 1 - (idle - before.idle) / elapsed, steal: (steal - before.steal) / elapsed }];
    }));
    const cache = await services.cacheStats();
    run.cache = { hits: cache.hits - cacheBefore.hits, misses: cache.misses - cacheBefore.misses };
    run.invalid = problem(run.load, ceiling);
  } finally {
    run.stderr = await server.stop() || undefined;
  }
}

/** Every variant takes every position twice, and the second half reverses who follows whom. */
function ordering() {
  const base = [...variantNames];
  for (let i = base.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [base[i], base[j]] = [base[j]!, base[i]!];
  }
  return Array.from({ length: settings.rounds }, (_, round) => {
    const order = round < base.length ? base : base.toReversed();
    const shift = round % base.length;
    return [...order.slice(shift), ...order.slice(0, shift)];
  });
}

const stamp = new Date().toISOString().replaceAll(':', '-');
let directory = '';
const save = (name: string, value: unknown) => writeFileSync(`${directory}/${name}.json`, JSON.stringify(value, null, 2) + '\n');
let failures = 0;

try {
  const parity: Record<string, Parity> = {};
  let sizes: Record<Kind, number> | undefined;
  for (const variant of variantNames) {
    await services.reset();
    const server = await startVariant(variant);
    try {
      const result = await probe(server.origin, secret, services);
      sizes ??= result.sizes;
      parity[variant] = result.replies;
    } finally {
      await server.stop();
    }
    compare(parity[variantNames[0]!]!, parity[variant], variant);
    console.log(`Parity ${variant}: ${Object.keys(parity[variant]).length} replies match`);
  }

  for (const scenario of selected) {
    directory = `results/${flags.smoke ? 'smoke-' : ''}${scenario}-${stamp}`;
    for (const name of ['runs', 'warmup']) mkdirSync(`${directory}/${name}`, { recursive: true });
    const target = await startServer([process.execPath, 'static-server.ts', JSON.stringify(sizes)]);
    const calibration = await runLoad(scenario, target.origin, flags.smoke ? 1 : 5).finally(target.stop);
    if (calibration.errors) throw new Error('The generator failed against the static server');
    console.log(`${scenario}: the generator reaches ${calibration.rate.toFixed(0)} requests/s against a static server`);
    const order = ordering();
    save('meta', {
      scenario, smoke: flags.smoke, settings, limits, cores, order, calibration, mix: scenario === 'mixed' ? mix : undefined,
      commit: (await $`git rev-parse HEAD`.text()).trim(), dirty: !!(await $`git status --porcelain`.text()),
      versions: { bun: Bun.version, node: (await $`node --version`.text()).trim(), oha: (await $`${oha} --version`.text()).trim() },
      images: services.images, host: { cpu: cpus()[0]?.model, count: cpus().length, kernel: release() },
    });
    save('parity', parity);
    for (const [index, variantsInRound] of order.entries()) {
      for (const [position, variant] of variantsInRound.entries()) {
        const run: Run = { scenario, variant, round: index + 1, position: position + 1 };
        const name = `${String(run.round).padStart(2, '0')}-${variant}`;
        try {
          await measure(run, calibration.rate, load => save(`warmup/${name}`, load));
        } catch (error) {
          run.invalid = String(error);
        }
        save(`runs/${name}`, run);
        if (run.invalid) failures++;
        console.log(`${scenario} ${name}: ${run.invalid ?? `${run.load!.rate.toFixed(0)} requests/s`}`);
      }
    }
    console.log(`Results: bench/app/${directory}`);
  }
} finally {
  for (const child of children) child.kill('SIGKILL');
  await services.stop();
}
if (failures) {
  console.error(`${failures} invalid runs`);
  process.exit(1);
}
