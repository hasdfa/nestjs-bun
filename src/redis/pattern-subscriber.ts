import type { RedisOptions } from 'bun';
import { RespParser } from './resp.js';
import type { RespFrame } from './resp.js';
import { redisTcpSchemes } from './url.js';

export type PatternListener = (message: string, channel: string, pattern: string) => unknown;

type Socket = { write(data: Uint8Array): number; end(): void };
type Acknowledgment = {
  command: string;
  patterns: string[];
  resolve: () => void;
  reject: (error: Error) => void;
};
type Session = {
  ready: Promise<void>;
  socket?: Socket;
  established: boolean;
  blocked: boolean;
  writes: Uint8Array[];
  pending: Acknowledgment[];
  fail: (error: Error) => void;
};
type Subscription = { listeners: Set<PatternListener>; ready: Promise<void> };

const encoder = new TextEncoder();
const disconnected = () => new Error('Redis pattern subscriber disconnected');
const closed = () => new Error('Redis pattern subscriber closed');

// Refusals that a retry cannot fix, unlike a full or restarting server.
const permanentRefusal = /^(?:WRONGPASS|NOAUTH|NOPERM|NOPROTO|ERR unknown command)/;

class HandshakeError extends Error {}

export class PatternSubscriber {
  onconnect?: () => void;
  onclose?: (error: Error) => void;
  private readonly endpoint: { unix: string } | { hostname: string; port: number };
  private readonly tls?: RedisOptions['tls'];
  private readonly hello: string[];
  private readonly subscriptions = new Map<string, Subscription>();
  private session?: Session;
  private reconnecting?: Promise<void>;
  private cancelDelay?: () => void;
  private closed = false;

  constructor(url?: string, private readonly options: RedisOptions = {}) {
    // The error of new URL() carries the whole URL, including the password.
    const endpoint = URL.parse(url ?? Bun.env.REDIS_URL ?? Bun.env.VALKEY_URL ?? 'valkey://localhost:6379');
    if (!endpoint) throw new Error('Invalid Redis pattern subscriber URL');
    if (redisTcpSchemes.has(endpoint.protocol)) {
      this.endpoint = { hostname: endpoint.hostname.replace(/^\[|\]$/g, ''), port: Number(endpoint.port || 6379) };
    } else if (endpoint.protocol === 'redis+unix:' || endpoint.protocol === 'redis+tls+unix:') {
      this.endpoint = { unix: decodeURIComponent(endpoint.pathname) };
    } else {
      throw new Error('Unsupported Redis pattern subscriber URL scheme');
    }
    this.tls = options.tls || ['rediss:', 'valkeys:', 'redis+tls:', 'redis+tls+unix:'].includes(endpoint.protocol);
    this.hello = ['3'];
    if (endpoint.username || endpoint.password) {
      this.hello.push('AUTH', decodeURIComponent(endpoint.username) || 'default', decodeURIComponent(endpoint.password));
    }
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(closed());
    return this.reconnecting ?? this.session?.ready ?? this.open();
  }

  async subscribe(pattern: string, listener: PatternListener) {
    // Redis returns the pattern as it was encoded, with lone surrogates replaced.
    pattern = pattern.toWellFormed();
    await this.connect();
    const session = this.session;
    if (!session?.established) throw this.closed ? closed() : disconnected();
    let subscription = this.subscriptions.get(pattern);
    if (!subscription) {
      subscription = { listeners: new Set(), ready: this.command(session, 'PSUBSCRIBE', [pattern]) };
      this.subscriptions.set(pattern, subscription);
    }
    subscription.listeners.add(listener);
    try {
      await subscription.ready;
    } catch (error) {
      if (this.subscriptions.get(pattern) === subscription) this.subscriptions.delete(pattern);
      throw error;
    }
  }

  async unsubscribe(pattern: string, listener: PatternListener) {
    pattern = pattern.toWellFormed();
    const subscription = this.subscriptions.get(pattern);
    if (!subscription?.listeners.delete(listener) || subscription.listeners.size) return;
    this.subscriptions.delete(pattern);
    const session = this.session;
    if (!session) return;
    await session.ready;
    if (this.session !== session) throw this.closed ? closed() : disconnected();
    await this.command(session, 'PUNSUBSCRIBE', [pattern]);
  }

  close() {
    this.closed = true;
    this.subscriptions.clear();
    this.cancelDelay?.();
    this.session?.fail(closed());
  }

