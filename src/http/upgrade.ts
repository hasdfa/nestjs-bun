export interface BunUpgrade {
  open(socket: Bun.ServerWebSocket<BunUpgrade>): void;
  message(data: string | Buffer): void;
  close(code: number, reason: string): void;
}

export type UpgradeFactory = (request: Request) => BunUpgrade;
/** Return false to pass the request on to HTTP routing. */
export type FetchHook = (request: Request, server: Bun.Server<BunUpgrade>) => Response | Promise<Response> | false;

export interface BunWsHandshake {
  /** Normalized gateway path, such as "/events". */
  readonly path: string;
  /** Port declared by the gateway, or 0 when it shares the HTTP listener. */
  readonly port: number;
  /** Address of the socket peer, which is the proxy behind a reverse proxy. */
  readonly remoteAddress?: string;
  /** Aborted when the client disconnects or the check times out. */
  readonly signal: AbortSignal;
}

/** An identity accepts the handshake. A Response with status 300 or higher rejects it. */
export type BunWsAuthorization<T extends object = object> = { identity: T } | Response;

export type BunWsAuthorize<T extends object = object> = (
  request: Request,
  handshake: BunWsHandshake,
) => BunWsAuthorization<T> | Promise<BunWsAuthorization<T>>;

export type BunWsOptions = Pick<Bun.WebSocketHandler<BunUpgrade>,
  'maxPayloadLength' | 'backpressureLimit' | 'idleTimeout'
> & {
  maxConcurrentMessages?: number;
  maxQueuedMessages?: number;
  /** Runs before every WebSocket upgrade, on all gateway ports and paths. */
  authorize?: BunWsAuthorize;
  /** Milliseconds before a pending check is refused. Defaults to 5000. */
  authorizeTimeoutMs?: number;
};

export const websocket = {
  perMessageDeflate: false,
  closeOnBackpressureLimit: true,
  maxPayloadLength: 1024 * 1024,
  open(socket) { socket.data.open(socket); },
  message(socket, message) { socket.data.message(message); },
  close(socket, code, reason) { socket.data.close(code, reason); },
} satisfies Bun.WebSocketHandler<BunUpgrade>;

export function websocketHandler(options?: BunWsOptions): Bun.WebSocketHandler<BunUpgrade> {
  return {
    ...websocket,
    maxPayloadLength: options?.maxPayloadLength ?? websocket.maxPayloadLength,
    backpressureLimit: options?.backpressureLimit,
    idleTimeout: options?.idleTimeout,
  };
}

export function isUpgrade(request: Request) {
  return request.headers.get('upgrade')?.toLowerCase() === 'websocket';
}

export function tryUpgrade(server: Bun.Server<BunUpgrade>, request: Request, factory?: UpgradeFactory) {
  return !!factory && isUpgrade(request) && server.upgrade(request, { data: factory(request) });
}
