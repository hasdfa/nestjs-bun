import { expect, test } from 'bun:test';
import * as common from '@nestjs/common';
import { Controller, Get, Module, Req, Sse, UseGuards } from '@nestjs/common';
import type { MessageEvent, Type } from '@nestjs/common';
import { Observable, of, timer, map } from 'rxjs';
import { BunAdapter, BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';

import { httpApps, listen } from '../helpers.js';
import { features, nestAtLeast } from '../nest.js';

const checksDisconnectBeforeSubscription = nestAtLeast('11.1.25');

const { create } = httpApps();

async function listener(controller: Type, idleTimeout = 5) {
  @Module({ controllers: [controller] })
  class SseModule {}
  const adapter = new BunAdapter({ serve: { idleTimeout } });
  const app = await create(SseModule, adapter);
  const call = await listen(app);
  const port = adapter.getHttpServer().bun!.port!;
  return { port, call };
}

async function open(port: number, path: string) {
  let received = '';
  const socket = await Bun.connect({
    hostname: '127.0.0.1', port,
    socket: { data(_socket, bytes) { received += bytes.toString(); } },
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  return { socket, received: () => received };
}

test.if(features.sseSignal)('disconnect during async SSE setup before headers reaches SseSignal', async () => {
  const { SseSignal } = common;
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let subscriptions = 0;
  @Controller()
  class BeforeHeaders {
    @Sse('events')
    async events(@SseSignal() signal: AbortSignal) {
      started.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => {
        aborted.resolve();
        resolve();
      }, { once: true }));
      return new Observable<MessageEvent>(() => { subscriptions++; });
    }
  }
  const { port } = await listener(BeforeHeaders);
  const { socket, received } = await open(port, '/events');
  try {
    await started.promise;
    expect(received()).toBe('');
    socket.end();
    await aborted.promise;
    await Bun.sleep(20);
    expect(subscriptions).toBe(0);
  } finally {
    socket.terminate();
  }
});

async function disconnectDuringGuard() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handled = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let subscriptions = 0;
  let teardowns = 0;
  @Controller()
  class Guarded {
    @Sse('events')
    @UseGuards({
      async canActivate(context) {
        const request = context.switchToHttp().getRequest<BunRequestWrapper>();
        request.native.signal.addEventListener('abort', () => disconnected.resolve(), { once: true });
        entered.resolve();
        await release.promise;
        return true;
      },
    })
    events() {
      handled.resolve();
      return new Observable<MessageEvent>(() => {
        subscriptions++;
        return () => { teardowns++; };
      });
    }
  }
  const { port } = await listener(Guarded);
  const { socket, received } = await open(port, '/events');
  try {
    await entered.promise;
    expect(received()).toBe('');
    socket.end();
    await disconnected.promise;
    release.resolve();
    await handled.promise;
    await Bun.sleep(20);
    return { subscriptions, teardowns };
  } finally {
    release.resolve();
    socket.terminate();
  }
}

test('disconnect during a delayed guard tears down any SSE subscription', async () => {
  const { subscriptions, teardowns } = await disconnectDuringGuard();
  expect(subscriptions).toBeLessThanOrEqual(1);
  expect(teardowns).toBe(subscriptions);
});

test.if(checksDisconnectBeforeSubscription)('disconnect during a delayed guard never subscribes the cold SSE producer', async () => {
  expect(await disconnectDuringGuard()).toEqual({ subscriptions: 0, teardowns: 0 });
});

test('finite SSE sends both events and closes the response', async () => {
  @Controller()
  class Finite {
    @Sse('events')
    events() { return of({ data: 'first' }, { data: 'second' }); }
  }
  const { call } = await listener(Finite);
  const response = await call('/events');
  expect(response.status).toBe(200);
  expect((await response.text()).split('\n').filter(line => line.startsWith('data: ')))
    .toEqual(['data: first', 'data: second']);
});

