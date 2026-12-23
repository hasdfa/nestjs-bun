import { expect, spyOn, test } from 'bun:test';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunCronModule, Cron } from '../../src/cron/index.js';
import { HandlerDrain } from '../../src/internal/handler-drain.js';
import { BunRedisModule, InjectRedis, RedisPubSub } from '../../src/redis/index.js';
import { BunSqlModule, InjectSql, OnPgNotify } from '../../src/sql/index.js';
import { redisUrl } from '../helpers.js';

for (const reverse of [false, true]) {
  test(`shutdown keeps cross-module dependencies alive (reverse imports: ${reverse})`, async () => {
    const url = process.env.PLATFORM_BUN_TEST_POSTGRES;
    if (!url) throw new Error('PLATFORM_BUN_TEST_POSTGRES is required. Run scripts/services.sh up.');
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const started: string[] = [];
    const results: string[] = [];

    @Injectable()
    class Work {
      constructor(
        @InjectSql('events') readonly events: Bun.SQL,
        @InjectSql('data') readonly data: Bun.SQL,
        @InjectRedis() readonly redis: Bun.RedisClient,
        readonly topics: RedisPubSub,
      ) {}

      @Cron('0 0 1 1 *')
      tick() { return this.process('cron'); }

      @OnPgNotify('work', { connection: 'events' })
      handle() { return this.process('notify'); }

      async process(source: string) {
        started.push(source);
        if (started.length === 4) ready.resolve();
        await resume.promise;
        const [{ value }] = await this.data`SELECT 42 AS value`;
        const key = await this.redis.get('drain:test');
        await this.topics.publish('done', source);
        results.push(`${source}:${value}:${key}`);
      }
    }

    const imports = [
      BunCronModule,
      BunSqlModule.forRoot({ name: 'events', url }),
      BunSqlModule.forRoot({ name: 'data', url }),
      BunRedisModule.forRoot({ url: redisUrl() }),
    ];
    @Module({ imports: reverse ? imports.reverse() : imports, providers: [Work] })
    class App {}

    const cron = spyOn(Bun, 'cron');
    const draining = Promise.withResolvers<void>();
    const drain = HandlerDrain.prototype.drain;
    const spy = spyOn(HandlerDrain.prototype, 'drain').mockImplementation(function (this: HandlerDrain, ...args) {
      draining.resolve();
      return drain.apply(this, args);
    });
    try {
      const app = await NestFactory.createApplicationContext(App, { logger: false, abortOnError: false });
      const work = app.get(Work);
      let closing: Promise<void> | undefined;
      try {
        await work.redis.set('drain:test', 'ok');
        await work.topics.subscribe('work.event', () => work.process('exact'));
        await work.topics.psubscribe('work.*', () => work.process('pattern'));
        const fire: unknown = cron.mock.calls[0][1];
        if (typeof fire !== 'function') throw new Error('Missing cron callback');
        void fire();
        await work.events.notify('work', 'start');
        await work.topics.publish('work.event', 'start');
        await ready.promise;
        closing = app.close();
        await draining.promise;
        resume.resolve();
        await closing;
        expect(results.sort()).toEqual(['cron:42:ok', 'exact:42:ok', 'notify:42:ok', 'pattern:42:ok']);
        expect(work.redis.connected).toBe(false);
        for (const pool of [work.events, work.data]) await expect(Promise.resolve(pool`SELECT 1`)).rejects.toThrow();
      } finally {
        resume.resolve();
        await (closing ?? app.close());
      }
    } finally {
      spy.mockRestore();
      cron.mockRestore();
    }
  });
}
