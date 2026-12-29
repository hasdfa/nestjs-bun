import { expect, spyOn, test } from 'bun:test';
import { PatternSubscriber } from '../../src/redis/pattern-subscriber.js';
import { RespParser } from '../../src/redis/resp.js';
import type { RespFrame } from '../../src/redis/resp.js';

const push = Buffer.from('>4\r\n$8\r\npmessage\r\n$3\r\na.*\r\n$3\r\na.x\r\n$4\r\nhé!\r\n');
const ack = (kind: string, pattern: string) => Buffer.from(
  '>3\r\n+' + kind + '\r\n$' + Buffer.byteLength(pattern) + '\r\n' + pattern + '\r\n:1\r\n',
);

test('the pattern subscriber parser handles all split points and coalesced frames', () => {
  const expected: RespFrame[] = [
    { type: '>', value: [
      { type: '$', value: 'pmessage' }, { type: '$', value: 'a.*' },
      { type: '$', value: 'a.x' }, { type: '$', value: 'hé!' },
    ] },
    { type: '+', value: 'next' },
  ];
  const payload = Buffer.concat([push, Buffer.from('+next\r\n')]);
  for (let split = 0; split <= payload.length; split++) {
    const parser = new RespParser();
    const frames: RespFrame[] = [];
    parser.push(payload.subarray(0, split), frame => frames.push(frame));
    parser.push(payload.subarray(split), frame => frames.push(frame));
    expect(frames).toEqual(expected);
  }
  const parser = new RespParser();
  const frames: RespFrame[] = [];
  for (const byte of payload) parser.push(Buffer.from([byte]), frame => frames.push(frame));
  expect(frames).toEqual(expected);
  expect(() => parser.push(Buffer.from('#t\r\n'), () => {})).toThrow('Invalid RESP frame');
});

function fakeSocket() {
  let handlers: Bun.SocketHandler<undefined>;
  let capacity = 3;
  const accepted: Buffer[] = [];
  const socket = {
    write(data: Uint8Array) {
      if (capacity < 0) return -1;
      const length = Math.min(capacity, data.length);
      capacity -= length;
      accepted.push(Buffer.from(data.subarray(0, length)));
      return length;
    },
    end() {},
  } as unknown as Bun.Socket;
  const dial = spyOn(Bun, 'connect').mockImplementation(async options => {
    handlers = options.socket as Bun.SocketHandler<undefined>;
    handlers.open?.(socket);
    return socket;
  });
  return {
    drain(bytes = 3) { capacity = bytes; handlers.drain?.(socket); },
    receive(frame: Buffer) { handlers.data?.(socket, frame); },
    sent: () => Buffer.concat(accepted).toString(),
    [Symbol.dispose]: () => dial.mockRestore(),
  };
}

const hello = '*2\r\n$5\r\nHELLO\r\n$1\r\n3\r\n';
const subscription = (command: string, pattern: string) =>
  '*2\r\n$' + command.length + '\r\n' + command + '\r\n$' + pattern.length + '\r\n' + pattern + '\r\n';

test('partial writes retain their unwritten suffix and commands settle on their own acks', async () => {
  using socket = fakeSocket();
  const subscriber = new PatternSubscriber('redis://test', { maxRetries: 0 });
  const a = () => {};
  const b = () => {};
  const aExtra = () => {};
  const completed: string[] = [];
  try {
    const first = subscriber.subscribe('a.*', a).then(() => completed.push('a'));
    const second = subscriber.subscribe('b.*', b).then(() => completed.push('b'));
    const extra = subscriber.subscribe('a.*', aExtra);
    socket.drain(0);
    expect(socket.sent()).toBe(hello.slice(0, 3));
    for (let i = 0; i < hello.length; i += 3) socket.drain();
    expect(socket.sent()).toBe(hello);
    socket.receive(Buffer.from('%0\r\n'));
    await Bun.sleep(0);
    const expected = hello + subscription('PSUBSCRIBE', 'a.*') + subscription('PSUBSCRIBE', 'b.*');
    for (let i = hello.length; i < expected.length; i += 3) socket.drain();
    expect(socket.sent()).toBe(expected);
    expect(completed).toEqual([]);

    socket.receive(ack('psubscribe', 'a.*'));
    await Promise.all([first, extra]);
    expect(completed).toEqual(['a']);
    socket.receive(ack('psubscribe', 'b.*'));
    await second;
    expect(completed).toEqual(['a', 'b']);

    await subscriber.unsubscribe('a.*', a);
    expect(socket.sent()).toBe(expected);
    const unsubscribed = subscriber.unsubscribe('a.*', aExtra);
    await Bun.sleep(0);
    const full = expected + subscription('PUNSUBSCRIBE', 'a.*');
    for (let i = expected.length; i < full.length; i += 3) socket.drain();
    expect(socket.sent()).toBe(full);
    socket.receive(ack('punsubscribe', 'a.*'));
    await unsubscribed;
  } finally {
    subscriber.close();
  }
});

