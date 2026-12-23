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
    /** Follow Sentinel master changes after startup. Requires sentinel. Off by default. */
    sentinelFailover?: boolean;
    /** Let accepted server requests and events finish before disconnecting. Off by default. */
    gracefulShutdown?: boolean;
    /** Time limit in ms for graceful server shutdown. Defaults to 10 seconds. */
    gracePeriod?: number;
    wildcards?: boolean;
    maxWildcardChannelLength?: number;
  };

export type ConnectionStatus = 'connected' | 'disconnected';

type Notify = (event: 'ready' | 'close', client: 'pub' | 'sub') => void;

// Keep link identity separate from the transport lifetime. Delayed replies from
// an old master must never publish through a new connection.
export class RedisSession {
  links?: RedisLinks;
  readonly ready: Promise<void>;
  private readonly discovery?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly options: BunRedisTransportOptions,
    private readonly notify: Notify,
    private readonly status: (value: ConnectionStatus) => void,
    private readonly subscribe?: (links: RedisLinks) => Promise<void>,
  ) {
    if (options.sentinelFailover && !options.sentinel) throw new Error('sentinelFailover requires sentinel');
    if (options.sentinel) this.discovery = new AbortController();
    this.ready = this.start();
  }

  private async start() {
    const endpoint = this.discovery ? await resolveSentinel(this.options, this.discovery.signal) : this.options;
    if (this.closed) throw new Error('Redis Sentinel discovery closed');
    await this.open(endpoint);
    if (this.options.sentinelFailover) this.schedule();
  }

  private async open(endpoint: BunRedisConnectionOptions) {
    // Let Sentinel decide where to reconnect. Never queue commands against the previous master.
    const options = this.options.sentinelFailover
      ? { ...endpoint, options: { ...endpoint.options, autoReconnect: false, enableOfflineQueue: false } }
      : endpoint;
    const links = this.links = new RedisLinks(options, (event, client) => {
      this.notify(event, client);
      if (links.started && this.links === links) this.status(links.connected ? 'connected' : 'disconnected');
    }, !!this.subscribe && this.options.wildcards === true);
    const setup = links.ready.then(() => this.subscribe?.(links));
    if (this.options.sentinelFailover) {
      await this.boundSetup(setup);
    } else await setup;
    links.started = true;
    if (this.links !== links || !links.connected) throw new Error('Redis transport disconnected during startup');
    this.status('connected');
  }

  private async boundSetup(setup: Promise<void>) {
    const signal = this.discovery!.signal;
    const deadline = Promise.withResolvers<never>();
    const abort = () => deadline.reject(new Error('Redis transport closed during startup'));
    const timer = setTimeout(() => deadline.reject(new Error('Redis transport setup timed out')),
      this.options.options?.connectionTimeout || 10_000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([setup, deadline.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  private schedule() {
    if (this.closed) return;
    this.timer = setTimeout(() => void this.refresh(), 1000);
  }

  private async refresh() {
    try {
      // A Sentinel outage alone must not tear down a working data connection.
      const endpoint = await resolveSentinel(this.options, this.discovery?.signal, url => {
        if (url === this.links?.url) return this.retire();
      });
      if (this.closed || (this.links?.connected && this.links.url === endpoint.url)) return;
      await this.retire();
      if (!this.closed) await this.open(endpoint);
    } catch {
      // Retry discovery serially without logging endpoints or credentials.
      if (!this.links?.connected) await this.retire();
    } finally {
      this.schedule();
    }
  }

  private async retire() {
    const links = this.links;
    if (!links) return;
    this.links = undefined;
    if (!this.closed) this.status('disconnected');
    const closing = links.close(!this.closed);
    if (!this.options.sentinelFailover) return closing;
    // A native duplicate() can still be waiting for its initial handshake.
    // RedisPubSub closes a late duplicate as soon as it resolves.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([closing, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.discovery?.abort();
    await this.retire();
  }
}

export class RedisLinks {
  readonly publisher: Bun.RedisClient;
  readonly pubSub: RedisPubSub;
  readonly ready: Promise<void>;
  subscriber?: Bun.RedisClient;
  readonly shutdown = new ReplaySubject<void>(1);
  readonly url?: string;
  started = false;
  private pubReady = false;
  private subReady = false;
  private restoring?: Promise<void>;
  private closed = false;

  get connected() {
    return this.started && !this.closed && this.pubReady && this.subReady && this.publisher.connected && (this.subscriber?.connected ?? true);
  }

  constructor(
    { url, options }: BunRedisConnectionOptions,
    private readonly notify: Notify,
    patterns: boolean,
  ) {
    this.url = url;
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
    this.ready = this.publisher.connect().then(async () => {
      const exact = patterns ? undefined : await this.pubSub.connect();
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

  async close(retiring = false) {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.next();
    this.shutdown.complete();
    this.publisher.close();
    const closing = this.pubSub.close();
    if (retiring) {
      if (this.pubReady) this.notify('close', 'pub');
      if (this.subReady) this.notify('close', 'sub');
    }
    await closing;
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
