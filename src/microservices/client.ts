import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { IncomingResponse, ReadPacket, RedisEvents, WritePacket } from '@nestjs/microservices';
import { RedisLinks, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus } from './connection.js';

type Pending = { channel: string; callback: (response: WritePacket) => void };
type ReplySubscription = { count: number; ready: Promise<() => Promise<void>>; closing?: Promise<void> };

export class BunRedisClient extends ClientProxy<RedisEvents, ConnectionStatus> {
  private readonly events = new EventEmitter();
  private readonly logger = new Logger(BunRedisClient.name);
  private readonly pending = new Map<string, Pending>();
  private readonly subscriptions = new Map<string, ReplySubscription>();
  private links?: RedisLinks;
  private ready?: Promise<void>;

  constructor(private readonly options: BunRedisTransportOptions = {}) {
    super();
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
    if (this.ready) return this.ready;
    const links = this.links = new RedisLinks(this.options, (event, client) => {
      this.events.emit(event, client);
      if (event === 'close') this._status$.next('disconnected');
    });
    return this.ready = links.ready.then(() => {
      if (this.links !== links) throw new Error('Redis client closed during startup');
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
    const error = new Error('Redis client closed');
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const { callback } of pending) callback({ err: error, isDisposed: true });
    if (!links) return;
    await links.close();
    this._status$.next('disconnected');
  }

  protected async dispatchEvent<T>(packet: ReadPacket): Promise<T> {
    if (!this.links) throw new Error('Redis client is disconnected');
    const serialized = this.serializer.serialize(packet);
    return await this.links.publisher.publish(this.normalizePattern(packet.pattern), JSON.stringify(serialized)) as T;
  }

  protected publish(packet: ReadPacket, callback: (response: WritePacket) => void) {
    const links = this.links;
    if (!links) {
      callback({ err: new Error('Redis client is disconnected') });
      return () => {};
    }
    const request = this.assignPacketId(packet);
    const pattern = this.normalizePattern(packet.pattern);
    const channel = replyChannel(pattern);
    const { id } = request;
    let subscription = this.subscriptions.get(channel);
    if (!subscription || subscription.count === 0) {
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
    this.pending.set(id, { channel, callback });
    const release = () => {
      if (!this.pending.delete(id) || --entry.count) return;
      // Bun updates its local listener on acknowledgment, so a replacement waits for unsubscribe.
      entry.closing = entry.ready.then(unsubscribe => unsubscribe(), () => undefined)
        .catch(error => this.logger.error(error)).then(() => {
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
    if (pending?.channel === channel) pending.callback({ err, response, isDisposed: isDisposed || !!err });
  }
}
