import { expect, jest, test } from 'bun:test';
import { StreamableFile } from '@nestjs/common';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { BunResponseWrapper } from '../../src/http/response.js';

async function drain(response: Response) {
  return (await response.arrayBuffer()).byteLength;
}

const chunkSize = 96 * 1024;

function piped(count: number) {
  const res = new BunResponseWrapper('GET');
  const raw = res.raw;
  const source = new Readable({ read() {} });
  const writing = Promise.withResolvers<void>();
  if (count) source.once('data', () => writing.resolve());
  for (let i = 0; i < count; i++) source.push(Buffer.alloc(chunkSize, 1));
  source.pipe(raw);
  return { res, raw, source, writing: writing.promise };
}

test('end under backpressure, then source unpiped, paused and destroyed: reader reaches EOF', async () => {
  const { res, raw, source, writing } = piped(2);
  await writing;
  raw.end();
  source.unpipe(raw);
  source.pause();
  source.destroy();
  expect(await drain(await res.result())).toBe(chunkSize);
  expect(raw.writableEnded).toBe(true);
});

test('end under backpressure, then source errors: reader reaches EOF', async () => {
  const { res, raw, source, writing } = piped(2);
  await writing;
  raw.end();
  source.destroy(new Error('boom'));
  expect(await drain(await res.result())).toBe(chunkSize);
});

test('end under backpressure with a live source delivers everything', async () => {
  const { res, raw, writing } = piped(20);
  await writing;
  raw.end();
  expect(await drain(await res.result())).toBe(20 * chunkSize);
});

test('reader cancellation during a deferred end releases the source listeners', async () => {
  const { res, raw, source, writing } = piped(4);
  await writing;
  const before = source.listenerCount('data');
  raw.end();
  const closed = new Promise<void>(resolve => raw.once('close', resolve));
  await (await res.result()).body!.cancel();
  await closed;
  expect(raw.destroyed).toBe(true);
  expect(source.listenerCount('data')).toBeLessThanOrEqual(before);
  expect(source.listenerCount('close')).toBe(0);
});

test('end with an empty piped source is immediate', () => {
  const { raw } = piped(0);
  raw.write('x');
  raw.end();
  expect(raw.writableEnded).toBe(true);
});

test('source unpiped and paused before end(): end is immediate and the reader reaches EOF', async () => {
  const { res, raw, source, writing } = piped(4);
  await writing;
  source.unpipe(raw);
  source.pause();
  raw.end();
  expect(await drain(await res.result())).toBe(chunkSize);
  expect(raw.writableEnded).toBe(true);
});

test('end() called twice while the source is still piped delivers everything', async () => {
  const { res, raw, writing } = piped(4);
  await writing;
  raw.end();
  raw.end();
  expect(await drain(await res.result())).toBe(4 * chunkSize);
});

test('every end(callback) under backpressure is called once after finish', async () => {
  const { res, raw, writing } = piped(4);
  await writing;
  const calls: unknown[] = [];
  raw.end((error?: Error | null) => calls.push(error ?? 'ok'));
  raw.end((error?: Error | null) => calls.push(error ?? 'ok'));
  expect(await drain(await res.result())).toBe(4 * chunkSize);
  await Bun.sleep(10);
  expect(calls).toEqual(['ok', 'ok']);
});

test('reader cancel before the drain settles every end(callback) with an error', async () => {
  const { res, raw, writing } = piped(4);
  await writing;
  const calls: unknown[] = [];
  raw.end((error?: Error | null) => calls.push(error instanceof Error ? 'error' : 'ok'));
  raw.end((error?: Error | null) => calls.push(error instanceof Error ? 'error' : 'ok'));
  await (await res.result()).body!.cancel();
  await Bun.sleep(20);
  expect(calls).toEqual(['error', 'error']);
});

test('an early pipeline error settles the pending response without stale entity headers', async () => {
  const res = new BunResponseWrapper('GET');
  res.setHeader('content-length', 100).setHeader('content-type', 'text/plain').setHeader('content-disposition', 'attachment');
  res.setHeader('cache-control', 'public,max-age=3600').setHeader('etag', '"old"');
  res.setHeader('content-encoding', 'gzip').setHeader('content-range', 'bytes 0-99/100');
  const pending = res.result();
  const source = new Readable({ read() { this.destroy(new Error('read failed')); } });
  await expect(pipeline(source, res.raw)).rejects.toThrow('read failed');
  const response = await pending;
  expect(response.status).toBe(500);
  expect(response.headers.has('content-length')).toBe(false);
  expect(response.headers.has('content-type')).toBe(false);
  expect(response.headers.has('content-disposition')).toBe(false);
  expect(response.headers.has('content-encoding')).toBe(false);
  expect(response.headers.has('content-range')).toBe(false);
  expect(response.headers.has('etag')).toBe(false);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('');
});

