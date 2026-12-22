export interface BunUpgrade {
  open(socket: Bun.ServerWebSocket<BunUpgrade>): void;
  message(data: string | Buffer): void;
  close(code: number, reason: string): void;
}

export type UpgradeFactory = (request: Request) => BunUpgrade;
export type FetchHook = (request: Request, server: Bun.Server<BunUpgrade>) => Response | Promise<Response>;

export type BunWsOptions = Pick<Bun.WebSocketHandler<BunUpgrade>,
  'maxPayloadLength' | 'backpressureLimit' | 'idleTimeout'
> & {
  maxConcurrentMessages?: number;
  maxQueuedMessages?: number;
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

export function tryUpgrade(server: Bun.Server<BunUpgrade>, request: Request, factory?: UpgradeFactory) {
  return !!factory && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    && server.upgrade(request, { data: factory(request) });
}
