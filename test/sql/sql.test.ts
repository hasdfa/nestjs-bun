import { expect, spyOn, test } from 'bun:test';
import { Injectable, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from '../../src/http/index.js';
import { HandlerDrain } from '../../src/internal/handler-drain.js';
import { BunSqlModule, InjectSql, OnPgNotify, getSqlToken } from '../../src/sql/index.js';

const nestOptions = { logger: false, abortOnError: false } as const;

function postgresUrl() {
  const url = process.env.PLATFORM_BUN_TEST_POSTGRES;
  if (!url) throw new Error('PLATFORM_BUN_TEST_POSTGRES is required. Run scripts/services.sh up.');
  return url;
}

test('SQLite injects without Docker and closes on application shutdown', async () => {
  @Injectable()
  class Database {
    constructor(@InjectSql() readonly sql: Bun.SQL) {}
  }
  @Module({ imports: [BunSqlModule.forRoot({ adapter: 'sqlite', filename: ':memory:' })], providers: [Database] })
  class AppModule {}
  const app = await NestFactory.createApplicationContext(AppModule, nestOptions);
  const { sql } = app.get(Database);
  try {
    expect(await sql`select ${42} as value`).toEqual([{ value: 42 }]);
  } finally {
    await app.close();
  }
  // Bun 1.4.3's rejection matcher does not settle a SQL query thenable directly.
  await expect(Promise.resolve(sql`select 1`)).rejects.toThrow();
});

test('Postgres named pool supports injected asynchronous configuration and rollback', async () => {
  const config = Symbol('config');
  @Module({ providers: [{ provide: config, useFactory: postgresUrl }], exports: [config] })
  class ConfigModule {}
  @Injectable()
  class Database {
    constructor(@InjectSql() readonly main: Bun.SQL, @InjectSql('other') readonly other: Bun.SQL) {}
  }
  @Module({
    imports: [
      BunSqlModule.forRoot({ url: postgresUrl() }),
      BunSqlModule.forRootAsync({
        name: 'other', imports: [ConfigModule], inject: [config],
        useFactory: async (url: string) => ({ url, max: 1 }),
      }),
    ],
    providers: [Database],
  })
  class AppModule {}
  const app = await NestFactory.createApplicationContext(AppModule, nestOptions);
  const { main, other } = app.get(Database);
  try {
    expect(main).not.toBe(other);
    expect(await main`select 1 as value`).toEqual([{ value: 1 }]);
    await other`create temporary table rollback_test (value int)`;
    await expect(other.begin(async tx => {
      await tx`insert into rollback_test values (1)`;
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await other`select value from rollback_test`).toEqual([]);
  } finally {
    await app.close();
  }
  await expect(Promise.resolve(main`select 1`)).rejects.toThrow();
  await expect(Promise.resolve(other`select 1`)).rejects.toThrow();
});

test('LISTEN is ready at bootstrap, targets the named pool only, and survives handler failures', async () => {
  const setup = new Bun.SQL(postgresUrl());
  const otherDb = 'platform_bun_notify';
  await setup.unsafe('CREATE DATABASE ' + otherDb);
  const otherUrl = new URL(postgresUrl());
  otherUrl.pathname = '/' + otherDb;
  const logged = Promise.withResolvers<void>();
  const messages: string[] = [];
  const errors = spyOn(Logger.prototype, 'error').mockImplementation((error: unknown) => {
    messages.push(error instanceof Error ? error.message : String(error));
    if (messages.length === 2) logged.resolve();
  });
  const delivered = Promise.withResolvers<string>();
  const seen: string[] = [];

  @Injectable()
  class Notifications {
    constructor(@InjectSql() readonly main: Bun.SQL, @InjectSql('other') readonly other: Bun.SQL) {}

    @OnPgNotify('alerts', { connection: 'other' })
    alert(payload: string) {
      seen.push(payload);
      if (payload === 'throw') throw new Error('sync failure');
      if (payload === 'reject') return Promise.reject(new Error('async failure'));
      delivered.resolve(payload);
    }
  }
  @Module({
    imports: [BunSqlModule.forRoot({ url: postgresUrl() }), BunSqlModule.forRoot({ name: 'other', url: otherUrl })],
    providers: [Notifications],
  })
  class AppModule {}
  try {
    const app = await NestFactory.createApplicationContext(AppModule, nestOptions);
    const { main, other } = app.get(Notifications);
    try {
      await main.notify('alerts', 'wrong database');
      await other.notify('alerts', 'throw');
      await other.notify('alerts', 'reject');
      await other.notify('alerts', 'ok');
      expect(await delivered.promise).toBe('ok');
      expect(seen).toEqual(['throw', 'reject', 'ok']);
      await logged.promise;
      expect(errors).toHaveBeenCalledTimes(2);
      expect(messages.toSorted()).toEqual(['async failure', 'sync failure']);
    } finally {
      await app.close();
    }
    await expect(Promise.resolve(other.notify('alerts', 'closed'))).rejects.toThrow();
  } finally {
    errors.mockRestore();
    try {
      await setup.unsafe('DROP DATABASE ' + otherDb);
    } finally {
      await setup.close();
    }
  }
});

test('a non-Postgres handler fails startup and unlistens earlier successful registrations', async () => {
  @Injectable()
  class Notifications {
    constructor(@InjectSql() readonly main: Bun.SQL) {}

    @OnPgNotify('alerts')
    primary() {}

    @OnPgNotify('alerts', { connection: 'local' })
    invalid() {}
  }
  @Module({
    imports: [
      BunSqlModule.forRoot({ url: postgresUrl() }),
      BunSqlModule.forRoot({ name: 'local', adapter: 'sqlite', filename: ':memory:' }),
    ],
    providers: [Notifications],
  })
  class AppModule {}
  const app = await NestFactory.create(AppModule, new BunAdapter(), nestOptions);
  const { main } = app.get(Notifications);
  const listen = main.listen.bind(main);
  let unsubscribed = 0;
  main.listen = async (...args) => {
    const subscription = await listen(...args);
    const unlisten = subscription.unlisten.bind(subscription);
    subscription.unlisten = async () => { unsubscribed++; await unlisten(); };
    return subscription;
  };
  try {
    await expect(app.init()).rejects.toThrow('requires PostgreSQL connection "local"');
    expect(unsubscribed).toBe(1);
    await expect(Promise.resolve(main`select 1`)).rejects.toThrow();
  } finally {
    await app.close();
  }
});

test('shutdown lets an active notification finish using its pool', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let completed = false;
  @Injectable()
  class Notifications {
    constructor(@InjectSql() readonly sql: Bun.SQL) {}

    @OnPgNotify('shutdown_test')
    async handle() {
      started.resolve();
      await resume.promise;
      await this.sql`SELECT 1`;
      completed = true;
    }
  }
  @Module({ imports: [BunSqlModule.forRoot({ url: postgresUrl() })], providers: [Notifications] })
  class AppModule {}
  const app = await NestFactory.createApplicationContext(AppModule, nestOptions);
  try {
    await app.get(Notifications).sql.notify('shutdown_test', 'start');
    await started.promise;
  } finally {
    const closing = app.close();
    await Bun.sleep(30);
    resume.resolve();
    await closing;
  }
  expect(completed).toBe(true);
});

test('shutdown declines a later notification while an accepted handler uses another pool and fails', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const seen: string[] = [];
  @Injectable()
  class Notifications {
    constructor(@InjectSql('events') readonly events: Bun.SQL, @InjectSql('data') readonly data: Bun.SQL) {}

    @OnPgNotify('drain_test', { connection: 'events' })
    async handle(payload: string) {
      seen.push(payload);
      await this.events`SELECT 1`;
      started.resolve();
      await resume.promise;
      await this.data`SELECT 2`;
      throw new Error('failed after second query');
    }
  }
  @Module({
    imports: ['events', 'data'].map(name => BunSqlModule.forRoot({ name, url: postgresUrl() })),
    providers: [Notifications],
  })
  class App {}

  const app = await NestFactory.createApplicationContext(App, nestOptions);
  const { events, data } = app.get(Notifications);
  const errors = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const drain = spyOn(HandlerDrain.prototype, 'drain');
  const run = spyOn(HandlerDrain.prototype, 'run');
  let closing: Promise<void> | undefined;
  try {
    await events.notify('drain_test', 'first');
    await started.promise;
    closing = app.close();
    for (let i = 0; i < 100 && !drain.mock.calls.length; i++) await Bun.sleep(5);
    expect(drain).toHaveBeenCalled();
    await events.notify('drain_test', 'second');
    for (let i = 0; i < 100 && run.mock.calls.length < 2; i++) await Bun.sleep(5);
    expect(run).toHaveBeenCalledTimes(2);
    resume.resolve();
    await closing;
    expect(seen).toEqual(['first']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(new Error('failed after second query'));
    for (const sql of [events, data]) await expect(Promise.resolve(sql`SELECT 1`)).rejects.toThrow();
  } finally {
    resume.resolve();
    drain.mockRestore();
    run.mockRestore();
    errors.mockRestore();
    await (closing ?? app.close());
  }
});

test('getSqlToken injects a module pool into a factory', async () => {
  const sqlite = { adapter: 'sqlite', filename: ':memory:' } as const;
  @Module({
    imports: [BunSqlModule.forRoot(sqlite), BunSqlModule.forRoot({ ...sqlite, name: 'other' })],
    providers: [{ provide: 'pools', inject: [getSqlToken(), getSqlToken('other')], useFactory: (...pools: Bun.SQL[]) => pools }],
  })
  class App {}
  const app = await NestFactory.createApplicationContext(App, { logger: false, abortOnError: false });
  try {
    const [main, other] = app.get<Bun.SQL[]>('pools');
    expect(main).not.toBe(other);
    expect([...await main`SELECT 1 AS one`]).toEqual([{ one: 1 }]);
  } finally {
    await app.close();
  }
});

test('a query that does not finish cannot block shutdown', async () => {
  @Module({ imports: [BunSqlModule.forRoot({ url: postgresUrl() })] })
  class App {}
  const app = await NestFactory.createApplicationContext(App, nestOptions);
  const sql = app.get<Bun.SQL>(getSqlToken());
  await sql`SELECT 1`;
  const query = Promise.resolve(sql`SELECT pg_sleep(12)`).then(() => 'finished', () => 'disconnected');
  const start = performance.now();
  await app.close();
  expect(performance.now() - start).toBeLessThan(9000);
  expect(await query).toBe('disconnected');
}, 20_000);
