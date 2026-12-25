import { expect, test } from 'bun:test';
import { BullModule, InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Body, Controller, Get, Module, Param, Post } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import type { ConnectionOptions, IRedisClient, Job } from 'bullmq';
import { Queue, createBunRedisClient, isRedisInstance } from 'bullmq';
import { httpApps, listen } from '../../helpers.js';
import { redis, until } from './services.js';

const { create } = httpApps();

type Work = { value: number; failures?: number; wait?: number };
let started: string[] = [];
let completed: string[] = [];

function jobsModule(connection: () => ConnectionOptions, prefix: string): Type {
  @Processor('work')
  class Worker extends WorkerHost {
    async process(job: Job<Work>) {
      started.push(job.id!);
      if (job.data.wait) await Bun.sleep(job.data.wait);
      if (job.attemptsMade < (job.data.failures ?? 0)) throw new Error(`attempt ${job.attemptsMade + 1}`);
      return job.data.value * 2;
    }

    @OnWorkerEvent('completed')
    onCompleted(job: Job<Work>) { completed.push(job.id!); }
  }

  @Controller('jobs')
  class Jobs {
    constructor(@InjectQueue('work') private readonly queue: Queue<Work>) {}

    @Post()
    async add(@Body() work: Work) {
      return { id: (await this.queue.add('double', work, { attempts: 3, backoff: { type: 'fixed', delay: 20 } })).id };
    }

    @Get(':id')
    async get(@Param('id') id: string) {
      const job = (await this.queue.getJob(id))!;
      return { state: await job.getState(), result: job.returnvalue, attempts: job.attemptsMade, reason: job.failedReason };
    }
  }

  @Module({
    imports: [
      BullModule.forRootAsync({ useFactory: () => ({ connection: connection(), prefix }) }),
      BullModule.registerQueue({ name: 'work' }),
    ],
    controllers: [Jobs],
    providers: [Worker],
  })
  class JobsModule {}
  return JobsModule;
}

const ioredis = redis(3);
const native = redis(4);
const clients: IRedisClient[] = [];
// BullMQ closes the connections it opened, but not a client passed to it.
const quitClients = () => Promise.all(clients.splice(0).map(client => client.quit()));

for (const [name, server, connection] of [
  ['ioredis', ioredis, () => ioredis.options],
  ['Bun.RedisClient', native, () => {
    const client = createBunRedisClient(new Bun.RedisClient(native.url));
    clients.push(client);
    return client;
  }],
] as const) {
  const start = async () => {
    await quitClients();
    started = [];
    completed = [];
    const app = await create(jobsModule(connection, crypto.randomUUID()), undefined, { forceCloseConnections: false });
    const call = await listen(app);
    return {
      app,
      async add(work: Work) {
        const body = JSON.stringify(work);
        const response = await call('/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        expect(response.status).toBe(201);
        return (await response.json() as { id: string }).id;
      },
      async settled(id: string) {
        const get = async () => await (await call(`/jobs/${id}`)).json() as { state: string };
        await until(async () => ['completed', 'failed'].includes((await get()).state));
        return get();
      },
    };
  };

  test(`${name}: a job enqueued over HTTP is processed and its result stored`, async () => {
    const { add, settled } = await start();
    expect(await settled(await add({ value: 21 }))).toMatchObject({ state: 'completed', result: 42, attempts: 1 });
    const ids = await Promise.all(Array.from({ length: 20 }, (_, value) => add({ value })));
    await Promise.all(ids.map(settled));
    expect(completed.slice(1).sort()).toEqual(ids.sort());
  });

  test(`${name}: a failing job is retried until it succeeds or runs out of attempts`, async () => {
    const { add, settled } = await start();
    const recovered = await add({ value: 1, failures: 2 });
    expect(await settled(recovered)).toMatchObject({ state: 'completed', result: 2, attempts: 3 });
    expect(started).toEqual([recovered, recovered, recovered]);
    expect(await settled(await add({ value: 1, failures: 9 }))).toMatchObject({ state: 'failed', attempts: 3, reason: 'attempt 3' });
  });

  test(`${name}: close waits for the active job and then releases every connection`, async () => {
    const { app, add } = await start();
    const id = await add({ value: 1, wait: 300 });
    await until(() => started.length);
    expect(completed).toEqual([]);
    expect(await server.connections()).toBeGreaterThan(0);
    await app.close();
    expect(completed).toEqual([id]);
    await until(async () => await server.connections() === clients.length);
    await quitClients();
    await until(async () => await server.connections() === 0);
  });
}

test('BullMQ takes an unwrapped Bun.RedisClient for options, which would connect to 127.0.0.1:6379', () => {
  expect(isRedisInstance(new Bun.RedisClient(native.url))).toBe(false);
  expect(isRedisInstance(createBunRedisClient(new Bun.RedisClient(native.url)))).toBe(true);
});
