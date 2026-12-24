import { Logger } from '@nestjs/common';
import { HandlerDrain } from '../internal/handler-drain.js';
import type { BunRedisConnectionOptions } from './index.js';
import { PatternSubscriber } from './pattern-subscriber.js';
import type { PatternListener } from './pattern-subscriber.js';

type Listener = (message: string, channel: string) => unknown;

export class RedisPubSub {
  private readonly logger = new Logger(RedisPubSub.name);
  private readonly handlers = new HandlerDrain();
  private readonly channels = new Map<string, number>();
  private subscriber?: Promise<Bun.RedisClient>;
  private patterns?: PatternSubscriber;
  private subscriptionQueue = Promise.resolve();
  private closed = false;
  private subscriberConnected = false;

  constructor(
    private readonly publisher: Bun.RedisClient,
    private readonly connection?: BunRedisConnectionOptions,
    private readonly onReconnect?: (restored: Promise<void>) => void,
  ) {}

  connect() {
    if (this.closed) return Promise.reject(new Error('Redis pub/sub is closed'));
    return this.subscriber ??= this.publisher.duplicate().then(client => {
      if (this.closed) {
        client.close();
        throw new Error('Redis pub/sub is closed');
      }
      // Duplicating an idle publisher produces a lazy subscriber.
      this.subscriberConnected = client.connected;
      client.onconnect = () => {
        if (this.closed) return;
        if (!this.subscriberConnected) {
          this.subscriberConnected = true;
          return;
        }
        const restored = this.serializeSubscription(async () => {
          // Bun 1.4 retains callbacks but loses wire subscriptions. A raw SUBSCRIBE
          // is idempotent on Bun 1.5 and does not add another local callback.
          for (const channel of this.channels.keys()) {
            if (this.closed) return;
            await client.send('SUBSCRIBE', [channel]);
          }
        });
        this.onReconnect?.(restored);
        void restored.catch(error => { if (!this.closed) this.logger.error(error); });
      };
      return client;
    }).catch(error => {
      this.subscriber = undefined;
      throw error;
    });
  }

  subscribe(channel: string, handler: Listener) {
    return this.register(() => this.connectSubscriber(), channel, handler, this.channels);
  }

  private async connectSubscriber() {
    const client = await this.connect();
    // Without an offline queue, the first command cannot open the lazy connection itself.
    if (!this.subscriberConnected && this.connection?.options?.enableOfflineQueue === false) await client.connect();
    return client;
  }

  async connectPatterns() {
    if (this.closed) throw new Error('Redis pub/sub is closed');
    if (!this.connection) {
      throw new Error('RedisPubSub.psubscribe needs the connection options: new RedisPubSub(client, { url, options })');
    }
    const { url, options, sentinel } = this.connection;
    if (sentinel) {
      throw new Error('RedisPubSub needs a resolved endpoint; pass { url, options } of the master, not a sentinel configuration');
    }
    const subscriber = this.patterns ??= new PatternSubscriber(url, options);
    await subscriber.connect();
    return subscriber;
  }

  psubscribe(pattern: string, handler: PatternListener) {
    return this.register(() => this.connectPatterns(), pattern, handler);
  }

  private async register<Args extends string[]>(
    connect: () => Promise<{
      subscribe(key: string, listener: (...args: Args) => void): Promise<unknown>;
      unsubscribe(key: string, listener: (...args: Args) => void): Promise<void>;
    }>,
    key: string,
    handler: (...args: Args) => unknown,
    counts?: Map<string, number>,
  ) {
    const listener = (...args: Args) => {
      if (this.closed) return;
      void this.handlers.run(() => handler(...args), error => this.logger.error(error));
    };
    const subscriber = await this.serializeSubscription(async () => {
      const subscriber = await connect();
      if (this.closed) throw new Error('Redis pub/sub is closed');
      await subscriber.subscribe(key, listener);
      if (counts && !this.closed) counts.set(key, (counts.get(key) ?? 0) + 1);
      return subscriber;
    });
    let active = true;
    return async () => {
      await this.serializeSubscription(async () => {
        if (this.closed || !active) return;
        await subscriber.unsubscribe(key, listener);
        active = false;
        if (!counts || this.closed) return;
        const remaining = counts.get(key)! - 1;
        if (remaining) counts.set(key, remaining);
        else counts.delete(key);
      });
    };
  }

  private serializeSubscription<T>(operation: () => Promise<T>) {
    const result = this.subscriptionQueue.then(operation);
    this.subscriptionQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  publish(channel: string, message: string) {
    if (this.closed) return Promise.reject(new Error('Redis pub/sub is closed'));
    return this.publisher.publish(channel, message);
  }

  /** Stop dispatching and wait for accepted handlers. The first call sets the deadline. */
  drain(timeoutMs = 5000) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
      throw new RangeError('Redis drain timeout must be an integer from 0 to 2147483647 milliseconds');
    }
    return this.handlers.drain(this.logger, timeoutMs);
  }

  async close() {
    this.channels.clear();
    this.closed = true;
    this.patterns?.close();
    await this.subscriber?.then(client => client.close(), () => undefined);
  }
}