  private open() {
    const ready = Promise.withResolvers<void>();
    const parser = new RespParser();
    const session: Session = {
      ready: ready.promise,
      established: false,
      blocked: false,
      writes: [],
      pending: [],
      fail: error => {
        if (this.session !== session) return;
        this.session = undefined;
        clearTimeout(timer);
        session.socket?.end();
        session.writes.length = 0;
        for (const command of session.pending.splice(0)) command.reject(error);
        ready.reject(error);
        if (session.established && !this.closed) this.reconnect(error);
      },
    };
    this.session = session;
    // Pub/sub sockets are idle by design. Only connection setup is timed.
    const timeout = this.options.connectionTimeout ?? 10_000;
    const timer = timeout > 0
      ? setTimeout(() => session.fail(new Error('Redis pattern subscriber connection timed out')), timeout)
      : undefined;
    const disconnect = () => session.fail(disconnected());
    const handlers: Bun.SocketHandler<undefined> = {
      open: socket => {
        if (this.session !== session) {
          socket.end();
          return;
        }
        session.socket = socket;
        void this.initialize(session).then(() => {
          if (this.session !== session) return;
          clearTimeout(timer);
          session.established = true;
          ready.resolve();
          this.onconnect?.();
        }).catch(session.fail);
      },
      data: (_socket, chunk) => {
        if (this.session !== session) return;
        try {
          parser.push(chunk, frame => this.receive(session, frame));
        } catch (error) {
          session.fail(error instanceof Error ? error : disconnected());
        }
      },
      drain: () => {
        session.blocked = false;
        this.flush(session);
      },
      close: disconnect,
      end: disconnect,
      error: disconnect,
      connectError: () => {},
    };
    try {
      const options = { tls: this.tls, socket: handlers };
      const connecting = 'unix' in this.endpoint
        ? Bun.connect({ unix: this.endpoint.unix, ...options })
        : Bun.connect({ hostname: this.endpoint.hostname, port: this.endpoint.port, ...options });
      void connecting.catch(disconnect);
    } catch {
      disconnect();
    }
    return ready.promise;
  }

  private async initialize(session: Session) {
    await this.command(session, 'HELLO', this.hello);
    if (this.session !== session) return;
    const patterns = [...this.subscriptions.keys()];
    if (patterns.length) await this.command(session, 'PSUBSCRIBE', patterns);
  }

  private command(session: Session, command: string, args: string[]) {
    const payload = [command, ...args];
    const request = '*' + payload.length + '\r\n'
      + payload.map(arg => '$' + Buffer.byteLength(arg) + '\r\n' + arg + '\r\n').join('');
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    session.pending.push({ command, patterns: command === 'HELLO' ? [] : [...args].reverse(), resolve, reject });
    session.writes.push(encoder.encode(request));
    this.flush(session);
    return promise;
  }

  private flush(session: Session) {
    const socket = session.socket;
    if (this.session !== session || !socket || session.blocked) return;
    while (session.writes.length) {
      const bytes = session.writes[0];
      const written = socket.write(bytes);
      if (written < 0) {
        session.fail(disconnected());
        return;
      }
      if (written < bytes.length) {
        session.writes[0] = bytes.subarray(written);
        session.blocked = true;
        return;
      }
      session.writes.shift();
    }
  }

  private receive(session: Session, frame: RespFrame) {
    if (this.session !== session) return;
    const items = frame.type === '>' && Array.isArray(frame.value) ? frame.value : [];
    const [kind, pattern, channel, message] = items.map(item => item.value);
    if (kind === 'pmessage' && typeof pattern === 'string' && typeof channel === 'string' && typeof message === 'string') {
      for (const listener of this.subscriptions.get(pattern)?.listeners ?? []) listener(message, channel, pattern);
      return;
    }

    const pending = session.pending[0];
    if (pending && frame.type === '-') {
      session.pending.shift();
      // Redis before 6 repeats the arguments of an unknown command, here the password.
      const error = String(frame.value).split(', with args beginning with')[0];
      pending.reject(pending.command === 'HELLO' && permanentRefusal.test(error) ? new HandshakeError(error) : new Error(error));
      return;
    }
    if (pending?.command === 'HELLO' && frame.type === '%') {
      session.pending.shift();
      pending.resolve();
      return;
    }
    if (pending && kind === pending.command.toLowerCase() && pattern === pending.patterns.at(-1)) {
      pending.patterns.pop();
      if (!pending.patterns.length) {
        session.pending.shift();
        pending.resolve();
      }
      return;
    }
    throw new Error('Unexpected RESP frame from Redis pattern subscriber');
  }

  private reconnect(error: Error) {
    const work = this.restore(error);
    this.reconnecting = work;
    const finish = () => {
      if (this.reconnecting === work) this.reconnecting = undefined;
    };
    void work.then(finish, finish);
    this.onclose?.(error);
  }

  private async restore(error: Error) {
    const retries = this.options.autoReconnect === false ? 0 : this.options.maxRetries ?? 20;
    for (let attempt = 0; attempt < retries; attempt++) {
      if (this.closed) throw closed();
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(50 * 2 ** attempt, 2000));
        this.cancelDelay = () => { clearTimeout(timer); resolve(); };
      });
      this.cancelDelay = undefined;
      if (this.closed) throw closed();
      try {
        await this.open();
        return;
      } catch (failure) {
        if (failure instanceof HandshakeError) throw failure;
        if (failure instanceof Error) error = failure;
      }
    }
    throw error;
  }
}
