import { Inject, Module } from '@nestjs/common';
import type { DynamicModule, FactoryProvider, ModuleMetadata, OnApplicationShutdown } from '@nestjs/common';
import type { RedisOptions } from 'bun';
import { RedisPubSub } from './pub-sub.js';

export { RedisPubSub };

export interface BunRedisConnectionOptions {
  url?: string;
  options?: RedisOptions;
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

function redisToken(name?: string) {
  return `nestjs-bun.redis:${name ?? ''}`;
}

function pubSubToken(name?: string) {
  return name === undefined ? RedisPubSub : `nestjs-bun.redis.pubsub:${name}`;
}

export const InjectRedis = (name?: string) => Inject(redisToken(name));
export const InjectRedisPubSub = (name?: string) => Inject(pubSubToken(name));

class RedisConnection implements OnApplicationShutdown {
  readonly client: Bun.RedisClient;
  readonly pubSub: RedisPubSub;

  constructor({ url, options }: BunRedisConnectionOptions) {
    this.client = new Bun.RedisClient(url, options);
    this.pubSub = new RedisPubSub(this.client);
  }

  async onApplicationShutdown() {
    try {
      await this.pubSub.close();
    } finally {
      this.client.close();
    }
  }
}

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
    const redis = redisToken(name);
    const pubSub = pubSubToken(name);
    if (name === '') throw new Error('Bun Redis connection name cannot be empty');
    return {
      module: BunRedisModule,
      global: true,
      imports,
      providers: [
        { provide: config, inject, useFactory },
        { provide: RedisConnection, inject: [config], useFactory: (options: BunRedisConnectionOptions) => new RedisConnection(options) },
        { provide: redis, inject: [RedisConnection], useFactory: (connection: RedisConnection) => connection.client },
        { provide: pubSub, inject: [RedisConnection], useFactory: (connection: RedisConnection) => connection.pubSub },
      ],
      exports: [redis, pubSub],
    };
  }
}
