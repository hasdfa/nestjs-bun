import { expect, spyOn, test } from 'bun:test';
import { Injectable, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunCronModule, Cron, Interval } from '../../src/cron/index.js';

const options = { logger: false, abortOnError: false } as const;

test('intervals reject delays that timers would silently coerce', () => {
  for (const delay of [0, -1, 0.1, NaN, Infinity, 2_147_483_648]) {
    expect(() => Interval(delay)).toThrow(RangeError);
  }
});

test('intervals skip busy ticks, recover after a rejection and drain the last tick', async () => {
  const started = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  let completed = false;

  @Injectable()
  class Tasks {
    @Interval(10)
    async tick() {
      if (++runs === 1) {
        started.resolve();
        await first.promise;
        throw new Error('one failed tick');
      }
      second.resolve();
      await finish.promise;
      completed = true;
    }
  }
  @Module({ imports: [BunCronModule], providers: [Tasks] })
  class App {}

  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const clear = spyOn(globalThis, 'clearInterval');
  const app = await NestFactory.createApplicationContext(App, options);
  let closing: Promise<void> | undefined;
  try {
    await started.promise;
    await Bun.sleep(50);
    expect(runs).toBe(1);
    first.resolve();
    await second.promise;
    expect(errors).toHaveBeenCalledWith('Cron handler tick failed', expect.any(Error));
    closing = app.close();
    expect(await Promise.race([closing.then(() => 'closed'), Bun.sleep(40).then(() => 'pending')])).toBe('pending');
    expect(clear).toHaveBeenCalledTimes(1);
    finish.resolve();
    await closing;
    expect(completed).toBe(true);
    await Bun.sleep(30);
    expect(runs).toBe(2);
  } finally {
    first.resolve();
    finish.resolve();
    await (closing ?? app.close());
    clear.mockRestore();
    errors.mockRestore();
  }
});

test('one and ten second timers are cancelled if a later cron registration fails', async () => {
  @Injectable()
  class Tasks {
    @Interval(1000) fast() {}
    @Interval(10000) slow() {}
    @Cron('invalid') invalid() {}
  }
  @Module({ imports: [BunCronModule], providers: [Tasks] })
  class App {}
  const set = spyOn(globalThis, 'setInterval');
  const clear = spyOn(globalThis, 'clearInterval');
  try {
    await expect(NestFactory.createApplicationContext(App, options)).rejects.toThrow();
    expect(set.mock.calls.map(call => call[1])).toEqual([1000, 10000]);
    for (const timer of set.mock.results) expect(clear).toHaveBeenCalledWith(timer.value);
  } finally {
    set.mockRestore();
    clear.mockRestore();
  }
});
