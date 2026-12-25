import { Inject, Module } from '@nestjs/common';
import type { BeforeApplicationShutdown, DynamicModule, FactoryProvider, ModuleMetadata, OnApplicationShutdown } from '@nestjs/common';
import type { RedisOptions } from 'bun';
import { requireBun } from '../internal/runtime.js';
import { RedisPubSub } from './pub-sub.js';
import { resolveSentinel } from './sentinel.js';
import type { BunRedisSentinelOptions } from './sentinel.js';

export { RedisPubSub };
export type { BunRedisSentinelOptions };

export interface BunRedisConnectionOptions {
  url?: string;
  options?: RedisOptions;
  /** Resolve the master once at connect. The required url supplies the data-node connection settings. */
  sentinel?: BunRedisSentinelOptions;
}

export interface BunRedisOptions extends BunRedisConnectionOptions {
  name?: string;
}

export interface BunRedisAsyncOptions {
  name?: string;
  imports?: ModuleMetadata['imports'];
  inject?: FactoryProvider['inject'];
  useFactory: (...dependencies: never[]) => BunRedisConnectionOptions | Promise<BunRedisConnectionOptions>;
}

export function getRedisToken(name?: string) {
  return `nestjs-bun.redis:${name ?? ''}`;
}

export function getRedisPubSubToken(name?: string) {
  return name === undefined ? RedisPubSub : `nestjs-bun.redis.pubsub:${name}`;
}

export const InjectRedis = (name?: string) => Inject(getRedisToken(name));
export const InjectRedisPubSub = (name?: string) => Inject(getRedisPubSubToken(name));

class RedisConnection implements BeforeApplicationShutdown, OnApplicationShutdown {
  readonly client: Bun.RedisClient;
  readonly pubSub: RedisPubSub;

  constructor({ url, options }: BunRedisConnectionOptions) {
    requireBun('BunRedisModule');
    this.client = new Bun.RedisClient(url, options);
    this.pubSub = new RedisPubSub(this.client, { url, options });
  }

  beforeApplicationShutdown() {
    return this.pubSub.drain();
  }

  async onApplicationShutdown() {
    try {
      await this.pubSub.close();
    } finally {
      this.client.close();
    }
  }
}

class RedisRegistry {
  private readonly names = new Set<string | undefined>();

  reserve(name?: string) {
    if (this.names.has(name)) throw new Error(`Duplicate Bun Redis connection "${name ?? 'default'}"`);
    this.names.add(name);
  }
}

@Module({ providers: [RedisRegistry], exports: [RedisRegistry] })
class RedisRegistryModule {}

@Module({})
export class BunRedisModule {
  static forRoot({ name, ...options }: BunRedisOptions): DynamicModule {
    return this.register({ name, useFactory: () => options });
  }

  static forRootAsync(options: BunRedisAsyncOptions): DynamicModule {
    return this.register(options);
  }

  private static register({ name, imports, inject, useFactory }: BunRedisAsyncOptions): DynamicModule {
    const config = Symbol('BunRedis.config');
    const redis = getRedisToken(name);
    const pubSub = getRedisPubSubToken(name);
    if (name === '') throw new Error('Bun Redis connection name cannot be empty');
    return {
      module: BunRedisModule,
      global: true,
      imports: [RedisRegistryModule, ...imports ?? []],
      providers: [
        { provide: config, inject, useFactory },
        {
          provide: RedisConnection,
          inject: [RedisRegistry, config],
          useFactory: async (registry: RedisRegistry, options: BunRedisConnectionOptions) => {
            registry.reserve(name);
            return new RedisConnection(options.sentinel ? await resolveSentinel(options) : options);
          },
        },
        { provide: redis, inject: [RedisConnection], useFactory: (connection: RedisConnection) => connection.client },
        { provide: pubSub, inject: [RedisConnection], useFactory: (connection: RedisConnection) => connection.pubSub },
      ],
      exports: [redis, pubSub],
    };
  }
}
