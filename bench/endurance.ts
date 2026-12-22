import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { payloadBytes, scenarios, wsPath } from './scenarios.js';

const quick = process.argv.includes('--quick');
const durationMs = quick ? 10_000 : 7_200_000;
const sampleMs = quick ? 2_000 : 60_000;
const root = join(import.meta.dir, '..');
const directory = join(root, 'bench/.artifacts/endurance');
mkdirSync(directory, { recursive: true });
const file = join(directory, new Date().toISOString().replaceAll(':', '-') + '.json');
const routes = [scenarios.json, scenarios.text, scenarios.params, scenarios.validated] as const;
const subscribers = 8;
const intervalMs = 200;
const samples: { elapsedMs: number; rssKiB: number; descriptors: number; cycles: number }[] = [];
const revision = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString().trim();
const server = Bun.spawn([process.execPath, 'bench/dist/bootstrap.js', 'Bun', 'nestjs-bun', 'ws'], {
  cwd: root, env: { ...process.env, NODE_ENV: 'production' }, stdout: 'pipe', stderr: 'inherit',
});
const clients: WebSocket[] = [];
const result = {
  revision, bun: Bun.version, nest: require('@nestjs/core/package.json').version as string,
  durationMs, intervalMs, subscribers, payloadBytes, start: '', end: '', complete: false,
  httpResponses: 0, deliveries: 0, cycles: 0, replacements: 0, slowestCycleMs: 0, samples, errors: [] as string[],
};
function save() {
  writeFileSync(file + '.tmp', JSON.stringify(result, null, 2) + '\n');
  renameSync(file + '.tmp', file);
}

async function deadline<T>(task: Promise<T>, label: string, ms = 5000) {
  const expiry = Promise.withResolvers<never>();
  const timer = setTimeout(() => expiry.reject(new Error(label + ' timed out')), ms);
  try {
    return await Promise.race([task, expiry.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function listen() {
  const reader = server.stdout.getReader();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error('Listener exited before startup');
    text += new TextDecoder().decode(value);
    const match = /^BENCH_READY (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(text);
    if (match) return match[1];
  }
}

let failure: string | undefined;
let current: { payload: string; seen: Set<WebSocket>; done: () => void } | undefined;
async function connect(origin: string, subscribe: boolean) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + wsPath);
  const ready = Promise.withResolvers<void>();
  ws.onopen = () => {
    if (subscribe) ws.send(JSON.stringify({ event: 'subscribe', data: null }));
    else ready.resolve();
  };
  ws.onclose = () => { failure ??= 'Unexpected WebSocket close'; };
  ws.onerror = () => { failure ??= 'WebSocket error'; };
  let joined = false;
  ws.onmessage = ({ data }) => {
    if (subscribe && !joined && data === '"subscribed"') {
      joined = true;
      return ready.resolve();
    }
    if (!joined || !current || data !== current.payload || current.seen.has(ws)) {
      failure ??= 'Unexpected or duplicate delivery';
      return;
    }
    current.seen.add(ws);
    result.deliveries++;
    if (current.seen.size === subscribers) current.done();
  };
  await deadline(ready.promise, 'WebSocket startup');
  return ws;
}

async function check(origin: string, route: typeof routes[number]) {
  const request = 'input' in route
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.input }
    : {};
  const response = await fetch(origin + route.path, { ...request, signal: AbortSignal.timeout(5000) });
  const body = await response.text();
  if (response.status !== route.status || response.headers.get('content-type')?.split(';')[0] !== route.type || body !== route.body) {
    throw new Error('Unexpected HTTP response on ' + route.path);
  }
  result.httpResponses++;
}

function disconnect(ws: WebSocket) {
  ws.onclose = null;
  ws.close();
}

process.once('SIGINT', () => { failure = 'Interrupted'; });
process.once('SIGTERM', () => { failure = 'Terminated'; });
try {
  const origin = await deadline(listen(), 'Listener', 12000);
  const publisher = await connect(origin, false);
  clients.push(publisher);
  for (let i = 0; i < subscribers; i++) clients.push(await connect(origin, true));
  const start = performance.now();
  result.start = new Date().toISOString();
  console.log({ file, pid: process.pid, serverPid: server.pid, origin, start: result.start,
    targetEnd: new Date(Date.parse(result.start) + durationMs).toISOString() });
  const sample = () => {
    const status = readFileSync('/proc/' + server.pid + '/status', 'utf8');
    const rssKiB = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
    const descriptors = readdirSync('/proc/' + server.pid + '/fd').length;
    if (!rssKiB) throw new Error('Missing listener RSS');
    samples.push({ elapsedMs: Math.round(performance.now() - start), rssKiB, descriptors, cycles: result.cycles });
    save();
    console.log(samples.at(-1));
  };
  sample();
  let nextSample = sampleMs;
  while (performance.now() - start < durationMs) {
    if (failure) throw new Error(failure);
    const tick = performance.now();
    const delivered = Promise.withResolvers<void>();
    const payload = String(result.cycles + 1).padStart(payloadBytes, '0');
    current = { payload, seen: new Set(), done: delivered.resolve };
    publisher.send(JSON.stringify({ event: 'publish', data: payload }));
    await Promise.all([deadline(delivered.promise, 'Fan-out'), ...routes.map(route => check(origin, route))]);
    current = undefined;
    result.cycles++;
    const elapsed = performance.now() - tick;
    result.slowestCycleMs = Math.max(result.slowestCycleMs, elapsed);
    if (tick - start >= nextSample) {
      sample();
      nextSample += sampleMs;
      disconnect(clients.pop()!);
      clients.push(await connect(origin, true));
      result.replacements++;
    }
    await Bun.sleep(Math.max(0, intervalMs - elapsed));
  }
  if (failure) throw new Error(failure);
  sample();
  if (result.cycles < 0.9 * durationMs / intervalMs) throw new Error('Less than 90% of planned traffic completed');
} catch (error) {
  result.errors.push(error instanceof Error ? error.message : String(error));
} finally {
  for (const ws of clients) disconnect(ws);
  server.kill('SIGTERM');
  try {
    if (await deadline(server.exited, 'Shutdown') !== 0) result.errors.push('Listener shutdown failed');
  } catch {
    server.kill('SIGKILL');
    result.errors.push('Listener shutdown timeout');
  }
  result.end = new Date().toISOString();
  result.complete = !result.errors.length;
  save();
  console.log(result.end, result.complete, result.errors);
  if (!result.complete) process.exitCode = 1;
}
