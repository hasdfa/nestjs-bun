import { EMPTY, isObservable, takeUntil } from 'rxjs';
import { EventEmitter } from 'node:events';
import { RedisContext, Server, Transport } from '@nestjs/microservices';
import type { IncomingEvent, IncomingRequest, RedisEvents, WritePacket } from '@nestjs/microservices';
import { requireBun } from '../internal/runtime.js';
import { RedisSession, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus, RedisLinks } from './connection.js';

export class BunRedisServer extends Server<RedisEvents, ConnectionStatus> {
  transportId = Transport.REDIS;
  private readonly events = new EventEmitter();
  private session?: RedisSession;

  private get links() { return this.session?.links; }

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
      if (this.links !== links) return EMPTY;
      const result: unknown = await handler(data, context);
      return isObservable(result) ? result.pipe(takeUntil(links.shutdown)) : result;
    }, handler);
  }

  async listen(callback: (error?: unknown) => void) {
    try {
      this.session ??= new RedisSession(this.options,
        (event, client) => this.events.emit(event, client),
        value => this._status$.next(value),
        links => this.subscribe(links));
      const session = this.session;
      await session.ready.catch(async error => {
        if (this.session === session) await this.close();
        throw error;
      });
      if (this.session !== session || !this.links?.connected) throw new Error('Redis server is disconnected');
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  }

  private async subscribe(links: RedisLinks) {
    await Promise.all([...this.getHandlers().keys()].map(channel =>
      this.options.wildcards === true
        ? links.pubSub.psubscribe(channel, (content, concrete, pattern) => this.handleMessage(links, pattern, content, concrete))
        : links.pubSub.subscribe(channel, content => this.handleMessage(links, channel, content))));
  }

  async close() {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    await session.close();
    if (!this.session) this._status$.next('disconnected');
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
