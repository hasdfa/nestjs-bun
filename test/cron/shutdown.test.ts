import { expect, spyOn, test } from 'bun:test';
import { Injectable, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunCronModule, Cron } from '../../src/cron/index.js';
import { HandlerDrain } from '../../src/internal/handler-drain.js';

test('shutdown stops scheduling before waiting for a running cron job', async () => {
  const release = Promise.withResolvers<void>();
  let runs = 0;
  @Injectable()
  class Tasks {
    @Cron('0 0 1 1 *')
    async task() {
      runs++;
      await release.promise;
    }
  }
  @Module({ imports: [BunCronModule], providers: [Tasks] })
  class App {}

  const cron = spyOn(Bun, 'cron');
  try {
    const app = await NestFactory.createApplicationContext(App, { logger: false, abortOnError: false });
    const job = cron.mock.results[0].value as Bun.CronJob;
    const stopped = Promise.withResolvers<void>();
    const stop = job.stop.bind(job);
    spyOn(job, 'stop').mockImplementation(() => { stopped.resolve(); return stop(); });
    const fire: unknown = cron.mock.calls[0][1];
    if (typeof fire !== 'function') throw new Error('Expected cron callback');
    const active = fire();
    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await stopped.promise;
    await fire();
    await Bun.sleep(10);
    expect(closed).toBe(false);
    expect(runs).toBe(1);
    release.resolve();
    await Promise.all([active, closing]);
  } finally {
    release.resolve();
    cron.mockRestore();
  }
});

test('a stuck handler cannot delay shutdown past the grace period', async () => {
  const handlers = new HandlerDrain();
  const logger = new Logger();
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  const release = Promise.withResolvers<void>();
  const work = handlers.run(() => release.promise, () => {});
  try {
    await handlers.drain(logger, 10);
    await handlers.drain(logger, 10);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await work;
    warn.mockRestore();
  }
});
