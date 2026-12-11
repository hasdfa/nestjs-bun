import { expect, spyOn, test } from 'bun:test';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunCronModule, Cron } from '../../src/cron/index.js';

test('a native cron job fires in its configured timezone and stops on shutdown', async () => {
  const tz = 'Asia/Kathmandu';
  const target = new Date(Math.ceil((Date.now() + 3000) / 60_000) * 60_000);
  const next = new Date(target.getTime() + 60_000);
  const minutes = new Intl.DateTimeFormat('en', { timeZone: tz, minute: 'numeric' });
  const expression = `${Number(minutes.format(target))},${Number(minutes.format(next))} * * * *`;
  const ran = Promise.withResolvers<number>();

  @Injectable()
  class Tasks {
    runs = 0;

    @Cron(expression, { tz })
    async task() {
      this.runs++;
      ran.resolve(Date.now());
    }
  }
  @Module({ imports: [BunCronModule], providers: [Tasks] })
  class AppModule {}

  const cron = spyOn(Bun, 'cron');
  try {
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
    const job = cron.mock.results[0].value as Bun.CronJob;
    const stop = spyOn(job, 'stop');
    try {
      expect(cron).toHaveBeenCalledWith(expression, expect.any(Function), { tz });
      expect(Math.abs(await ran.promise - target.getTime())).toBeLessThan(5000);
      expect(app.get(Tasks).runs).toBe(1);
    } finally {
      await app.close();
    }
    expect(stop).toHaveBeenCalledTimes(1);
    await Bun.sleep(Math.max(0, next.getTime() + 1500 - Date.now()));
    expect(app.get(Tasks).runs).toBe(1);
    stop.mockRestore();
  } finally {
    cron.mockRestore();
  }
}, 140000);
