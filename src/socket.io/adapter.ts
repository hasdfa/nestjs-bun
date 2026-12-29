import type { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { GATEWAY_METADATA, GATEWAY_OPTIONS, PORT_METADATA } from '@nestjs/websockets/constants.js';
import type { Server as BunEngine } from '@socket.io/bun-engine';
import { Server } from 'socket.io';
import type { ServerOptions } from 'socket.io';
import { BunAdapter } from '../http/bun-adapter.js';
import { originalUrl } from '../http/request.js';
import { mountPath, requestPath } from '../http/router.js';
import { maxWebSocketPayloadLength, registerFetch } from '../http/server-shim.js';
import type { BunHttpServer } from '../http/server-shim.js';
import type { BunUpgrade } from '../http/upgrade.js';
import { isTooDeep } from '../internal/json-depth.js';
import { requireBun } from '../internal/runtime.js';

// Nest 11 and 12 declare different create() results and may resolve different Socket.IO versions.
type AdapterServer = Parameters<IoAdapter['close']>[0];
type GatewayOptions = NonNullable<Parameters<IoAdapter['create']>[1]>;
type AdapterOptions = Omit<GatewayOptions, 'namespace' | 'server'>;
type EngineServer = Parameters<BunEngine['handleRequest']>[1];
type EngineSocket = Parameters<BunEngine['onWebSocketOpen']>[0];
type Heartbeat = {
  schedulePing(): void;
  pingIntervalTimer?: ReturnType<typeof setTimeout>;
  pingTimeoutTimer?: ReturnType<typeof setTimeout>;
};

const ownPort = "Use Nest's stock IoAdapter with a gateway on its own port.";
const engineVersion = '0.1.2';
const gatewayPath = (path?: string) => requestPath(mountPath(path ?? '/socket.io'));
const supported = new Set(['path', 'pingInterval', 'pingTimeout', 'maxHttpBufferSize', 'transports', 'connectTimeout', 'adapter', 'parser']);
const positiveIntegers = new Set(['pingInterval', 'pingTimeout', 'connectTimeout', 'maxHttpBufferSize']);
const refusalReasons = new Map([
  ['cors', 'WebSocket upgrades have no browser CORS check'],
  ['connectionStateRecovery', 'recovery may restore state before namespace authorization and retain timers'],
  ['allowRequest', 'handshake hooks are unavailable on the shared port'],
  ['verifyClient', 'handshake hooks are unavailable on the shared port'],
  ['upgradeTimeout', 'transport upgrades require polling'],
  ['cleanupEmptyChildNamespaces', 'dynamic namespaces are unavailable on the shared port'],
]);

function refuse(option: string, reason = 'the option is unavailable on the shared port'): never {
  throw new Error(`BunIoAdapter does not support "${option}": ${reason}. ${ownPort}`);
}

function validate(options: Partial<ServerOptions>, limit: number) {
  for (const [key, value] of Object.entries(options)) {
    if (!supported.has(key)) refuse(key, refusalReasons.get(key));
    if (value === undefined) continue;
    if (key === 'path' && typeof value !== 'string') refuse(key, 'expected a string');
    if (key === 'transports' && (!Array.isArray(value) || value.length !== 1 || value[0] !== 'websocket')) {
      refuse(key, "expected exactly ['websocket']");
    }
    if (positiveIntegers.has(key)) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        refuse(key, 'expected a positive safe integer');
      }
      if (key === 'maxHttpBufferSize' && value > limit) refuse(key, `the shared listener limit is ${limit} bytes`);
      if (key !== 'maxHttpBufferSize' && value > 2_147_483_647) refuse(key, 'timer exceeds 2147483647 ms');
    }
  }
}

function validateNamespace(namespace: unknown) {
  if (namespace !== undefined && typeof namespace !== 'string') refuse('namespace', 'expected a static string namespace');
}

function duplicatePath(path: string): never {
  throw new Error(`Socket.IO path "${path}" is already served for a gateway that spells it differently. ${ownPort}`);
}

