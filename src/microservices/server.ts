import { isObservable, takeUntil } from 'rxjs';
import { EventEmitter } from 'node:events';
import { RedisContext, Server, Transport } from '@nestjs/microservices';
import type { IncomingEvent, IncomingRequest, RedisEvents, WritePacket } from '@nestjs/microservices';
import { requireBun } from '../internal/runtime.js';
import { RedisLinks, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus } from './connection.js';

export class BunRedisServer extends Server<RedisEvents, ConnectionStatus> {
  transportId = Transport.REDIS;
  private readonly events = new EventEmitter();
  private links?: RedisLinks;
  private ready?: Promise<void>;

  constructor(private readonly options: BunRedisTransportOptions = {}) {
    super();
    requireBun('BunRedisServer');
    this.initializeSerializer(options);
    this.initializeDeserializer(options);
  }

  on<K extends keyof RedisEvents>(event: K, callback: RedisEvents[K]) {
    this.events.on(event, callback);
  }

  unwrap<T>(): T {
    return [this.links?.publisher, this.links?.subscriber] as T;
  }

  override getHandlerByPattern(pattern: string) {
    const handler = super.getHandlerByPattern(pattern);
    const links = this.links;
    if (!handler || !links) return handler;
    // Both Nest 11 and 12 subscribe internally, including event handlers.
    return Object.assign(async (data: unknown, context?: unknown) => {
      const result: unknown = await handler(data, context);
      return isObservable(result) ? result.pipe(takeUntil(links.shutdown)) : result;
    }, handler);
  }

  async listen(callback: (error?: unknown) => void) {
    if (!this.ready) {
      let started = false;
      const links = this.links = new RedisLinks(this.options, (event, client) => {
        this.events.emit(event, client);
        if (started) this._status$.next(links.connected ? 'connected' : 'disconnected');
      }, this.options.wildcards === true);
      this.ready = this.start(links).then(() => { started = true; }).catch(async error => {
        if (this.links === links) await this.close();
        throw error;
      });
    }
    try {
      await this.ready;
      if (!this.links?.connected) throw new Error('Redis server is disconnected');
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  }

  private async start(links: RedisLinks) {
    await links.ready;
    await Promise.all([...this.getHandlers().keys()].map(channel =>
      this.options.wildcards === true
        ? links.pubSub.psubscribe(channel, (content, concrete, pattern) => this.handleMessage(links, pattern, content, concrete))
        : links.pubSub.subscribe(channel, content => this.handleMessage(links, channel, content))));
    if (this.links !== links) throw new Error('Redis server closed during startup');
    if (!links.connected) throw new Error('Redis server disconnected during startup');
    this._status$.next('connected');
  }

  async close() {
    const links = this.links;
    this.links = undefined;
    this.ready = undefined;
    if (!links) return;
    await links.close();
    this._status$.next('disconnected');
  }

  private async handleMessage(links: RedisLinks, subscription: string, content: string, concreteChannel?: string) {
    const raw = parsePacket(content) as { id?: unknown; pattern?: unknown } | null;
    if (concreteChannel?.endsWith(replyChannel('')) && !subscription.endsWith(replyChannel('')) &&
        raw?.id !== undefined && raw.pattern === undefined) return;

    const packet: IncomingRequest | IncomingEvent = await this.deserializer.deserialize(raw, { channel: subscription });
    const channel = concreteChannel ?? subscription;
    if (this.links !== links) return;
    const context = new RedisContext([channel, packet.metadata]);
    if (!('id' in packet) || packet.id === undefined) return this.handleEvent(subscription, packet, context);
    if (typeof packet.id !== 'string') return;

    const matched = channel !== subscription;
    if (matched) {
      const option = this.options.maxWildcardChannelLength;
      const limit = option == null || Number.isNaN(Number(option)) ? 1024 : option;
      if (limit > 0 && channel.length > limit) {
        throw new Error(`The Redis channel length (${channel.length} characters) of a request matched by a wildcard pattern exceeds the maximum allowed ${limit} characters`);
      }
    }

    const publish = (reply: WritePacket) => {
      if (this.links !== links) return;
      const serialized = this.serializer.serialize({ ...reply, id: packet.id });
      return links.publisher.publish(replyChannel(channel), JSON.stringify(serialized)).catch(error => {
        if (this.links === links) throw error;
      });
    };
    const handler = this.getHandlerByPattern(subscription);
    if (!handler) return;
    if (matched) {
      const exact = this.getHandlers().get(channel);
      if (exact && !exact.isEventHandler) {
        if (handler.isEventHandler) return this.handleEvent(subscription, packet, context);
        return;
      }
    }
    const produce = async () => this.transformToObservable(await handler(packet.data, context));
    if (this.handleRequest) return this.handleRequest(context, produce, publish);

    // Nest 11's Redis publisher runs the end hook for each reply.
    const run = async () => {
      this.send(await produce(), async reply => {
        this.onProcessingEndHook?.(this.transportId, context);
        // Nest 11's reply queue does not catch rejected publishes.
        try {
          await publish(reply);
        } catch (error) {
          this.logger.error(error);
        }
      });
    };
    return this.onProcessingStartHook ? this.onProcessingStartHook(this.transportId, context, run) : run();
  }
}
