import { EMPTY, finalize, isObservable, takeUntil } from 'rxjs';
import type { Observable } from 'rxjs';
import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { RedisContext, Server, Transport } from '@nestjs/microservices';
import type { IncomingEvent, IncomingRequest, RedisEvents, WritePacket } from '@nestjs/microservices';
import { HandlerDrain } from '../internal/handler-drain.js';
import { requireBun } from '../internal/runtime.js';
import { RedisSession, parsePacket, replyChannel } from './connection.js';
import type { BunRedisTransportOptions, ConnectionStatus, RedisLinks } from './connection.js';

// Every reply carries a copy of the id. Nest 12 has the same limit.
const maxPacketIdLength = 256;

type Publish = (reply: WritePacket) => Promise<unknown> | void;

// Nest 11.0 loses values emitted during an awaited publish. Fold completion into
// the last queued reply, just like Nest, but keep the publisher alive until it settles.
function sendTracked(stream: Observable<unknown>, publish: Publish) {
  const done = Promise.withResolvers<void>();
  let queue = Promise.resolve();
  let pending: WritePacket | undefined;
  const enqueue = (packet: WritePacket) => {
    pending = packet;
    queue = queue.then(async () => {
      if (pending === packet) pending = undefined;
      await publish(packet);
    });
  };
  const complete = () => {
    if (pending) pending.isDisposed = true;
    else enqueue({ isDisposed: true });
    done.resolve(queue);
  };
  stream.subscribe({
    next: response => enqueue({ response }),
    error: (err: unknown) => { enqueue({ err }); complete(); },
    complete,
  });
  return done.promise;
}

export class BunRedisServer extends Server<RedisEvents, ConnectionStatus> {
  transportId = Transport.REDIS;
  private readonly events = new EventEmitter();
  private session?: RedisSession;
  private closing?: Promise<void>;
  private drain?: HandlerDrain;
  private readonly completions = new WeakMap<RedisContext, { start: () => void; eventEnd?: () => void }>();
  private readonly gracePeriod: number;

  private get links() { return this.session?.links; }

