import { Logger } from '@nestjs/common';

type Listener = (message: string, channel: string) => unknown;

export class RedisPubSub {
  private readonly logger = new Logger(RedisPubSub.name);
  private subscriber?: Promise<Bun.RedisClient>;
  private subscriptionQueue = Promise.resolve();
  private closed = false;

  constructor(private readonly publisher: Bun.RedisClient) {}

  connect() {
    if (this.closed) return Promise.reject(new Error('Redis pub/sub is closed'));
    return this.subscriber ??= this.publisher.duplicate().then(client => {
      if (this.closed) {
        client.close();
        throw new Error('Redis pub/sub is closed');
      }
      return client;
    }).catch(error => {
      this.subscriber = undefined;
      throw error;
    });
  }

  async subscribe(channel: string, handler: Listener) {
    const listener = (message: string, actualChannel: string) => {
      if (this.closed) return;
      void Promise.resolve().then(() => handler(message, actualChannel)).catch(error => this.logger.error(error));
    };
    const subscriber = await this.serializeSubscription(async () => {
      const subscriber = await this.connect();
      if (this.closed) throw new Error('Redis pub/sub is closed');
      await subscriber.subscribe(channel, listener);
      return subscriber;
    });
    return async () => {
      await this.serializeSubscription(async () => {
        if (!this.closed) await subscriber.unsubscribe(channel, listener);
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

  async close() {
    this.closed = true;
    await this.subscriber?.then(client => client.close(), () => undefined);
  }
}