for (const started of [false, true]) {
  test(`aborting a request tears down its pipeline ${started ? 'after' : 'before'} headers`, async () => {
    const controller = new AbortController();
    const res = new BunResponseWrapper('GET', controller.signal);
    const source = new Readable({ read() {} });
    const writing = pipeline(source, res.raw);
    if (started) {
      source.push('started');
      await res.result();
    }
    controller.abort();
    await expect(writing).rejects.toThrow();
    expect(source.destroyed).toBe(true);
    expect(res.raw.destroyed).toBe(true);
    expect((await res.result()).status).toBe(started ? 200 : 500);
  });
}

const unread = () => {
  const source = new Readable({ read() { this.push(Buffer.alloc(16)); } });
  return { source, web: Readable.toWeb(source) as unknown as ReadableStream };
};
const replied = () => new BunResponseWrapper('GET').status(503).end('timeout');

test('a body stream that cannot be sent is closed', async () => {
  const cases: [string, (body: ReturnType<typeof unread>) => unknown][] = [
    ['commit on HEAD', ({ web }) => new BunResponseWrapper('HEAD').commit(web)],
    ['commit with 204', ({ web }) => new BunResponseWrapper('GET').status(204).commit(web)],
    ['commit after a reply', ({ web }) => replied().commit(web)],
    ['web Response after a reply', ({ web }) => replied().webResponse(new Response(web))],
    ['file after a reply', ({ source }) => replied().file(new StreamableFile(source))],
    ['silent file after a reply', body => {
      body.source = new Readable({ read() {} });
      void replied().file(new StreamableFile(body.source));
    }],
  ];
  for (const [name, send] of cases) {
    const body = unread();
    await send(body);
    await Bun.sleep(5);
    expect([name, body.source.destroyed]).toEqual([name, true]);
  }
});

test('a file is closed when another reply is sent while its first chunk is read', async () => {
  const res = new BunResponseWrapper('GET');
  const source = new Readable({ read() {} });
  const sending = res.file(new StreamableFile(source));
  res.status(503).end('timeout');
  source.push('late');
  await sending;
  await Bun.sleep(5);
  expect(source.destroyed).toBe(true);
  expect(await (await res.result()).text()).toBe('timeout');
});

for (const [name, response] of [['a HEAD reply', () => new BunResponseWrapper('HEAD')], ['an earlier reply', replied]] as const) {
  test(`an endless source piped to raw stops after ${name}`, async () => {
    jest.useFakeTimers();
    try {
      const source = new Readable({ read() {} });
      const writing = pipeline(source, response().raw).then(() => 'finished', () => 'stopped');
      source.push('chunk');
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise<void>(resolve => process.nextTick(resolve));
      expect(source.destroyed).toBe(false);
      jest.advanceTimersByTime(10_000);
      expect(await writing).toBe('stopped');
      expect(source.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
}

test('a finite source piped to raw on HEAD still finishes', async () => {
  const res = new BunResponseWrapper('HEAD');
  await pipeline(Readable.from([Buffer.alloc(chunkSize), Buffer.alloc(chunkSize)]), res.raw);
  expect((await res.result()).status).toBe(200);
});

test('a live stream behind middleware that replaces write() is not cut off', async () => {
  jest.useFakeTimers();
  try {
    const res = new BunResponseWrapper('GET');
    const write = res.write;
    res.write = function (...args) { return write.apply(this, args); };
    res.raw.flushHeaders();
    const source = new Readable({ read() {} });
    source.pipe(res.raw);
    jest.advanceTimersByTime(60_000);
    expect(res.raw.destroyed).toBe(false);
    source.destroy();
  } finally {
    jest.useRealTimers();
  }
});

test('a source piped after a closed reply stops behind middleware that replaces write()', async () => {
  const res = new BunResponseWrapper('GET');
  const write = res.write;
  res.write = function (...args) { return write.apply(this, args); };
  const closed = new Promise<void>(resolve => res.on('close', resolve));
  res.status(503).end('timeout');
  await closed;
  const source = new Readable({ read() {} });
  const writing = pipeline(source, res.raw).then(() => 'finished', () => 'stopped');
  expect(await Promise.race([writing, Bun.sleep(200).then(() => 'running')])).toBe('stopped');
  expect(source.destroyed).toBe(true);
});