test('a failed write rejects every pending pattern acknowledgment', async () => {
  using socket = fakeSocket();
  const subscriber = new PatternSubscriber('redis://test', { maxRetries: 0 });
  try {
    const ready = subscriber.connect();
    for (let i = 0; i < hello.length; i += 3) socket.drain();
    socket.receive(Buffer.from('%0\r\n'));
    await ready;
    const pending = Promise.allSettled([subscriber.subscribe('a.*', () => {}), subscriber.subscribe('b.*', () => {})]);
    await Bun.sleep(0);
    socket.drain(-1);
    expect(await pending).toEqual([
      { status: 'rejected', reason: new Error('Redis pattern subscriber disconnected') },
      { status: 'rejected', reason: new Error('Redis pattern subscriber disconnected') },
    ]);
  } finally {
    subscriber.close();
  }
});

function fakeRedis(respond: (request: string, connection: number) => string) {
  const sockets = new Set<Bun.Socket<undefined>>();
  let connections = 0;
  const server = Bun.listen<undefined>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) { sockets.add(socket); connections++; },
      data(socket, chunk) { socket.write(respond(chunk.toString(), connections)); },
      close(socket) { sockets.delete(socket); },
      error() {},
    },
  });
  return {
    url: 'redis://:topsecret@127.0.0.1:' + server.port,
    drop() { for (const socket of sockets) socket.end(); },
    connections: () => connections,
    [Symbol.dispose]: () => { server.stop(true); },
  };
}

for (const [reply, recovers] of [
  ['-ERR max number of clients reached\r\n', true],
  ['-WRONGPASS invalid username-password pair\r\n', false],
] as const) {
  test((recovers ? 'retries a temporary' : 'stops after a permanent') + ' refusal while reconnecting', async () => {
    using redis = fakeRedis((request, connection) => {
      if (request.includes('PSUBSCRIBE')) return ack('psubscribe', 'a.*').toString();
      return connection === 2 ? reply : '%0\r\n';
    });
    const subscriber = new PatternSubscriber(redis.url);
    try {
      await subscriber.subscribe('a.*', () => {});
      const lost = Promise.withResolvers<void>();
      subscriber.onclose = () => lost.resolve();
      redis.drop();
      await lost.promise;
      const outcome = await subscriber.connect().then(() => 'restored', (error: Error) => error.message);
      expect(outcome).toBe(recovers ? 'restored' : 'WRONGPASS invalid username-password pair');
      expect(redis.connections()).toBe(recovers ? 3 : 2);
    } finally {
      subscriber.close();
    }
  });
}

test('connection errors never carry the password', async () => {
  // Redis before 6 repeats the arguments of an unknown command.
  using redis = fakeRedis(() =>
    '-ERR unknown command `HELLO`, with args beginning with: `3`, `AUTH`, `default`, `topsecret`, \r\n');
  const subscriber = new PatternSubscriber(redis.url, { maxRetries: 0 });
  const rejected: unknown = await subscriber.connect().catch((error: unknown) => error);
  subscriber.close();
  expect((rejected as Error).message).toBe('ERR unknown command `HELLO`');

  // The native client accepts this URL without a scheme.
  let thrown: unknown;
  try { new PatternSubscriber(':topsecret@localhost:6379'); } catch (error) { thrown = error; }
  expect((thrown as Error).message).toBe('Invalid Redis pattern subscriber URL');
  expect(thrown).not.toHaveProperty('input');
});