function patchHeartbeat(socket: { close(): void }) {
  const heartbeat = socket as typeof socket & Heartbeat;
  if (typeof heartbeat.schedulePing !== 'function'
    || !('pingIntervalTimer' in heartbeat) || !('pingTimeoutTimer' in heartbeat)) {
    socket.close();
    throw new Error(`BunIoAdapter requires @socket.io/bun-engine ${engineVersion} heartbeat fields`);
  }
  const schedulePing = heartbeat.schedulePing;
  // Version 0.1.2 replaces a pending interval timer on an early pong without clearing it.
  heartbeat.schedulePing = function () {
    if (!this.pingTimeoutTimer) clearTimeout(this.pingIntervalTimer);
    schedulePing.call(this);
  };
}

export class BunIoAdapter extends IoAdapter {
  private readonly http?: BunHttpServer;
  private readonly app?: INestApplication;
  private readonly paths = new Set<string>();
  private readonly release = new WeakMap<Server, () => void>();
  private readonly engineLogger = new Logger(BunIoAdapter.name);
  private checkedDeclaredPaths = false;

  constructor(...args: ConstructorParameters<typeof IoAdapter>) {
    super(...args);
    const [app] = args;
    if (app && 'getHttpAdapter' in app && typeof app.getHttpAdapter === 'function') {
      const adapter: unknown = app.getHttpAdapter();
      if (adapter instanceof BunAdapter) {
        this.http = adapter.getHttpServer();
        this.app = app as INestApplication;
      }
    }
  }

  override create(port: number, options?: GatewayOptions): ReturnType<IoAdapter['create']> {
    if (port === 0 && this.http && options) {
      const { server: _server, namespace, ...gateway } = options;
      validateNamespace(namespace);
      validate(gateway, this.http[maxWebSocketPayloadLength]);
    }
    return super.create(port, options);
  }

