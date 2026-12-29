import { HandlerDrain } from '../internal/handler-drain.js';
import { Inject, Injectable, Logger, Module, SetMetadata } from '@nestjs/common';
import type { BeforeApplicationShutdown, DynamicModule, FactoryProvider, ModuleMetadata, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { requireBun } from '../internal/runtime.js';
import { decoratedMethods } from '../internal/decorated-methods.js';

export type BunSqlOptions = Bun.SQL.Options & { name?: string };
export interface BunSqlAsyncOptions {
  name?: string;
  imports?: ModuleMetadata['imports'];
  inject?: FactoryProvider['inject'];
  useFactory: (...dependencies: never[]) => Bun.SQL.Options | Promise<Bun.SQL.Options>;
}

const notifyMetadata = Symbol('BunSql.notify');
type PgNotifyMetadata = { channel: string; connection?: string };

export function getSqlToken(name?: string) {
  return `nestjs-bun.sql:${name ?? ''}`;
}

export const InjectSql = (name?: string) => Inject(getSqlToken(name));

export const OnPgNotify = (channel: string, options?: { connection?: string }) =>
  SetMetadata(notifyMetadata, { channel, connection: options?.connection } satisfies PgNotifyMetadata);

@Injectable()
class SqlRegistry implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly handlers = new HandlerDrain();
  private readonly connections = new Map<string | undefined, Bun.SQL>();
  private readonly subscriptions: Bun.SQL.ListenSubscription[] = [];
  private readonly logger = new Logger(BunSqlModule.name);

  constructor(private readonly discovery: DiscoveryService, private readonly scanner: MetadataScanner) {}

  add(name: string | undefined, options: Bun.SQL.Options) {
    requireBun('BunSqlModule');
    if (name === '' || this.connections.has(name)) throw new Error(`Invalid or duplicate Bun SQL connection "${name ?? 'default'}"`);
    const sql = new Bun.SQL(options);
    this.connections.set(name, sql);
    return sql;
  }

  async onApplicationBootstrap() {
    try {
      for (const { metadata, name, invoke } of decoratedMethods<PgNotifyMetadata>(this.discovery, this.scanner, notifyMetadata)) {
        const sql = this.connections.get(metadata.connection);
        if (!sql || sql.options.adapter !== 'postgres') {
          throw new Error(`@OnPgNotify on ${name} requires PostgreSQL connection "${metadata.connection ?? 'default'}"`);
        }
        this.subscriptions.push(await sql.listen(metadata.channel, payload => {
          void this.handlers.run(() => invoke(payload), error => this.logger.error(error));
        }));
      }
    } catch (error) {
      try {
        await this.onApplicationShutdown();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Bun SQL startup and cleanup failed');
      }
      throw error;
    }
  }

  beforeApplicationShutdown() {
    return this.handlers.drain(this.logger);
  }

  async onApplicationShutdown() {
    await this.beforeApplicationShutdown();
    const subscriptions = this.subscriptions.splice(0);
    const connections = [...this.connections.values()];
    this.connections.clear();
    const results = await Promise.allSettled(subscriptions.map(subscription => subscription.unlisten()));
    // Without a timeout (in seconds), a query that never returns would block shutdown.
    results.push(...await Promise.allSettled(connections.map(sql => sql.close({ timeout: 5 }))));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Bun SQL shutdown failed');
  }
}

@Module({ imports: [DiscoveryModule], providers: [SqlRegistry], exports: [SqlRegistry] })
class SqlRegistryModule {}

@Module({})
export class BunSqlModule {
  static forRoot({ name, ...options }: BunSqlOptions): DynamicModule {
    return this.register({ name, useFactory: () => options });
  }

  static forRootAsync(options: BunSqlAsyncOptions): DynamicModule {
    return this.register(options);
  }

  private static register({ name, imports, inject, useFactory }: BunSqlAsyncOptions): DynamicModule {
    const config = Symbol('BunSql.config');
    const token = getSqlToken(name);
    return {
      module: BunSqlModule,
      global: true,
      imports: [SqlRegistryModule, ...imports ?? []],
      providers: [
        { provide: config, inject, useFactory },
        { provide: token, inject: [SqlRegistry, config], useFactory: (registry: SqlRegistry, options: Bun.SQL.Options) => registry.add(name, options) },
      ],
      exports: [token],
    };
  }
}
