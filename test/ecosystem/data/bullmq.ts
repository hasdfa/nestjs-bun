import { expect, test } from 'bun:test';
import { BullModule, InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Body, Controller, Get, Module, Param, Post } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import type { ConnectionOptions, IRedisClient, Job } from 'bullmq';
import { Queue, createBunRedisClient, isRedisInstance } from 'bullmq';
import { BunRedisModule, getRedisToken } from '../../../src/redis/index.js';
import { httpApps, listen } from '../../helpers.js';
import { redis, until } from './services.js';

const { create } = httpApps();

type Work = { value: number; failures?: number; wait?: number };
let started: string[] = [];
let completed: string[] = [];

type Setup = { imports?: Type[]; inject?: string[]; connection: (client: Bun.RedisClient) => ConnectionOptions | Promise<ConnectionOptions> };

function jobsModule({ imports = [], inject, connection }: Setup, prefix: string): Type {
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
      ...imports,
      BullModule.forRootAsync({ inject, useFactory: async (client: Bun.RedisClient) => ({ connection: await connection(client), prefix }) }),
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
const shared = redis(6);

@Module({ imports: [BunRedisModule.forRoot({ url: shared.url })] })
class SharedRedis {}
const clients: IRedisClient[] = [];
function wrap(raw: Bun.RedisClient) {
  const client = createBunRedisClient(raw);
  clients.push(client);
  return client;
}
// BullMQ closes the connections it opened, but not a client passed to it.
const quitClients = () => Promise.all(clients.splice(0).map(client => client.quit()));

for (const [name, server, setup] of [
  ['ioredis', ioredis, { connection: () => ioredis.options }],
  ['Bun.RedisClient', native, { connection: () => wrap(new Bun.RedisClient(native.url)) }],
  ['a duplicate from BunRedisModule', shared, {
    imports: [SharedRedis], inject: [getRedisToken()], connection: async client => wrap(await client.duplicate()),
  }],
] satisfies [string, ReturnType<typeof redis>, Setup][]) {
  const start = async () => {
    await quitClients();
    started = [];
    completed = [];
    const app = await create(jobsModule(setup, crypto.randomUUID()), undefined, { forceCloseConnections: false });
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

test('BullMQ reports an error when its wrapped client is closed elsewhere, as BunRedisModule does on shutdown', async () => {
  const raw = new Bun.RedisClient(native.url);
  const client = createBunRedisClient(raw);
  await client.connect();
  const errors: Error[] = [];
  client.on('error', (error: Error) => { errors.push(error); });
  raw.close();
  await until(() => errors.length);
  expect(errors[0]!.message).toBe('Connection closed');
  await client.quit();
});