  constructor(private readonly options: BunRedisTransportOptions = {}) {
    super();
    requireBun('BunRedisServer');
    this.gracePeriod = options.gracePeriod ?? 10_000;
    if (!Number.isInteger(this.gracePeriod) || this.gracePeriod < 0 || this.gracePeriod > 2_147_483_647) {
      throw new RangeError('gracePeriod must be an integer from 0 to 2147483647');
    }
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
      const completion = context instanceof RedisContext ? this.completions.get(context) : undefined;
      completion?.start();
      const finish = completion?.eventEnd;
      try {
        const result: unknown = await handler(data, context);
        if (!isObservable(result)) {
          finish?.();
          return result;
        }
        const stream = result.pipe(takeUntil(links.shutdown));
        return finish ? stream.pipe(finalize(finish)) : stream;
      } catch (error) {
        finish?.();
        throw error;
      }
    }, handler);
  }

  async listen(callback: (error?: unknown) => void) {
    try {
      if (this.closing) throw new Error('Redis server is closing');
      if (!this.session && this.options.gracefulShutdown && this.gracePeriod) this.drain = new HandlerDrain();
      this.session ??= new RedisSession(this.options,
        (event, client) => this.events.emit(event, client),
        value => this._status$.next(value),
        links => this.subscribe(links));
      const session = this.session;
      await session.ready.catch(async error => {
        if (this.session === session) await this.close();
        throw error;
      });
      if (this.closing || this.session !== session || !this.links?.connected) throw new Error('Redis server is disconnected');
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  }

  private async subscribe(links: RedisLinks) {
    if (this.closing) throw new Error('Redis server is closing');
    const drain = this.drain;
    const dispatch = (pattern: string, content: string, concrete?: string) => {
      if (!drain) return this.handleMessage(links, pattern, content, concrete);
      return drain.run(() => this.handleMessage(links, pattern, content, concrete), error => this.logger.error(error));
    };
    await Promise.all([...this.getHandlers().keys()].map(channel =>
      this.options.wildcards === true
        ? links.pubSub.psubscribe(channel, (content, concrete, pattern) => dispatch(pattern, content, concrete))
        : links.pubSub.subscribe(channel, content => dispatch(channel, content))));
  }

  async close() {
    if (this.closing) return this.closing;
    if (!this.drain) return this.disconnect();
    this.closing = this.drain.drain(new Logger(BunRedisServer.name), this.gracePeriod)
      .then(() => this.disconnect())
      .finally(() => { this.closing = undefined; });
    return this.closing;
  }

  private async disconnect() {
    const session = this.session;
    this.session = undefined;
    this.drain = undefined;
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
    const event = () => this.track(links, context, true, () => this.handleEvent(subscription, packet, context));
    if (!('id' in packet) || packet.id === undefined) return event();
    const id: unknown = packet.id;
    if (typeof id !== 'number' && (typeof id !== 'string' || id.length > maxPacketIdLength)) {
      throw new Error(`Redis request id must be a number or a string of at most ${maxPacketIdLength} characters`);
    }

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
        if (handler.isEventHandler) return event();
        return;
      }
    }
    const produce = async () => this.transformToObservable(await handler(packet.data, context));
    return this.track(links, context, false, finish => this.dispatchRequest(context, produce, publish, finish));
  }

  private async track(
    links: RedisLinks,
    context: RedisContext,
    event: boolean,
    dispatch: (finish?: () => void) => Promise<unknown>,
  ) {
    if (!this.drain) return dispatch();
    // Retirement discards deferred hooks. Once a handler starts, its promise
    // must finish even when Sentinel replaces the links before close().
    const done = Promise.withResolvers<void>();
    const shutdown = links.shutdown.subscribe(done.resolve);
    let started = false;
    this.completions.set(context, {
      start: () => { started = true; shutdown.unsubscribe(); },
      eventEnd: event ? done.resolve : undefined,
    });
    try {
      await dispatch(done.resolve);
      await done.promise;
    } catch (error) {
      // A hook can throw after launching a detached continuation.
      if (started) await done.promise;
      throw error;
    } finally {
      this.completions.delete(context);
      shutdown.unsubscribe();
    }
  }

  private async dispatchRequest(
    context: RedisContext,
    produce: () => Promise<Observable<unknown>>,
    publish: Publish,
    finish?: () => void,
  ) {
    if (this.handleRequest) {
      if (!finish) return this.handleRequest(context, produce, publish);
      let rejected = false;
      let fallback = false;
      const tracked = () => produce().catch(error => {
        rejected = true;
        throw error;
      });
      const respond = async (reply: WritePacket) => {
        try {
          await publish(reply);
          if (reply.isDisposed) finish();
        } catch (error) {
          // Nest 12 queues one fallback if the final publish fails.
          if (reply.isDisposed) {
            if (fallback) finish();
            fallback = true;
          }
          throw error;
        }
      };
      try {
        await this.handleRequest(context, tracked, respond);
      } catch (error) {
        // Nest queues an error response before propagating a rejected handler.
        if (!rejected || !this.shouldAnswerRejectedRequest(error)) throw error;
        this.logger.error(error);
      }
      return;
    }

    const respond = async (reply: WritePacket) => {
      try {
        this.onProcessingEndHook?.(this.transportId, context);
        await publish(reply);
      } catch (error) {
        this.logger.error(error);
      }
    };
    const run = async () => {
      try {
        const stream = await produce();
        if (finish) await sendTracked(stream, respond);
        else this.send(stream, respond);
      } finally {
        finish?.();
      }
    };
    return this.onProcessingStartHook ? this.onProcessingStartHook(this.transportId, context, run) : run();
  }
}
