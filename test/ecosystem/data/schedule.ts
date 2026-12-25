import { expect, test } from 'bun:test';
import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { Cron, Interval, ScheduleModule, SchedulerRegistry, Timeout } from '@nestjs/schedule';
import { httpApps, listen } from '../../helpers.js';
import { until } from './services.js';

const { create } = httpApps();
let ticks = { cron: 0, interval: 0, timeout: 0 };
let finished = 0;

@Injectable()
class Tasks {
  @Cron('* * * * * *', { name: 'every-second', waitForCompletion: true })
  async cron() { ticks.cron++; await Bun.sleep(200); finished++; }

  @Interval('fast', 20)
  interval() { ticks.interval++; }

  @Timeout('once', 30)
  timeout() { ticks.timeout++; }
}

@Controller()
class Status {
  constructor(private readonly registry: SchedulerRegistry) {}

  @Get()
  get() { return { cron: [...this.registry.getCronJobs().keys()], intervals: this.registry.getIntervals(), ticks }; }
}

@Module({ imports: [ScheduleModule.forRoot()], controllers: [Status], providers: [Tasks] })
class ScheduledModule {}

test('cron, interval and timeout jobs run beside HTTP and stop on close', async () => {
  ticks = { cron: 0, interval: 0, timeout: 0 };
  finished = 0;
  const app = await create(ScheduledModule);
  const call = await listen(app);
  // The first cron tick may come right after startup, before the other jobs.
  await until(() => ticks.cron === 1 && ticks.timeout === 1 && ticks.interval > 1);
  const status = await (await call('/')).json() as { ticks: typeof ticks };
  expect(status).toMatchObject({ cron: ['every-second'], intervals: ['fast'], ticks: { cron: 1, timeout: 1 } });
  expect(status.ticks.interval).toBeGreaterThan(1);
  // The cron job is still sleeping, and waitForCompletion makes close wait for it.
  expect(finished).toBe(0);
  await app.close();
  expect(finished).toBe(1);
  const stopped = { ...ticks };
  await Bun.sleep(1_100);
  expect(ticks).toEqual(stopped);
});
