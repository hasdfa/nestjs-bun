import type { RedisOptions } from '@nestjs/microservices';
import type { BunRedisConnectionOptions } from '../redis/index.js';
import { RedisPubSub } from '../redis/pub-sub.js';

export type BunRedisTransportOptions = BunRedisConnectionOptions &
  Pick<NonNullable<RedisOptions['options']>, 'serializer' | 'deserializer'>;

export type ConnectionStatus = 'connected' | 'disconnected';

export class RedisLinks {
  readonly publisher: Bun.RedisClient;
  readonly pubSub: RedisPubSub;
  readonly ready: Promise<void>;
  subscriber?: Bun.RedisClient;
  closed = false;

  constructor(
    { url, options }: BunRedisConnectionOptions,
    notify: (event: 'ready' | 'close', client: 'pub' | 'sub') => void,
  ) {
    this.publisher = new Bun.RedisClient(url, options);
    this.pubSub = new RedisPubSub(this.publisher);
    this.publisher.onconnect = () => notify('ready', 'pub');
    this.publisher.onclose = () => notify('close', 'pub');
    this.ready = this.publisher.connect().then(() => this.pubSub.connect()).then(subscriber => {
      if (this.closed) throw new Error('Redis connection closed');
      this.subscriber = subscriber;
      subscriber.onconnect = () => notify('ready', 'sub');
      subscriber.onclose = () => notify('close', 'sub');
      notify('ready', 'sub');
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.publisher.close();
    await this.pubSub.close();
  }
}

export const replyChannel = (pattern: string) => `${pattern}.reply`;

export function parsePacket(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}
