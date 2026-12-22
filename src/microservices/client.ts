import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { IncomingResponse, ReadPacket, RedisEvents, WritePacket } from '@nestjs/microservices';
import { requireBun } from '../internal/runtime.js';
import { RedisLinks, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus } from './connection.js';

type Pending = { timer?: ReturnType<typeof setTimeout>; channel: string; callback: (response: WritePacket) => void };
type ReplySubscription = { count: number; ready: Promise<() => Promise<void>>; closing?: Promise<void> };

export class BunRedisClient extends ClientProxy<RedisEvents, ConnectionStatus> {
  private readonly events = new EventEmitter();
  private readonly logger = new Logger(BunRedisClient.name);
  private readonly pending = new Map<string, Pending>();
  private readonly subscriptions = new Map<string, ReplySubscription>();
  private closingCount = 0;
  private readonly timeoutMs: number;
  private readonly maxPending: number;
  private links?: RedisLinks;
  private ready?: Promise<void>;

  constructor(private readonly options: BunRedisTransportOptions = {}) {
    super();
    requireBun('BunRedisClient');
    this.timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxPending = options.maxPendingRequests ?? 1024;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 0 || this.timeoutMs > 2_147_483_647) {
      throw new RangeError('requestTimeoutMs must be an integer from 0 to 2147483647');
    }
    if (!Number.isSafeInteger(this.maxPending) || this.maxPending < 1) {
      throw new RangeError('maxPendingRequests must be a positive safe integer');
    }
    this.initializeSerializer(options);
    this.initializeDeserializer(options);
  }

  override on<K extends keyof RedisEvents>(event: K, callback: RedisEvents[K]) {
    this.events.on(event, callback);
  }

  unwrap<T>(): T {
    return [this.links?.publisher, this.links?.subscriber] as T;
  }

  connect() {
    if (this.ready) return this.ready.then(() => {
      if (!this.links?.connected) throw new Error('Redis client is disconnected');
    });
    let started = false;
    const links = this.links = new RedisLinks(this.options, (event, client) => {
      this.events.emit(event, client);
      if (!started) return;
      this._status$.next(links.connected ? 'connected' : 'disconnected');
      if (event === 'close') {
        const err = new Error('Redis client disconnected during request');
        for (const { callback } of Array.from(this.pending.values())) callback({ err, isDisposed: true });
      }
    });
    return this.ready = links.ready.then(() => {
      if (this.links !== links) throw new Error('Redis client closed during startup');
      if (!links.connected) throw new Error('Redis client disconnected during startup');
      started = true;
      this._status$.next('connected');
    }).catch(async error => {
      if (this.links === links) await this.close();
      throw error;
    });
  }

  async close() {
    const links = this.links;
    this.links = undefined;
    this.ready = undefined;
    this.subscriptions.clear();
    this.closingCount = 0;
    const error = new Error('Redis client closed');
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const { callback, timer } of pending) {
      clearTimeout(timer);
      callback({ err: error, isDisposed: true });
    }
    if (!links) return;
    await links.close();
    this._status$.next('disconnected');
  }

  protected async dispatchEvent<T>(packet: ReadPacket): Promise<T> {
    if (!this.links?.connected) throw new Error('Redis client is disconnected');
    const serialized = this.serializer.serialize(packet);
    return await this.links.publisher.publish(this.normalizePattern(packet.pattern), JSON.stringify(serialized)) as T;
  }

  protected publish(packet: ReadPacket, callback: (response: WritePacket) => void) {
    const links = this.links;
    if (!links?.connected) {
      callback({ err: new Error('Redis client is disconnected') });
      return () => {};
    }
    if (this.pending.size >= this.maxPending) {
      callback({ err: new Error('Redis maxPendingRequests exceeded') });
      return () => {};
    }
    const request = this.assignPacketId(packet);
    const pattern = this.normalizePattern(packet.pattern);
    const channel = replyChannel(pattern);
    const { id } = request;
    let subscription = this.subscriptions.get(channel);
    if (!subscription || subscription.count === 0) {
      // Allow one replacement behind a normal unsubscribe, but bound the
      // chain of cancelled requests if an acknowledgment never arrives.
      if (this.closingCount > this.maxPending) {
        callback({ err: new Error('Redis reply subscription cleanup backlog exceeded') });
        return () => {};
      }
      const previous = subscription?.closing;
      subscription = {
        count: 0,
        ready: Promise.resolve(previous).then(() =>
          links.pubSub.subscribe(channel, content => this.handleReply(links, channel, content))),
      };
      this.subscriptions.set(channel, subscription);
    }
    subscription.count++;
    const entry = subscription;
    const timer = this.timeoutMs ? setTimeout(() => {
      callback({ err: new Error(`Redis request timed out after ${this.timeoutMs} ms`), isDisposed: true });
    }, this.timeoutMs) : undefined;
    this.pending.set(id, { channel, callback, timer });
    const release = () => {
      clearTimeout(timer);
      if (!this.pending.delete(id) || --entry.count) return;
      // Bun updates its local listener on acknowledgment, so a replacement waits for unsubscribe.
      this.closingCount++;
      entry.closing = entry.ready.then(unsubscribe => unsubscribe(), () => undefined)
        .catch(error => { if (this.links === links) this.logger.error(error); }).then(() => {
          if (this.links === links) this.closingCount--;
          if (this.subscriptions.get(channel) === entry) this.subscriptions.delete(channel);
        });
    };

    // Count and register each waiter before the shared subscription is acknowledged.
    void entry.ready.then(() => {
      if (!this.pending.has(id)) return;
      return links.publisher.publish(pattern, JSON.stringify(this.serializer.serialize(request)));
    }).catch(error => {
      if (!this.pending.has(id)) return;
      release();
      callback({ err: error });
    });
    return release;
  }

  private async handleReply(links: RedisLinks, channel: string, content: string) {
    const { id, err, response, isDisposed }: IncomingResponse = await this.deserializer.deserialize(parsePacket(content));
    if (this.links !== links || typeof id !== 'string') return;
    const pending = this.pending.get(id);
    if (pending?.channel !== channel) return;
    pending.timer?.refresh();
    pending.callback({ err, response, isDisposed: isDisposed || !!err });
  }
}
