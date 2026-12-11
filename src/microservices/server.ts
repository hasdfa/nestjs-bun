import { EventEmitter } from 'node:events';
import { RedisContext, Server, Transport } from '@nestjs/microservices';
import type { IncomingEvent, IncomingRequest, RedisEvents, WritePacket } from '@nestjs/microservices';
import { RedisLinks, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus } from './connection.js';

export class BunRedisServer extends Server<RedisEvents, ConnectionStatus> {
  transportId = Transport.REDIS;
  private readonly events = new EventEmitter();
  private links?: RedisLinks;
  private ready?: Promise<void>;

  constructor(private readonly options: BunRedisTransportOptions = {}) {
    super();
    this.initializeSerializer(options);
    this.initializeDeserializer(options);
  }

  on<K extends keyof RedisEvents>(event: K, callback: RedisEvents[K]) {
    this.events.on(event, callback);
  }

  unwrap<T>(): T {
    return [this.links?.publisher, this.links?.subscriber] as T;
  }

  async listen(callback: (error?: unknown) => void) {
    if (!this.ready) {
      const links = this.links = new RedisLinks(this.options, (event, client) => {
        this.events.emit(event, client);
        if (event === 'close') this._status$.next('disconnected');
      });
      this.ready = this.start(links).catch(async error => {
        if (this.links === links) await this.close();
        throw error;
      });
    }
    try {
      await this.ready;
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  }

  private async start(links: RedisLinks) {
    await links.ready;
    await Promise.all([...this.getHandlers().keys()].map(channel =>
      links.pubSub.subscribe(channel, content => this.handleMessage(links, channel, content))));
    if (this.links !== links) throw new Error('Redis server closed during startup');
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

  private async handleMessage(links: RedisLinks, channel: string, content: string) {
    // Nest's Redis transport uses the channel and packet metadata for the context.
    const packet: IncomingRequest | IncomingEvent = await this.deserializer.deserialize(parsePacket(content), { channel });
    if (this.links !== links) return;
    const context = new RedisContext([channel, packet.metadata]);
    if (!('id' in packet) || packet.id === undefined) return this.handleEvent(channel, packet, context);
    if (typeof packet.id !== 'string') return;

    const publish = (reply: WritePacket) => {
      if (this.links !== links) return;
      const serialized = this.serializer.serialize({ ...reply, id: packet.id });
      return links.publisher.publish(replyChannel(channel), JSON.stringify(serialized));
    };
    const handler = this.getHandlerByPattern(channel);
    if (handler) {
      await this.handleRequest(context, async () => this.transformToObservable(await handler(packet.data, context)), publish);
    }
  }
}
