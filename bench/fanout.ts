import { io } from 'socket.io-client';
import { payloadBytes, subscriberCount, wsPath } from './scenarios.js';

const [url, protocol, warmupArg, measureArg, countArg] = process.argv.slice(2);
const count = countArg ? Number(countArg) : subscriberCount;
const warmupMs = Number(warmupArg) * 1000;
const measureMs = Number(measureArg) * 1000;
let closing = false;
let problem: string | undefined;
let sequence = 0;
let current: { payload: string; seen: Uint8Array; received: number; done: () => void } | undefined;
const cleanup: Array<() => void> = [];

function receive(index: number, payload: unknown) {
  const expected = current;
  if (!expected || payload !== expected.payload || expected.seen[index]) {
    problem ??= `duplicate or unexpected frame at receiver ${index}, sequence ${sequence}`;
    expected?.done();
    return;
  }
  expected.seen[index] = 1;
  if (++expected.received === count) expected.done();
}

function deadline<T>(task: Promise<T>, ms: number, reason: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(reason)), ms);
    task.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function connect(index?: number) {
  const connected = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  if (protocol === 'Socket.IO') {
    const client = io(url, { path: wsPath, transports: ['websocket'], forceNew: true, reconnection: false });
    cleanup.push(() => client.disconnect());
    client.once('connect', connected.resolve);
    client.once('connect_error', connected.reject);
    client.on('disconnect', () => { if (!closing) problem ??= 'Socket.IO client disconnected'; });
    if (index !== undefined) client.on('delivery', payload => receive(index, payload));
    await deadline(connected.promise, 4000, 'Socket.IO connection did not open');
    if (index !== undefined) {
      client.emit('subscribe', null, (ack: unknown) => {
        if (ack === 'subscribed') joined.resolve();
        else joined.reject(new Error('Unexpected Socket.IO subscription acknowledgment'));
      });
      await deadline(joined.promise, 4000, 'Socket.IO subscription was not acknowledged');
    }
    return (payload: string) => client.emit('publish', payload);
  }
  const client = new WebSocket(url.replace(/^http/, 'ws') + wsPath);
  cleanup.push(() => client.close());
  client.addEventListener('open', () => connected.resolve(), { once: true });
  client.addEventListener('error', () => connected.reject(new Error('WebSocket handshake failed')), { once: true });
  client.addEventListener('close', () => { if (!closing) problem ??= 'WebSocket client disconnected'; });
  if (index !== undefined) client.addEventListener('message', event => {
    if (event.data === '"subscribed"') joined.resolve();
    else receive(index, event.data);
  });
  await deadline(connected.promise, 4000, 'WebSocket connection did not open');
  if (index !== undefined) {
    client.send(JSON.stringify({ event: 'subscribe', data: null }));
    await deadline(joined.promise, 4000, 'WebSocket subscription was not acknowledged');
  }
  return (payload: string) => client.send(JSON.stringify({ event: 'publish', data: payload }));
}

function percentile(samples: number[], fraction: number) {
  return samples[Math.max(0, Math.ceil(samples.length * fraction) - 1)];
}

async function load(publish: (payload: string) => unknown, duration: number) {
  const samples: number[] = [];
  const start = performance.now();
  do {
    if (problem) throw new Error(problem);
    const done = Promise.withResolvers<void>();
    const payload = String(++sequence).padStart(payloadBytes, '0');
    current = { payload, seen: new Uint8Array(count), received: 0, done: done.resolve };
    const published = performance.now();
    publish(payload);
    await deadline(done.promise, 2000, `sequence ${sequence}: ${current.received}/${count} receivers before deadline`);
    if (problem) throw new Error(problem);
    samples.push(performance.now() - published);
    current = undefined;
  } while (performance.now() - start < duration);
  const elapsed = (performance.now() - start) / 1000;
  const sorted = samples.sort((a, b) => a - b);
  return {
    receivers: count, publications: samples.length, deliveries: samples.length * count, elapsed,
    deliveriesPerSecond: samples.length * count / elapsed,
    p50: percentile(sorted, 0.5), p99: percentile(sorted, 0.99),
  };
}

try {
  const publish = await connect();
  for (let first = 0; first < count; first += 100) {
    await Promise.all(Array.from({ length: Math.min(count - first, 100) }, (_, index) => connect(first + index)));
  }
  const warmup = warmupMs ? await load(publish, warmupMs) : undefined;
  const measure = await load(publish, measureMs);
  console.log(JSON.stringify({ warmup, measure }));
} catch (error) {
  console.log(JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
    sequence, completedForSequence: current?.received ?? 0, expectedForSequence: count,
  }));
  process.exitCode = 1;
} finally {
  closing = true;
  for (const close of cleanup) close();
}