test('disconnect after subscription tears the producer down once', async () => {
  const tornDown = Promise.withResolvers<void>();
  let subscriptions = 0;
  let teardowns = 0;
  @Controller()
  class Live {
    @Sse('events')
    events() {
      return new Observable<MessageEvent>(subscriber => {
        subscriptions++;
        subscriber.next({ data: 'first' });
        return () => { teardowns++; tornDown.resolve(); };
      });
    }
  }
  const { call } = await listener(Live);
  const abort = new AbortController();
  try {
    const response = await call('/events', { signal: abort.signal });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('data: first')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE ended before the first event');
      text += decoder.decode(value);
    }
    abort.abort();
    await tornDown.promise;
    await Bun.sleep(20);
    expect(subscriptions).toBe(1);
    expect(teardowns).toBe(1);
  } finally {
    abort.abort();
  }
});

test('a slow SSE reader receives all ordered events', async () => {
  const payload = 'x'.repeat(96 * 1024);
  const count = 20;
  @Controller()
  class Finite {
    @Sse('events', { maxPendingDataLength: 0 })
    events() {
      return of(...Array.from({ length: count }, (_value, index) => ({ data: `${index}:${payload}` })));
    }
  }
  const { call } = await listener(Finite);
  const response = await call('/events');
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (true) {
    await Bun.sleep(3);
    const { value, done } = await reader.read();
    if (done) break;
    received += decoder.decode(value);
  }
  expect(received.split('\n').filter(line => line.startsWith('data: ')))
    .toEqual(Array.from({ length: count }, (_value, index) => `data: ${index}:${payload}`));
});

test('cancelling a slow SSE reader stops the producer', async () => {
  const tornDown = Promise.withResolvers<void>();
  let teardowns = 0;
  @Controller()
  class Infinite {
    @Sse('events', { maxPendingDataLength: 0 })
    events() {
      return new Observable<MessageEvent>(subscriber => {
        const payload = 'x'.repeat(128 * 1024);
        const timer = setInterval(() => subscriber.next({ data: payload }), 5);
        return () => { clearInterval(timer); teardowns++; tornDown.resolve(); };
      });
    }
  }
  const { call } = await listener(Infinite);
  const abort = new AbortController();
  try {
    const response = await call('/events', { signal: abort.signal });
    const reader = response.body!.getReader();
    await reader.read();
    await Bun.sleep(120);
    await reader.cancel();
    await tornDown.promise;
    expect(teardowns).toBe(1);
  } finally {
    abort.abort();
  }
});

test('Web stream cancellation settles a raw Writable blocked on backpressure', async () => {
  const res = new BunResponseWrapper('GET');
  const raw = res.raw;
  const writeCompleted = Promise.withResolvers<Error | null | undefined>();
  const closed = Promise.withResolvers<void>();
  let completed = false;
  raw.once('close', closed.resolve);
  expect(raw.write(Buffer.alloc(128 * 1024), error => {
    completed = true;
    writeCompleted.resolve(error);
  })).toBe(false);
  await Bun.sleep(5);
  expect(completed).toBe(false);
  await (await res.result()).body!.cancel();
  expect(await writeCompleted.promise).toBeInstanceOf(Error);
  await closed.promise;
});

test.if(checksDisconnectBeforeSubscription)('long SSE setup disables the per-request idle timeout, while an ordinary Observable times out', async () => {
  // Bun rounds a one-second HTTP idle timeout up to its four-second tick.
  const setupTime = 5200;
  @Controller()
  class Timeouts {
    @Sse('events')
    async events() {
      await Bun.sleep(setupTime);
      return of({ data: 'after setup' });
    }

    @Get('ordinary')
    ordinary(@Req() _request: BunRequestWrapper) {
      return timer(setupTime).pipe(map(() => 'too late'));
    }
  }
  const { call } = await listener(Timeouts, 1);
  const [sse, ordinary] = await Promise.allSettled([call('/events'), call('/ordinary')]);
  expect(sse.status).toBe('fulfilled');
  expect(ordinary.status).toBe('rejected');
  if (sse.status === 'fulfilled') expect(await sse.value.text()).toContain('data: after setup');
}, 10000);
