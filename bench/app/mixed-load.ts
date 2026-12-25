// Closed-loop HTTP/1.1 generator for the mixed workload, because oha sends one method per run.
// Usage: bun mixed-load.ts <origin> <connections> <seconds>, with the token in TOKEN.
import type { Socket } from 'bun';
import { commentBody, hotNotes, kinds, mix } from './requests.js';
import type { Kind } from './requests.js';

const [origin, connections, seconds] = process.argv.slice(2);
const { hostname, port, host } = new URL(origin!);
const timeoutMs = 5_000;
const names = Object.keys(kinds) as Kind[];

const encoded = Object.fromEntries(names.map(kind => [kind, Array.from({ length: hotNotes }, (_, n) => {
  const { method, path } = kinds[kind];
  const body = method === 'POST' ? commentBody : '';
  return Buffer.from(`${method} ${path(n)} HTTP/1.1\r\nhost: ${host}\r\nauthorization: Bearer ${process.env.TOKEN}\r\n`
    + (body && `content-type: application/json\r\ncontent-length: ${body.length}\r\n`) + `\r\n${body}`);
})])) as Record<Kind, Buffer[]>;

// A fixed seed gives every variant the same request sequence.
let state = 42;
const random = (limit: number) => {
  state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
  return Math.floor(state / 2 ** 32 * limit);
};
// Every block of 100 requests holds the exact ratio in shuffled order.
const block = names.flatMap(kind => Array<Kind>(mix[kind]).fill(kind));
let position = block.length;
function nextKind() {
  if (position === block.length) {
    for (let i = block.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [block[i], block[j]] = [block[j]!, block[i]!];
    }
    position = 0;
  }
  return block[position++]!;
}

const latencies: Record<Kind, number[]> = { cached: [], list: [], create: [] };
const statuses: Record<string, number> = {};
const errors: Record<string, number> = {};
let unexpected = 0;
const fail = (reason: string) => { errors[reason] = (errors[reason] ?? 0) + 1; };

type Connection = { kind: Kind; sentAt: number; received: Buffer; done: boolean; finish: () => void };
type Client = Socket<Connection>;

const start = performance.now();
const cpuStart = process.cpuUsage();
const deadline = start + Number(seconds) * 1_000;

function end(socket: Client, reason?: string) {
  if (socket.data.done) return;
  socket.data.done = true;
  if (reason) fail(reason);
  socket.data.finish();
  socket.end();
}

function send(socket: Client) {
  const now = performance.now();
  if (now >= deadline) return end(socket);
  const kind = nextKind();
  const request = encoded[kind][random(hotNotes)]!;
  socket.data.kind = kind;
  socket.data.sentAt = now;
  if (socket.write(request) !== request.length) end(socket, 'partial write');
}

function receive(socket: Client, chunk: Buffer) {
  const { data } = socket;
  // Bun can reuse the chunk's memory after this callback, and concat copies it.
  data.received = Buffer.concat([data.received, chunk]);
  const headerEnd = data.received.indexOf('\r\n\r\n');
  if (headerEnd < 0) return;
  const header = data.received.toString('latin1', 0, headerEnd);
  const length = /\r\ncontent-length: *(\d+)/i.exec(header)?.[1];
  if (!length) return end(socket, 'no content-length');
  const size = headerEnd + 4 + Number(length);
  if (data.received.length < size) return;
  if (data.received.length > size) return end(socket, 'unexpected data');
  latencies[data.kind].push(performance.now() - data.sentAt);
  const status = header.slice(9, 12);
  const key = `${data.kind} ${status}`;
  statuses[key] = (statuses[key] ?? 0) + 1;
  if (Number(status) !== kinds[data.kind].status) unexpected++;
  data.received = Buffer.alloc(0);
  send(socket);
}

const clients: Client[] = [];
setInterval(() => {
  for (const client of clients) if (performance.now() - client.data.sentAt > timeoutMs) end(client, 'timeout');
}, 1_000);
await Promise.all(Array.from({ length: Number(connections) }, () => new Promise<void>((resolve, reject) => {
  Bun.connect<Connection>({
    hostname, port: Number(port),
    data: { kind: 'cached', sentAt: performance.now(), received: Buffer.alloc(0), done: false, finish: resolve },
    socket: {
      open(socket) { clients.push(socket); send(socket); },
      data: receive,
      close(socket) { end(socket, 'connection closed'); },
      error(socket, error) { end(socket, error.message); },
    },
  }).catch(reject);
})));
const elapsed = (performance.now() - start) / 1_000;
// Leaves out process startup, which is not part of sending requests.
const cpu = process.cpuUsage(cpuStart);

function percentiles(values: number[]) {
  const sorted = Float64Array.from(values).sort();
  const at = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
  return { requests: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

console.log(JSON.stringify({
  seconds: elapsed, cpuSeconds: (cpu.user + cpu.system) / 1e6, ...percentiles(names.flatMap(kind => latencies[kind])), unexpected, statuses, errors,
  kinds: Object.fromEntries(names.map(kind => [kind, percentiles(latencies[kind])])),
}));
process.exit(0);
