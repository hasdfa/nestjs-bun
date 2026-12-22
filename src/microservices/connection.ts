import { ReplaySubject } from 'rxjs';
import type { RedisOptions } from '@nestjs/microservices';
import type { BunRedisConnectionOptions } from '../redis/index.js';
import { RedisPubSub } from '../redis/pub-sub.js';
import { resolveSentinel } from '../redis/sentinel.js';

export type BunRedisTransportOptions = BunRedisConnectionOptions &
  Pick<NonNullable<RedisOptions['options']>, 'serializer' | 'deserializer'> & {
    /** Client inactivity timeout in milliseconds between replies. Defaults to 30s, 0 disables. */
    requestTimeoutMs?: number;
    /** Maximum simultaneous requests on one client. Defaults to 1024. */
    maxPendingRequests?: number;
    wildcards?: boolean;
    maxWildcardChannelLength?: number;
  };

export type ConnectionStatus = 'connected' | 'disconnected';

export class RedisLinks {
  publisher!: Bun.RedisClient;
  pubSub!: RedisPubSub;
  readonly ready: Promise<void>;
  subscriber?: Bun.RedisClient;
  readonly shutdown = new ReplaySubject<void>(1);
  private readonly discovery?: AbortController;
  private pubReady = false;
  private subReady = false;
  private restoring?: Promise<void>;
  private closed = false;

  get connected() {
    return !this.closed && this.pubReady && this.subReady && this.publisher.connected && (this.subscriber?.connected ?? true);
  }

  constructor(
    options: BunRedisConnectionOptions,
    private readonly notify: (event: 'ready' | 'close', client: 'pub' | 'sub') => void,
    private readonly patterns = false,
  ) {
    if (options.sentinel) {
      this.discovery = new AbortController();
      this.ready = resolveSentinel(options, this.discovery.signal).then(connection => {
        if (this.closed) throw new Error('Redis Sentinel discovery closed');
        return this.open(connection);
      });
    } else {
      this.ready = this.open(options);
    }
  }

  private open({ url, options }: BunRedisConnectionOptions) {
    this.publisher = new Bun.RedisClient(url, options);
    this.pubSub = new RedisPubSub(this.publisher, { url, options }, restored => {
      this.restoring = restored;
      this.changed('close', 'sub');
      void restored.then(() => {
        if (this.restoring === restored) this.changed('ready', 'sub');
      }, () => {});
    });
    this.publisher.onconnect = () => {
      // Bun only emits onclose after retries are exhausted.
      if (this.pubReady) this.changed('close', 'pub');
      this.changed('ready', 'pub');
    };
    this.publisher.onclose = () => this.changed('close', 'pub');
    return this.publisher.connect().then(async () => {
      const exact = this.patterns ? undefined : await this.pubSub.connect();
      const subscriber = exact ?? await this.pubSub.connectPatterns();
      if (this.closed) throw new Error('Redis connection closed');
      this.subscriber = exact;
      if (!exact) subscriber.onconnect = () => this.changed('ready', 'sub');
      subscriber.onclose = () => {
        this.restoring = undefined;
        this.changed('close', 'sub');
      };
      this.changed('ready', 'sub');
    });
  }

  private changed(event: 'ready' | 'close', client: 'pub' | 'sub') {
    if (this.closed) return;
    if (client === 'pub') this.pubReady = event === 'ready';
    else this.subReady = event === 'ready';
    this.notify(event, client);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.next();
    this.shutdown.complete();
    this.discovery?.abort();
    this.publisher?.close();
    await this.pubSub?.close();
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
