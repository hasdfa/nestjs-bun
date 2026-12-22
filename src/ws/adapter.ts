import { Logger } from '@nestjs/common';
import type { INestApplication, WsMessageHandler } from '@nestjs/common';
import { AbstractWsAdapter } from '@nestjs/websockets';
import { EMPTY, Subject, catchError, defer, finalize, fromEvent, mergeMap, queueScheduler, subscribeOn, takeUntil, tap } from 'rxjs';
import type { Observable } from 'rxjs';
import { requireBun } from '../internal/runtime.js';
import { BunAdapter } from '../http/bun-adapter.js';
import { originalUrl } from '../http/request.js';
import { mountPath, requestPath } from '../http/router.js';
import type { BunHttpServer } from '../http/server-shim.js';
import { tryUpgrade, websocketHandler } from '../http/upgrade.js';
import type { BunUpgrade, BunWsOptions } from '../http/upgrade.js';
import type { BunWsClient } from './client.js';
import { BunWsServer, ackKey } from './server.js';
import type { WsMessage } from './server.js';

type GatewayOptions = { path?: string; perMessageDeflate?: false };
type Owner = { native: Bun.Server<BunUpgrade>; gateways: Map<string, BunWsServer> };

export class BunWsAdapter extends AbstractWsAdapter<BunWsServer, BunWsClient, GatewayOptions> {
  private readonly http?: BunHttpServer;
  private readonly shared = new Map<string, BunWsServer>();
  private readonly owned = new Map<number, Owner>();
  private readonly logger = new Logger(BunWsAdapter.name);
  private readonly queues = new WeakMap<BunWsClient, (job: Observable<unknown>) => void>();
  private readonly concurrency: number;
  private readonly capacity: number;

  constructor(app?: INestApplication, private readonly options?: BunWsOptions) {
    super(app);
    requireBun('BunWsAdapter');
    this.concurrency = options?.maxConcurrentMessages ?? 32;
    const queued = options?.maxQueuedMessages ?? 64;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError('maxConcurrentMessages must be a positive safe integer');
    }
    if (!Number.isSafeInteger(queued) || queued < 0) {
      throw new RangeError('maxQueuedMessages must be a non-negative safe integer');
    }
    this.capacity = this.concurrency + queued;
    const adapter: unknown = app?.getHttpAdapter();
    if (adapter instanceof BunAdapter) {
      this.http = adapter.getHttpServer();
      if (options) this.http.configureWebSocket(options);
    }
  }

  create(port: number, options?: GatewayOptions) {
    for (const [key, value] of Object.entries(options ?? {})) {
      if (key === 'path' || (key === 'perMessageDeflate' && value === false)) continue;
      const option = key === 'verifyClient' || key === 'allowRequest'
        ? `${key}. Enforce handshake checks at a trusted reverse proxy or use an adapter with handshake hooks.`
        : `gateway option "${key}"`;
      throw new Error(`BunWsAdapter does not support ${option}`);
    }
    const path = mountPath(options?.path);
    if (port === 0) {
      if (!this.http) throw new Error('Port 0 WebSocket gateways require BunAdapter');
      const existing = this.shared.get(path);
      if (existing) return existing;
      const http = this.http;
      const gate = new BunWsServer(() => http.bun, () => {
        unregister();
        this.shared.delete(path);
      });
      const unregister = http.registerUpgrade(path, gate.upgrade);
      this.shared.set(path, gate);
      return gate;
    }

    const { native, gateways } = this.owned.get(port) ?? this.listen(port);
    const existing = gateways.get(path);
    if (existing) return existing;
    const gate = new BunWsServer(() => native, async () => {
      gateways.delete(path);
      if (!gateways.size) {
        await native.stop(true);
        this.owned.delete(port);
      }
    });
    gateways.set(path, gate);
    return gate;
  }

  private listen(port: number) {
    const gateways = new Map<string, BunWsServer>();
    const native = Bun.serve({
      port,
      websocket: websocketHandler(this.options),
      fetch(request, server) {
        const gateway = gateways.get(requestPath(originalUrl(request.url)));
        if (tryUpgrade(server, request, gateway?.upgrade)) return;
        return new Response(null, { status: gateway ? 426 : 404 });
      },
    });
    const owner = { native, gateways };
    this.owned.set(port, owner);
    return owner;
  }

  override async close(server: BunWsServer) {
    await server.close(undefined, this.forceCloseConnections);
  }

  private messageQueue(client: BunWsClient) {
    const existing = this.queues.get(client);
    if (existing) return existing;
    const jobs = new Subject<Observable<unknown>>();
    let pending = 0;
    const subscription = jobs.pipe(
      // Trampoline synchronous completions so a large backlog cannot exhaust the call stack.
      mergeMap(job => job.pipe(subscribeOn(queueScheduler), finalize(() => { pending--; })), this.concurrency),
      takeUntil(fromEvent(client, 'disconnect')),
    ).subscribe();
    const enqueue = (job: Observable<unknown>) => {
      if (subscription.closed || client.readyState !== 1) return;
      if (pending >= this.capacity) {
        subscription.unsubscribe();
        client.close(1013, 'Message queue full');
        return;
      }
      pending++;
      jobs.next(job);
    };
    this.queues.set(client, enqueue);
    return enqueue;
  }

  bindMessageHandlers(client: BunWsClient, handlers: WsMessageHandler[], transform: (result: unknown) => Observable<unknown>) {
    const callbacks = new Map(handlers.map(handler => [handler.message, handler]));
    const enqueue = this.messageQueue(client);
    fromEvent<WsMessage>(client, 'message').pipe(takeUntil(fromEvent(client, 'disconnect')))
      .subscribe(({ data, event, [ackKey]: ack }) => {
        const handler = callbacks.get(event);
        if (!handler) return;
        enqueue(defer(() => transform(handler.callback(data, event, ack))).pipe(
          tap(value => {
            if (value == null) return;
            if (ack && !(typeof value === 'object' && 'event' in value)) {
              if ('isAckHandledManually' in handler && handler.isAckHandledManually) return;
              return ack(value);
            }
            try {
              const payload = JSON.stringify(value);
              if (payload !== undefined && client.readyState === 1) client.send(payload);
            } catch (error) {
              this.logger.error(error);
            }
          }),
          catchError(error => {
            this.logger.error(error);
            return EMPTY;
          }),
        ));
      });
  }
}
