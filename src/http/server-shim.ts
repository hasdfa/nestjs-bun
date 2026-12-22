import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { Server as TlsServer } from 'node:tls';
import type { NestApplicationOptions } from '@nestjs/common';
import { requireBun } from '../internal/runtime.js';
import { originalUrl } from './request.js';
import { requestPath } from './router.js';
import { tryUpgrade, websocket, websocketHandler } from './upgrade.js';
import type { BunUpgrade, BunWsOptions, FetchHook, UpgradeFactory } from './upgrade.js';

export type BunServeOptions = Pick<Bun.Serve.HostnamePortServeOptions<unknown>,
  'tls' | 'http2' | 'http3' | 'reusePort' | 'idleTimeout' | 'maxRequestBodySize' | 'development'
> & { unix?: string };

export const hasUpgrades = Symbol('has WebSocket upgrades');
export const registerFetch = Symbol('register fetch hook');
export const intercept = Symbol('intercept request');
export const maxWebSocketPayloadLength = Symbol('maximum WebSocket payload length');

function nestTls(options: NonNullable<NestApplicationOptions['httpsOptions']>): Bun.TLSOptions {
  for (const key of Object.keys(options)) {
    if (!['key', 'cert', 'ca', 'passphrase'].includes(key)) {
      throw new TypeError(`BunAdapter does not support httpsOptions.${key}`);
    }
  }
  const { key, cert, ca, passphrase } = options;
  return { key, cert, ca, passphrase };
}

export class BunHttpServer extends EventEmitter {
  bun?: Bun.Server<BunUpgrade>;
  private readonly upgrades = new Map<string, UpgradeFactory>();
  private readonly fetchHooks = new Map<string, FetchHook>();
  private interceptsRequests = false;
  #unix?: string;
  #tls?: BunServeOptions['tls'];
  private websocketOptions?: BunWsOptions;
  private readonly sockets = new Set<Bun.ServerWebSocket<BunUpgrade>>();
  private stopping = false;

  constructor(
    private readonly options: BunServeOptions,
    private readonly appOptions: NestApplicationOptions,
    private readonly fetch: (request: Request, server: Bun.Server<BunUpgrade>) => Response | Promise<Response> | undefined,
  ) {
    super();
    this.on('newListener', (event: string | symbol) => {
      if (event === 'request' || event === 'upgrade') {
        throw new Error(
          `BunHttpServer does not support Node "${event}" listeners. `
          + 'Use BunWsAdapter for WebSocket gateways. Use BunIoAdapter for shared-port Socket.IO '
          + "or give Socket.IO gateways their own port with Nest's IoAdapter.",
        );
      }
    });
    this.#tls = appOptions.httpsOptions ? nestTls(appOptions.httpsOptions) : options.tls;
    if (this.#tls) Object.setPrototypeOf(this, tlsShimPrototype);
  }

  configureWebSocket(options: BunWsOptions) {
    if (this.bun) throw new Error('Configure WebSocket limits before BunAdapter starts listening');
    this.websocketOptions = options;
  }

  registerUpgrade(path: string, factory: UpgradeFactory) {
    if (this.upgrades.has(path) || this.fetchHooks.has(path)) throw new Error(`WebSocket path ${path} is already registered`);
    this.upgrades.set(path, factory);
    this.interceptsRequests = true;
    return () => {
      this.upgrades.delete(path);
      this.interceptsRequests = this.upgrades.size > 0 || this.fetchHooks.size > 0;
    };
  }

  [registerFetch](path: string, fetch: FetchHook) {
    if (this.upgrades.has(path) || this.fetchHooks.has(path)) throw new Error(`Path ${path} is already registered`);
    this.fetchHooks.set(path, fetch);
    this.interceptsRequests = true;
    return () => {
      this.fetchHooks.delete(path);
      this.interceptsRequests = this.upgrades.size > 0 || this.fetchHooks.size > 0;
    };
  }

  get [maxWebSocketPayloadLength]() {
    return this.websocketOptions?.maxPayloadLength ?? websocket.maxPayloadLength;
  }

  get [hasUpgrades]() { return this.interceptsRequests; }

  upgrade(request: Request, server: Bun.Server<BunUpgrade>) {
    return this.upgrades.size > 0 && tryUpgrade(server, request, this.upgrades.get(requestPath(originalUrl(request.url))));
  }

  [intercept](request: Request, server: Bun.Server<BunUpgrade>) {
    const path = requestPath(originalUrl(request.url));
    const hook = this.fetchHooks.get(path);
    return hook ? hook(request, server) : tryUpgrade(server, request, this.upgrades.get(path));
  }

  listen(port: string | number, hostname?: string, callback?: () => void) {
    requireBun('BunHttpServer');
    try {
      if (this.bun) throw new Error('Bun HTTP server is already listening');
      const { unix, ...serve } = this.options;
      const socket = unix ?? (typeof port === 'string' && !/^\d+$/.test(port) ? port : undefined);
      const binding = socket === undefined ? { port, hostname } : { unix: socket };
      // Bun accepts these serve options on Unix sockets despite the narrower type.
      this.bun = Bun.serve({
        ...serve,
        ...binding,
        tls: this.#tls,
        websocket: {
          ...websocketHandler(this.websocketOptions),
          open: socket => {
            if (this.stopping) return socket.terminate();
            this.sockets.add(socket);
            websocket.open(socket);
          },
          close: (socket, code, reason) => {
            if (this.sockets.delete(socket)) websocket.close(socket, code, reason);
          },
        },
        fetch: this.fetch,
      } as Bun.Serve.Options<BunUpgrade, never>);
      this.#unix = socket;
    } catch (error) {
      this.emit('error', error);
      return this;
    }
    this.emit('listening');
    callback?.();
    return this;
  }

  address() {
    if (!this.bun) return null;
    if (this.#unix !== undefined) return this.#unix;
    const address = this.bun.hostname!;
    return { port: this.bun.port!, address, family: isIP(address) === 6 ? 'IPv6' : 'IPv4' };
  }

  async close() {
    const server = this.bun;
    if (!server) return;
    this.stopping = true;
    const force = this.appOptions.forceCloseConnections;
    const stopped = server.stop(force);
    // A listener can be stopped and rebound without disposing Nest's gateways.
    if (!force && this.sockets.size) {
      for (const socket of this.sockets) socket.close(1001, 'Going away');
      const timer = setTimeout(() => {
        for (const socket of this.sockets) socket.terminate();
      }, 1_000);
      try {
        await stopped;
      } finally {
        clearTimeout(timer);
      }
    } else await stopped;
    if (this.bun === server) {
      this.stopping = false;
      this.bun = undefined;
      this.emit('close');
    }
  }
}

// Nest uses instanceof tls.Server to format getUrl(). The shim still binds via Bun.serve.
const tlsShimPrototype = Object.create(TlsServer.prototype, Object.getOwnPropertyDescriptors(BunHttpServer.prototype));
