import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { Server as TlsServer } from 'node:tls';
import type { NestApplicationOptions } from '@nestjs/common';
import { originalUrl } from './request.js';
import { requestPath } from './router.js';
import { tryUpgrade, websocketHandler } from './upgrade.js';
import type { BunUpgrade, BunWsOptions, UpgradeFactory } from './upgrade.js';

export type BunServeOptions = Pick<Bun.Serve.HostnamePortServeOptions<unknown>,
  'tls' | 'http2' | 'http3' | 'reusePort' | 'idleTimeout' | 'maxRequestBodySize' | 'development'
> & { unix?: string };

export const hasUpgrades = Symbol('has WebSocket upgrades');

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
  upgradeRevision = 0;
  #unix?: string;
  #tls?: BunServeOptions['tls'];
  private websocketOptions?: BunWsOptions;

  constructor(
    private readonly options: BunServeOptions,
    private readonly appOptions: NestApplicationOptions,
    private readonly fetch: (request: Request, server: Bun.Server<BunUpgrade>) => Response | Promise<Response> | undefined,
    private readonly routes: () => Bun.Serve.RoutesWithUpgrade<BunUpgrade, string>,
  ) {
    super();
    this.#tls = appOptions.httpsOptions ? nestTls(appOptions.httpsOptions) : options.tls;
    if (this.#tls) Object.setPrototypeOf(this, tlsShimPrototype);
  }

  configureWebSocket(options: BunWsOptions) {
    if (this.bun) throw new Error('Configure WebSocket limits before BunAdapter starts listening');
    this.websocketOptions = options;
  }

  registerUpgrade(path: string, factory: UpgradeFactory) {
    if (this.upgrades.has(path)) throw new Error(`WebSocket path ${path} is already registered`);
    this.upgrades.set(path, factory);
    this.upgradeRevision++;
    return () => { if (this.upgrades.delete(path)) this.upgradeRevision++; };
  }

  upgradePaths() { return [...this.upgrades.keys()]; }

  get [hasUpgrades]() { return this.upgrades.size > 0; }

  upgrade(request: Request, server: Bun.Server<BunUpgrade>) {
    return this.upgrades.size > 0 && tryUpgrade(server, request, this.upgrades.get(requestPath(originalUrl(request.url))));
  }

  listen(port: string | number, hostname?: string, callback?: () => void) {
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
        websocket: websocketHandler(this.websocketOptions),
        fetch: this.fetch,
        routes: this.routes(),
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
    await server.stop(this.appOptions.forceCloseConnections);
    if (this.bun === server) {
      this.bun = undefined;
      this.emit('close');
    }
  }
}

// Nest uses instanceof tls.Server to format getUrl(). The shim still binds via Bun.serve.
const tlsShimPrototype = Object.create(TlsServer.prototype, Object.getOwnPropertyDescriptors(BunHttpServer.prototype));