  override createIOServer(port: number | undefined, options?: ServerOptions | AdapterOptions): AdapterServer {
    const http = this.http;
    if (port !== 0 || !http) return super.createIOServer(port, options);
    requireBun('BunIoAdapter');
    const limit = http[maxWebSocketPayloadLength];
    const ioOptions: Partial<ServerOptions> = options ?? {};
    validate(ioOptions, limit);
    this.checkDeclaredPaths();
    const {
      path, maxHttpBufferSize = Math.min(1_000_000, limit), pingInterval = 25_000, pingTimeout = 20_000,
    } = ioOptions;
    // Engine.IO clients use one timer for the combined heartbeat window.
    if (pingInterval + pingTimeout > 2_147_483_647) refuse('pingInterval + pingTimeout', 'timer exceeds 2147483647 ms');
    const effectivePath = gatewayPath(path);
    if (this.paths.has(effectivePath)) duplicatePath(effectivePath);
    const require = createRequire(import.meta.url);
    const { version } = require('@socket.io/bun-engine/package.json') as { version: string };
    if (version !== engineVersion) {
      throw new Error(`BunIoAdapter requires @socket.io/bun-engine ${engineVersion}, found ${version}. ${ownPort}`);
    }
    const { Server: Engine } = require('@socket.io/bun-engine') as typeof import('@socket.io/bun-engine');
    const engine: BunEngine = new Engine({
      path: effectivePath, maxHttpBufferSize, pingInterval, pingTimeout,
      editHandshakeHeaders(responseHeaders, request) {
        for (const event of ['initial_headers', 'headers']) {
          const headers: Record<string, string | string[]> = {};
          (engine as unknown as EventEmitter).emit(event, headers, request);
          for (const [name, value] of Object.entries(headers)) {
            responseHeaders.delete(name);
            for (const item of [value].flat()) responseHeaders.append(name, item);
          }
        }
      },
    });
    const io = new Server({ ...ioOptions, path: effectivePath, serveClient: false, transports: ['websocket'] });
    const addresses = new WeakMap<Request, string>();
    engine.on('connection', (socket, request) => {
      patchHeartbeat(socket);
      socket.request.connection.encrypted = new URL(request.url).protocol === 'https:';
      const remoteAddress = addresses.get(request);
      Object.assign(socket, { remoteAddress });
      // Node's request has a relative URL and its peer in both properties.
      Object.assign(socket.request, { url: originalUrl(request.url), socket: Object.assign(socket.request.connection, { remoteAddress }) });
    });
    io.bind(engine);

    const bridges = new WeakMap<Bun.Server<BunUpgrade>, EngineServer>();
    let accepting = true;
    const unregister = http[registerFetch](effectivePath, async (request, server) => {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket'
        || URL.parse(request.url)?.searchParams.get('transport') !== 'websocket') {
        return Response.json({ code: 0, message: 'Transport unknown' }, { status: 400 });
      }
      const peer = server.requestIP(request);
      if (peer) addresses.set(request, peer.address);
      let bridge = bridges.get(server);
      if (!bridge) {
        bridge = new Proxy(server, {
          get(target, key) {
            if (key === 'upgrade') {
              return (req: Request, opts: { data: EngineSocket['data']; headers?: HeadersInit }) => {
                if (!accepting) return false;
                let socket: EngineSocket;
                return target.upgrade(req, { headers: opts.headers, data: {
                  ...opts.data,
                  open(ws) {
                    // This socket carries both the shim's callbacks and bun-engine's transport.
                    socket = ws as unknown as EngineSocket;
                    engine.onWebSocketOpen(socket);
                  },
                  message(message) {
                    if (Buffer.byteLength(message) > maxHttpBufferSize) socket.close(1009, 'Message too big');
                    else if (typeof message === 'string' && isTooDeep(message)) socket.close(1008, 'Message nested too deeply');
                    else engine.onWebSocketMessage(socket, message);
                  },
                  close(code, reason) { engine.onWebSocketClose(socket, code, reason); },
                } });
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as unknown as EngineServer;
        bridges.set(server, bridge);
      }
      try {
        return await engine.handleRequest(request, bridge);
      } catch (error) {
        this.engineLogger.error(error);
        return new Response(null, { status: 500 });
      }
    });
    this.paths.add(effectivePath);
    this.release.set(io, () => {
      if (!accepting) return;
      accepting = false;
      unregister();
      this.paths.delete(effectivePath);
    });
    return io;
  }

  private checkDeclaredPaths() {
    if (this.checkedDeclaredPaths || !this.app) return;
    // Nest 12 normalizes paths before calling the adapter. Read the original gateway declarations.
    const paths = new Map<string, string | undefined>();
    for (const module of this.app.get(ModulesContainer).values()) {
      for (const { metatype } of module.providers.values()) {
        if (!metatype || !Reflect.hasMetadata(GATEWAY_METADATA, metatype) || Reflect.getMetadata(PORT_METADATA, metatype) !== 0) continue;
        const gateway = Reflect.getMetadata(GATEWAY_OPTIONS, metatype) as GatewayOptions & Record<string, unknown>;
        const { path, namespace } = gateway;
        validateNamespace(namespace);
        // Nest before 11.2.10 ignores the options of a later gateway on the same path, so validate() never sees them.
        const check = ['verifyClient', 'allowRequest'].find(key => gateway[key] != null);
        if (check) {
          this.engineLogger.warn(`${metatype.name} sets ${check}, which BunIoAdapter never runs. Check clients in Socket.IO middleware instead.`);
        }
        if (path !== undefined && typeof path !== 'string') refuse('path', 'expected a string');
        const effectivePath = gatewayPath(path);
        if (paths.has(effectivePath) && paths.get(effectivePath) !== path) duplicatePath(effectivePath);
        paths.set(effectivePath, path);
      }
    }
    this.checkedDeclaredPaths = true;
  }

  override async close(server: Server | AdapterServer) {
    const release = this.release.get(server);
    if (!release) return super.close(server);
    release();
    await server.close();
  }
}
